'use strict';
// Issue #237: CLI integration tests. These run `cli.js` as a real subprocess
// (spawnSync) in throwaway projects under the OS temp dir, because the
// behaviours users depend on — exit codes, stdout vs stderr, --json shape,
// "type": "module" handling, missing-directory errors — are process-level
// and cannot be pinned by calling into the internals from test.js.
//
// Conventions match test.js: plain node:assert, no framework. Every project
// is created fresh and removed afterwards, and the child process gets a
// scrubbed environment so the developer's real env vars and cwd cannot leak
// into the results.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseEnvFile, validateEnv } = require('./index');

const CLI = path.join(__dirname, 'cli.js');

/** A minimal environment for the child: enough for Node to start, nothing else. */
function cleanEnv() {
  const env = { PATH: process.env.PATH || '' };
  if (process.platform === 'win32') {
    if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
    if (process.env.TEMP) env.TEMP = process.env.TEMP;
  } else if (process.env.HOME) {
    env.HOME = process.env.HOME;
  }
  return env;
}

/** Run the CLI in `cwd` and return { status, stdout, stderr }. */
function run(args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv(),
  });
  assert.ifError(r.error);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Create a throwaway project directory; registered for cleanup. */
const tempDirs = [];
function mkProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-saaf-cli-test-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

function cleanup() {
  for (const d of tempDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

const SRC_WITH_USAGE = 'const port = process.env.PORT;\nconst db = process.env.DATABASE_URL;\nconsole.log(port, db);\n';
const EXAMPLE_BOTH = 'PORT=\nDATABASE_URL=\n';
const SCHEMA = "module.exports = { PORT: { type: 'port', required: true } };\n";

try {
  // --- check: clean project exits 0 and says so on stdout -------------------
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE, '.env.example': EXAMPLE_BOTH });
    const r = run(['check', dir], dir);
    assert.strictEqual(r.status, 0, `clean check should exit 0, got ${r.status}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /all clean/);
  }
  // --- check: inline validateEnv/loadEnv schemas count as env usage (issue #438)
  {
    const dir = mkProject({
      'src/app.js': `
        validateEnv({
          PORT: {},
          DATABASE_URL: {}
        });

        loadEnv({
          HOST: {},
          API_KEY: {}
        });

        const mode = process.env.NODE_ENV;
      `,
      '.env.example': `
        PORT=
        DATABASE_URL=
        HOST=
        API_KEY=
        NODE_ENV=
      `,
    });

    const r = run(['check', dir], dir);

    assert.strictEqual(
      r.status,
      0,
      `inline schemas should count as env usage: ${r.stdout}${r.stderr}`
    );

    assert.match(r.stdout, /all clean/);
    assert.ok(!/UNUSED/.test(r.stdout), `no UNUSED warnings: ${r.stdout}`);
  }
  // --- check: code reads a key the example does not document -> exit 1, MISSING on stdout
  {
    const dir = mkProject({ 'src/app.js': 'console.log(process.env.SECRET_TOKEN);\n', '.env.example': 'PORT=\n' });
    const r = run(['check', dir], dir);
    assert.strictEqual(r.status, 1, 'missing key must exit 1');
    assert.match(r.stdout, /MISSING in \.env\.example: SECRET_TOKEN/);
  }

  // --- check --json: stdout is one parseable JSON line, findings are fields -
  {
    const dir = mkProject({ 'src/app.js': 'console.log(process.env.SECRET_TOKEN);\n', '.env.example': 'PORT=\n' });
    const r = run(['check', dir, '--json'], dir);
    assert.strictEqual(r.status, 1);
    const parsed = JSON.parse(r.stdout); // must not throw
    assert.strictEqual(parsed.ok, false);
    assert.deepStrictEqual(parsed.missing, ['SECRET_TOKEN']);
    assert.strictEqual(r.stderr, '', 'findings belong on stdout in --json mode');
  }

  // --- check --schema: an invalid value in the real .env fails the check ----
  {
    const dir = mkProject({
      'src/app.js': SRC_WITH_USAGE,
      '.env.example': EXAMPLE_BOTH,
      '.env': 'PORT=not-a-port\nDATABASE_URL=x\n',
      'env.schema.js': SCHEMA,
    });
    const r = run(['check', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /INVALID: PORT/);
    const rj = run(['check', dir, '--schema', 'env.schema.js', '--json'], dir);
    const parsed = JSON.parse(rj.stdout);
    assert.strictEqual(parsed.ok, false);
    assert.ok(Array.isArray(parsed.invalid) && parsed.invalid.length === 1 && /PORT/.test(parsed.invalid[0]));
  }

  // --- check --fix --schema: schema keys missing from the template are appended (issue #469)
  {
    const dir = mkProject({
      'src/app.js': SRC_WITH_USAGE,
      '.env.example': EXAMPLE_BOTH,
      'env.schema.js': "module.exports = { PORT: { type: 'port', required: true }, DATABASE_URL: { type: 'url' }, PASSWORD: { type: 'string' }, API_SECRET: { type: 'string' } };\n",
    });
    const before = run(['check', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(before.status, 1, 'schema-only keys missing from the template must fail first');
    assert.match(before.stdout, /NOT DOCUMENTED: PASSWORD/);
    assert.match(before.stdout, /NOT DOCUMENTED: API_SECRET/);
    const r = run(['check', dir, '--schema', 'env.schema.js', '--fix'], dir);
    assert.strictEqual(r.status, 0, `--fix should repair schema-only drift too, got ${r.status}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /FIXED in \.env\.example: PASSWORD/);
    assert.match(r.stdout, /FIXED in \.env\.example: API_SECRET/);
    const written = fs.readFileSync(path.join(dir, '.env.example'), 'utf8');
    assert.match(written, /^PASSWORD=/m);
    assert.match(written, /^API_SECRET=/m);
    // Secret-named keys get a placeholder, never a real or guessable value.
    assert.doesNotMatch(written, /^PASSWORD=(?!your_value_here$).+/m);
    assert.doesNotMatch(written, /^API_SECRET=(?!your_value_here$).+/m);
    assert.doesNotMatch(r.stdout, /SECRET in/);
    const after = run(['check', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(after.status, 0, 'a re-run must pass once the keys are documented');
    assert.doesNotMatch(after.stdout, /NOT DOCUMENTED/);
  }

  // --- check --fix: a key both used in code and declared in the schema is fixed once (issue #469)
  {
    const dir = mkProject({
      'src/app.js': 'console.log(process.env.EXTRA_KEY);\n',
      '.env.example': 'PORT=\n',
      'env.schema.js': "module.exports = { PORT: { type: 'port' }, EXTRA_KEY: { type: 'string' } };\n",
    });
    const r = run(['check', dir, '--schema', 'env.schema.js', '--fix'], dir);
    assert.strictEqual(r.status, 0, `--fix should pass, got ${r.status}: ${r.stdout}${r.stderr}`);
    const written = fs.readFileSync(path.join(dir, '.env.example'), 'utf8');
    assert.strictEqual(written.split('\n').filter(l => l.startsWith('EXTRA_KEY=')).length, 1, 'the key must be appended exactly once');
    assert.strictEqual((r.stdout.match(/FIXED in \.env\.example: EXTRA_KEY/g) || []).length, 1, 'the key must be reported fixed exactly once');
    const rj = run(['check', dir, '--schema', 'env.schema.js', '--fix', '--json'], dir);
    assert.strictEqual(rj.status, 0);
    assert.deepStrictEqual(JSON.parse(rj.stdout).fixed, [], 'a second --fix run has nothing left to fix');
  }

  // --- check: missing .env.example exits 2 with a hint ----------------------
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE });
    const r = run(['check', dir], dir);
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /\.env\.example not found/);
    assert.match(r.stderr, /env-saaf example/);
  }

  // --- scan: lists used vars on stdout, exit 0 -------------------------------
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE, 'lib/util.js': 'module.exports = process.env.PORT;\n' });
    const r = run(['scan', dir], dir);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout.trim(), 'DATABASE_URL\nPORT');
  }

  // --- scan --json on an empty project: ok with empty vars, note on stderr --
  {
    const dir = mkProject({ 'README.md': '# nothing here\n' });
    const r = run(['scan', dir, '--json'], dir);
    assert.strictEqual(r.status, 0);
    assert.deepStrictEqual(JSON.parse(r.stdout), { ok: true, vars: [], locations: {} });
    const plain = run(['scan', dir], dir);
    assert.strictEqual(plain.status, 0);
    assert.match(plain.stderr, /No process\.env usage found\./);
  }

  // --- scan: UNUSED warnings go to stderr and never change the exit code -----
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE, '.env.example': EXAMPLE_BOTH + 'LEGACY_KEY=\n' });
    const r = run(['scan', dir], dir);
    assert.strictEqual(r.status, 0);
    assert.match(r.stderr, /UNUSED: LEGACY_KEY/);
    assert.strictEqual(r.stdout.trim(), 'DATABASE_URL\nPORT');
  }

  // --- example --write: creates the file, then refuses without --force ------
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE });
    const w = run(['example', dir, '--write'], dir);
    assert.strictEqual(w.status, 0);
    const written = fs.readFileSync(path.join(dir, '.env.example'), 'utf8');
    assert.match(written, /^DATABASE_URL=$/m);
    assert.match(written, /^PORT=$/m);
    const again = run(['example', dir, '--write'], dir);
    assert.strictEqual(again.status, 1, 'refuses to overwrite');
    assert.match(again.stderr, /already exist/);
    const forced = run(['example', dir, '--write', '--force'], dir);
    assert.strictEqual(forced.status, 0);
  }

  // --- example --write on a project with no usage: refuses, writes nothing ---
  {
    const dir = mkProject({ 'README.md': 'no code\n' });
    const r = run(['example', dir, '--write'], dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /nothing to write/);
    assert.ok(!fs.existsSync(path.join(dir, '.env.example')));
  }

  // --- init -> check round-trip in a CommonJS project ------------------------
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE, 'package.json': '{"name":"tmp-cjs"}\n' });
    const init = run(['init', dir], dir);
    assert.strictEqual(init.status, 0, init.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'env.schema.js')), 'CJS project gets env.schema.js');
    assert.ok(fs.existsSync(path.join(dir, '.env.example')));
    // The scanned keys are folded into the scaffold (issue #171), so the
    // post-init check reports no MISSING lines; the scaffold's own fixed keys
    // are declared in the schema, so --schema counts them as used (issue #506)
    // and the check passes instead of failing on UNUSED per #113.
    const example = fs.readFileSync(path.join(dir, '.env.example'), 'utf8');
    assert.match(example, /^PORT=/m);
    assert.match(example, /^DATABASE_URL=/m);
    const check = run(['check', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(check.status, 0, check.stdout + check.stderr);
    assert.ok(!/MISSING/.test(check.stdout), `no MISSING after init: ${check.stdout}`);
    assert.ok(!/UNUSED/.test(check.stdout), `no UNUSED after init: ${check.stdout}`);
    assert.match(check.stdout, /all clean/);
    // init refuses to overwrite without --force
    const again = run(['init', dir], dir);
    assert.strictEqual(again.status, 1);
    assert.match(again.stderr, /already exist/);
  }

  // --- init --from-env infers types and never copies source values ------------
  {
    const source = 'PORT=4321\nDEBUG=true\nAPI_SECRET=sensitive-fixture-content\nAPP_LABEL=private-label\n';
    const dir = mkProject({ '.env': source, 'src/app.js': 'console.log(process.env.PORT);\n' });
    const init = run(['init', dir, '--from-env'], dir);
    assert.strictEqual(init.status, 0, init.stderr);
    const schema = path.join(dir, 'env.schema.js');
    assert.deepStrictEqual(require(schema), {
      PORT: { type: 'port' },
      DEBUG: { type: 'boolean' },
      API_SECRET: { type: 'string' },
      APP_LABEL: { type: 'string' },
    });
    const example = fs.readFileSync(path.join(dir, '.env.example'), 'utf8');
    assert.match(example, /^API_SECRET=$/m);
    assert.doesNotMatch(example + fs.readFileSync(schema, 'utf8') + init.stdout, /sensitive-fixture-content|private-label|4321/);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.env'), 'utf8'), source);
    const check = run(['check', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(check.status, 0, check.stdout + check.stderr);
  }

  {
    const source = 'PORT=4321\n';
    const dir = mkProject({ '.env.local': source, '.env.example': 'OLD=template\n' });
    const args = ['init', dir, '--from-env=.env.local'];
    const refusal = run(args, dir);
    assert.strictEqual(refusal.status, 1);
    assert.match(refusal.stderr, /\.env\.example already exists/);
    assert.ok(!fs.existsSync(path.join(dir, 'env.schema.js')));
    const alias = run([...args, '--schema', '.env.local', '--force'], dir);
    assert.strictEqual(alias.status, 2);
    assert.match(alias.stderr, /would overwrite the input/);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.env.local'), 'utf8'), source);
    const init = run([...args, '--force'], dir);
    assert.strictEqual(init.status, 0, init.stderr);
    const check = run(['check', dir, '--schema', 'env.schema.js', '--values', '.env.local'], dir);
    assert.strictEqual(check.status, 0, check.stdout + check.stderr);
  }

  {
    const dir = mkProject({});
    const missing = run(['init', dir, '--from-env'], dir);
    assert.strictEqual(missing.status, 2);
    assert.match(missing.stderr, /\.env\x22? not found/);
    const mixed = run(['init', dir, '--from-env', '--from-example'], dir);
    assert.strictEqual(mixed.status, 2);
    assert.match(mixed.stderr, /--from-env cannot be combined with --from-example/);
    assert.ok(!fs.existsSync(path.join(dir, '.env.example')));
    assert.ok(!fs.existsSync(path.join(dir, 'env.schema.js')));
  }

  // --- init -> check round-trip in a "type": "module" project (issue #184) ---
  {
    const dir = mkProject({
      'package.json': '{"name":"tmp-esm","type":"module"}\n',
      'src/app.js': SRC_WITH_USAGE,
    });
    const init = run(['init', dir], dir);
    assert.strictEqual(init.status, 0, init.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'env.schema.cjs')), 'ESM project gets env.schema.cjs');
    assert.ok(!fs.existsSync(path.join(dir, 'env.schema.js')));
    const check = run(['check', dir, '--schema', 'env.schema.cjs'], dir);
    assert.ok(!/MISSING/.test(check.stdout), `no MISSING after init in ESM project: ${check.stdout}`);
  }

  // --- missing directory: exit 2, clear message, no stack trace --------------
  {
    const dir = mkProject({});
    const missing = path.join(dir, 'nope');
    const r = run(['check', missing], dir);
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /does not exist/);
    assert.ok(!/at Object\.|at Module\./.test(r.stderr), 'no raw Node stack trace');
    const rj = run(['scan', missing, '--json'], dir);
    assert.strictEqual(rj.status, 2);
    assert.strictEqual(JSON.parse(rj.stdout).ok, false);
  }

  // --- global flags: --version exits 0 before any command --------------------
  {
    const dir = mkProject({});
    const v = run(['--version'], dir);
    assert.strictEqual(v.status, 0);
    assert.match(v.stdout, /^env-saaf \d+\.\d+\.\d+/);
    const after = run(['check', dir, '--version'], dir);
    assert.strictEqual(after.status, 0);
    assert.match(after.stdout, /^env-saaf /);
  }

  // --- init --from-example infers 'jwt' for JWT-shaped values (issue #493) ---
  {
    const dir = mkProject({
      '.env.example': [
        'AUTH_TOKEN=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
        'DATABASE_URL=postgres://app:changeme@db:5432/appdb',
        'PORT=3000',
        '',
      ].join('\n'),
    });
    const init = run(['init', dir, '--from-example'], dir);
    assert.strictEqual(init.status, 0, init.stderr);
    const schema = fs.readFileSync(path.join(dir, 'env.schema.js'), 'utf8');
    assert.match(schema, /AUTH_TOKEN:\s*\{\s*type:\s*'jwt'\s*\}/);
    assert.match(schema, /DATABASE_URL:\s*\{\s*type:\s*'url'\s*\}/);
    assert.match(schema, /PORT:\s*\{\s*type:\s*'port'\s*\}/);
    // The generated schema validates the example's own sample values — but the
    // JWT sample itself is flagged as a likely real secret (#416), so check
    // asks for a placeholder instead of passing: the sample must not be
    // committed as-is.
    const check = run(['check', dir, '--file', '.env.example', '--schema', 'env.schema.js'], dir);
    assert.strictEqual(check.status, 1, check.stdout + check.stderr);
    assert.match(check.stdout, /SECRET in \.env\.example: AUTH_TOKEN/);
    // A truncated token stays 'string' — inference never invents a jwt rule.
    const dir2 = mkProject({
      '.env.example': 'BROKEN_TOKEN=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0\n',
    });
    const init2 = run(['init', dir2, '--from-example'], dir2);
    assert.strictEqual(init2.status, 0, init2.stderr);
    const schema2 = fs.readFileSync(path.join(dir2, 'env.schema.js'), 'utf8');
    assert.match(schema2, /BROKEN_TOKEN:\s*\{\s*type:\s*'string'\s*\}/);
  }

  // --- print redacts passwords embedded in credential URLs --------------------
{
  const dir = mkProject({
    '.env': [
  'DATABASE_URL=postgres://user:supersecret@localhost:5432/mydb',
  'API_URL=https://example.com/api',
  'PORT=3000',
].join('\n') + '\n',
    'env.schema.js': `
      module.exports = {
  DATABASE_URL: { type: 'url', required: true },
  API_URL: { type: 'url', required: true },
  PORT: { type: 'port', required: true }
};
    `,
  });

  const text = run(['print', '.', '--schema', 'env.schema.js'], dir);
  assert.strictEqual(text.status, 0);
  assert.match(
    text.stdout,
    /DATABASE_URL=postgres:\/\/user:\*\*\*@localhost:5432\/mydb/,
    `password should be redacted in text output:\n${text.stdout}`
  );
  assert.ok(!text.stdout.includes('supersecret'));

  const json = run(['print', '.', '--schema', 'env.schema.js', '--json'], dir);
  assert.strictEqual(json.status, 0);

  const parsed = JSON.parse(json.stdout);
  assert.strictEqual(
    parsed.DATABASE_URL,
    'postgres://user:***@localhost:5432/mydb'
  );
  assert.ok(!json.stdout.includes('supersecret'));
    const revealed = run(
    ['print', '.', '--schema', 'env.schema.js', '--reveal'],
    dir
  );
  assert.strictEqual(revealed.status, 0);
  assert.match(
    revealed.stdout,
    /DATABASE_URL=postgres:\/\/user:supersecret@localhost:5432\/mydb/
  );
}

  // --- print: passwords in array-of-URL values are redacted (issue #505) ------
  {
    const dir = mkProject({
      'env.schema.js': [
        'module.exports = {',
        "  DATABASE_URL: { type: 'url', required: true },",
        "  REPLICAS: { type: 'array', of: 'url', required: true },",
        "  NAME: { type: 'string', required: true },",
        '};',
        '',
      ].join('\n'),
      '.env': [
        'DATABASE_URL=postgres://user:pass@localhost:5432/mydb',
        'REPLICAS=mysql://ro:pw1@db1:3306/app,mysql://ro:pw2@db2:3306/app',
        'NAME=a:b@c',
        '',
      ].join('\n'),
    });
    const text = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, /^DATABASE_URL=postgres:\/\/user:\*\*\*@localhost:5432\/mydb$/m);
    assert.match(text.stdout, /^REPLICAS=mysql:\/\/ro:\*\*\*@db1:3306\/app,mysql:\/\/ro:\*\*\*@db2:3306\/app$/m);
    // No password: the URL prints exactly as before, as does a non-URL value.
    assert.match(text.stdout, /^NAME=a:b@c$/m);
    for (const secret of ['pass@', 'pw1', 'pw2']) {
      assert.ok(!text.stdout.includes(secret), `text output leaks ${secret}`);
    }

    const json = run(['print', dir, '--schema', 'env.schema.js', '--json'], dir);
    assert.strictEqual(json.status, 0, json.stderr);
    const values = JSON.parse(json.stdout);
    assert.strictEqual(values.DATABASE_URL, 'postgres://user:***@localhost:5432/mydb');
    assert.deepStrictEqual(values.REPLICAS, ['mysql://ro:***@db1:3306/app', 'mysql://ro:***@db2:3306/app']);
    assert.strictEqual(values.NAME, 'a:b@c');

    // --reveal still prints the real values.
    const revealed = run(['print', dir, '--schema', 'env.schema.js', '--json', '--reveal'], dir);
    assert.strictEqual(JSON.parse(revealed.stdout).REPLICAS[0], 'mysql://ro:pw1@db1:3306/app');
    const revealedText = run(['print', dir, '--schema', 'env.schema.js', '--reveal'], dir);
    assert.strictEqual(revealedText.status, 0, revealedText.stderr);
    assert.match(revealedText.stdout, /^REPLICAS=mysql:\/\/ro:pw1@db1:3306\/app,mysql:\/\/ro:pw2@db2:3306\/app$/m);
  }

  // --- print: array rules use env syntax; JSON values keep JSON syntax (#529) ---
  {
    const input = [
      'NAMES=alpha,beta', 'COUNTS=1,2', 'FLAGS=true,false',
      'DATES=2026-01-01,2026-02-01', 'DELAYS=1s,2m',
      'DATA={"n":1}|false|"word"|[2]|null',
      'APP_CACHE_NODES=alpha,beta|gamma',
      'PAYLOAD=[1,"two"]', 'CONFIG={"ok":true}',
      'WHEN=2026-03-01', 'ENABLED=false', 'PORT=3000', 'NAME=demo', '',
    ].join('\n');
    const dir = mkProject({
      '.env': input,
      'env.schema.js': `module.exports = {
        NAMES: { type: 'array' },
        COUNTS: { type: 'array', of: 'int' },
        FLAGS: { type: 'array', of: 'boolean' },
        DATES: { type: 'array', of: 'date' },
        DELAYS: { type: 'array', of: 'duration' },
        DATA: { type: 'array', of: 'json', separator: '|' },
        APP: { prefix: 'APP_', schema: {
          CACHE: { prefix: 'CACHE_', schema: {
            NODES: { type: 'array', separator: '|' },
          } },
        } },
        SINGLE: { type: 'array', default: ['one'] },
        EMPTY: { type: 'array', default: [] },
        PAYLOAD: { type: 'json' }, CONFIG: { type: 'json' },
        WHEN: { type: 'date' }, ENABLED: { type: 'boolean' },
        PORT: { type: 'port' }, NAME: { type: 'string' },
      };\n`,
    });
    const text = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.strictEqual(text.stdout, [
      'NAMES=alpha,beta', 'COUNTS=1,2', 'FLAGS=true,false',
      'DATES=2026-01-01T00:00:00.000Z,2026-02-01T00:00:00.000Z',
      'DELAYS=1000,120000', 'DATA={"n":1}|false|"word"|[2]|null',
      'APP_CACHE_NODES=alpha,beta|gamma', 'SINGLE=one', 'EMPTY=',
      'PAYLOAD=[1,"two"]', 'CONFIG={"ok":true}',
      'WHEN=2026-03-01T00:00:00.000Z', 'ENABLED=false', 'PORT=3000', 'NAME=demo', '',
    ].join('\n'));
    const schema = require(path.join(dir, 'env.schema.js'));
    const expected = validateEnv(schema, parseEnvFile(input));
    assert.deepStrictEqual(validateEnv(schema, parseEnvFile(text.stdout)), expected);
    const json = run(['print', dir, '--schema', 'env.schema.js', '--json'], dir);
    assert.strictEqual(json.status, 0, json.stderr);
    assert.deepStrictEqual(JSON.parse(json.stdout), JSON.parse(JSON.stringify(expected)));
  }

  // --- print: whole-array redaction stays intact in either format (#529) ---
  {
    const dir = mkProject({
      '.env': 'HIDDEN=alpha,beta\nAPI_KEY=12,34\n',
      'env.schema.js': `module.exports = {
        HIDDEN: { type: 'array', sensitive: true },
        API_KEY: { type: 'array', of: 'int' },
      };\n`,
    });
    const text = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.strictEqual(text.stdout, 'HIDDEN=[REDACTED]\nAPI_KEY=[REDACTED]\n');
    const json = run(['print', dir, '--schema', 'env.schema.js', '--json'], dir);
    assert.strictEqual(json.status, 0, json.stderr);
    assert.deepStrictEqual(JSON.parse(json.stdout), { HIDDEN: '[REDACTED]', API_KEY: '[REDACTED]' });
    const revealed = run(['print', dir, '--schema', 'env.schema.js', '--reveal'], dir);
    assert.strictEqual(revealed.status, 0, revealed.stderr);
    assert.strictEqual(revealed.stdout, 'HIDDEN=alpha,beta\nAPI_KEY=12,34\n');
  }

  // --- print: bigint items stay literal; separator-containing items are quoted (#529, #468) ---
  {
    const dir = mkProject({
      '.env': '',
      'env.schema.js': `module.exports = {
        IDS: { type: 'array', of: 'bigint', default: [9007199254740993n, -9007199254740993n] },
        VALUES: { type: 'array', default: ['a,b', 'c'] },
      };\n`,
    });
    const text = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(text.status, 0, text.stderr);
    // Issue #468: an item containing the separator is quoted, so the printed
    // line parses back to the same values instead of splitting in two.
    assert.strictEqual(text.stdout, 'IDS=9007199254740993,-9007199254740993\nVALUES="a,b",c\n');
  }

  // --- print text output round-trips through parseEnvFile + validateEnv (#536)
  // Unquoted values containing " #" are out of scope: parseEnvFile treats that
  // as an inline comment (dotenv behaviour), so such values must be quoted by
  // the user. This suite does not change the parser.
  {
    const envInput = [
      'NAME=hello world',
      'DATABASE_URL=postgres://user:supersecret@localhost:5432/mydb',
      'WHEN=2026-03-01',
      'CONFIG={"ok":true,"n":1}',
      'ORDER_ID=9007199254740993',
      'TAGS=alpha|beta|gamma',
      'APP_CACHE_NODES=one,two',
      'SECRET_TOKEN=supersecret',
      'HIDDEN=alpha,beta',
      '',
    ].join('\n');
    const dir = mkProject({
      '.env': envInput,
      'env.schema.js': `module.exports = {
        NAME: { type: 'string' },
        DATABASE_URL: { type: 'url' },
        WHEN: { type: 'date' },
        CONFIG: { type: 'json' },
        ORDER_ID: { type: 'bigint' },
        TAGS: { type: 'array', separator: '|' },
        APP: { prefix: 'APP_', schema: {
          CACHE: { prefix: 'CACHE_', schema: {
            NODES: { type: 'array' },
          } },
        } },
        TITLE: { type: 'string', default: 'from default' },
        SECRET_TOKEN: { type: 'string', sensitive: true },
        HIDDEN: { type: 'array', sensitive: true },
      };\n`,
    });
    const textOut = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(textOut.status, 0, textOut.stderr);
    assert.ok(!textOut.stdout.includes('supersecret'), 'masked print must not leak the secret');
    assert.match(textOut.stdout, /^DATABASE_URL=postgres:\/\/user:\*\*\*@localhost:5432\/mydb$/m);
    assert.match(textOut.stdout, /^HIDDEN=\[REDACTED\]$/m);
    assert.match(textOut.stdout, /^TITLE=from default$/m);

    const schema = require(path.join(dir, 'env.schema.js'));
    const parsed = parseEnvFile(textOut.stdout);
    // Masked values stay masked in the parsed file, never as the real value.
    assert.strictEqual(parsed.SECRET_TOKEN.includes('supersecret'), false);
    assert.notStrictEqual(parsed.SECRET_TOKEN, 'supersecret');
    assert.strictEqual(parsed.HIDDEN, '[REDACTED]');
    assert.ok(!String(parsed.HIDDEN).includes('alpha'));

    const unmaskedSchema = {
      NAME: schema.NAME,
      DATABASE_URL: schema.DATABASE_URL,
      WHEN: schema.WHEN,
      CONFIG: schema.CONFIG,
      ORDER_ID: schema.ORDER_ID,
      TAGS: schema.TAGS,
      APP: schema.APP,
      TITLE: schema.TITLE,
    };
    const unmaskedInput = [
      'NAME=hello world',
      'DATABASE_URL=https://example.com/api',
      'WHEN=2026-03-01',
      'CONFIG={"ok":true,"n":1}',
      'ORDER_ID=9007199254740993',
      'TAGS=alpha|beta|gamma',
      'APP_CACHE_NODES=one,two',
      '',
    ].join('\n');
    const unmaskedDir = mkProject({
      '.env': unmaskedInput,
      'env.schema.js': 'module.exports = ' + JSON.stringify(unmaskedSchema) + ';\n',
    });
    // Recreate the nested schema in JS (JSON.stringify drops nothing here; APP is plain objects)
    fs.writeFileSync(path.join(unmaskedDir, 'env.schema.js'), `module.exports = {
      NAME: { type: 'string' },
      DATABASE_URL: { type: 'url' },
      WHEN: { type: 'date' },
      CONFIG: { type: 'json' },
      ORDER_ID: { type: 'bigint' },
      TAGS: { type: 'array', separator: '|' },
      APP: { prefix: 'APP_', schema: {
        CACHE: { prefix: 'CACHE_', schema: {
          NODES: { type: 'array' },
        } },
      } },
      TITLE: { type: 'string', default: 'from default' },
    };\n`);
    const unmaskedPrint = run(['print', unmaskedDir, '--schema', 'env.schema.js'], unmaskedDir);
    assert.strictEqual(unmaskedPrint.status, 0, unmaskedPrint.stderr);
    const unmaskedLoaded = require(path.join(unmaskedDir, 'env.schema.js'));
    const expected = validateEnv(unmaskedLoaded, parseEnvFile(unmaskedInput));
    assert.deepStrictEqual(validateEnv(unmaskedLoaded, parseEnvFile(unmaskedPrint.stdout)), expected);

    // A deliberately broken print format fails the round-trip: dates must stay ISO.
    const broken = unmaskedPrint.stdout.replace('WHEN=2026-03-01T00:00:00.000Z', 'WHEN=not-a-date');
    assert.throws(
      () => validateEnv(unmaskedLoaded, parseEnvFile(broken)),
      /WHEN/,
    );
  }

  // --- print quotes values that need quoting so text output round-trips (#559)
  // A newline, leading/trailing spaces, a double quote or ' #' in a value
  // used to be printed bare, so the output could not be parsed back (the
  // newline case threw `line 2: expected KEY=VALUE`; the rest silently
  // changed the value). print now double-quotes those values; plain values
  // are unchanged, and JSON values keep their JSON syntax.
  {
    const dir = mkProject({
      '.env': 'MULTI="line1\nline2"\nPADDED="  spaced  "\nQUOTED=\'say "hi"\'\nHASHED="has #hash"\nPLAIN=plain\n',
      'env.schema.js': `module.exports = {
        MULTI: { type: 'string' },
        PADDED: { type: 'string', trim: false },
        QUOTED: { type: 'string' },
        HASHED: { type: 'string' },
        PLAIN: { type: 'string' },
      };\n`,
    });
    const textOut = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(textOut.status, 0, textOut.stderr);
    assert.match(textOut.stdout, /^MULTI="line1\\nline2"$/m);
    assert.match(textOut.stdout, /^PADDED="  spaced  "$/m);
    assert.match(textOut.stdout, /^QUOTED="say \\"hi\\""$/m);
    assert.match(textOut.stdout, /^HASHED="has #hash"$/m);
    assert.match(textOut.stdout, /^PLAIN=plain$/m);
    const schema = require(path.join(dir, 'env.schema.js'));
    const expected = validateEnv(schema, parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')));
    assert.deepStrictEqual(validateEnv(schema, parseEnvFile(textOut.stdout)), expected);
  }

  // --- print quotes array items that contain the separator, so text output round-trips (#468)
  {
    const dir = mkProject({
      '.env': 'NAMES="Doe, John",Smith\nNOTES="say ""hi""",ok\nPLAIN=alpha,beta\n',
      'env.schema.js': `module.exports = {
        NAMES: { type: 'array' },
        NOTES: { type: 'array' },
        PLAIN: { type: 'array' },
      };\n`,
    });
    const textOut = run(['print', dir, '--schema', 'env.schema.js'], dir);
    assert.strictEqual(textOut.status, 0, textOut.stderr);
    assert.match(textOut.stdout, /^NAMES="Doe, John",Smith$/m);
    assert.match(textOut.stdout, /^NOTES="say ""hi""",ok$/m);
    assert.match(textOut.stdout, /^PLAIN=alpha,beta$/m);
    const schema = require(path.join(dir, 'env.schema.js'));
    const expected = validateEnv(schema, parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')));
    assert.deepStrictEqual(validateEnv(schema, parseEnvFile(textOut.stdout)), expected);
  }

  // --- unknown command prints usage and exits 2 -------------------------------
  {
    const dir = mkProject({});
    const r = run(['frobnicate', dir], dir);
    assert.strictEqual(r.status, 2);
    assert.match(r.stdout, /Usage: env-saaf/);
  }

  // --- print --json serializes bigint as a decimal string (issue #556) --------
  {
    const dir = mkProject({
      'env.schema.cjs': "module.exports = { ORDER_ID: { type: 'bigint', required: true } };\n",
      '.env': 'ORDER_ID=9007199254740993\n',
    });
    const text = run(['print', dir, '--schema', 'env.schema.cjs'], dir);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.match(text.stdout, /^ORDER_ID=9007199254740993\n$/);

    const r = run(['print', dir, '--schema', 'env.schema.cjs', '--json'], dir);
    assert.strictEqual(r.status, 0, `print --json should exit 0, got ${r.status}: ${r.stdout}${r.stderr}`);
    assert.strictEqual(r.stderr, '');
    const payload = JSON.parse(r.stdout);
    assert.strictEqual(payload.ORDER_ID, '9007199254740993');
    assert.strictEqual(typeof payload.ORDER_ID, 'string');
    assert.ok(!r.stdout.includes('9007199254740993') || payload.ORDER_ID === '9007199254740993');
  }

  {
    const dir = mkProject({
      'env.schema.cjs': "module.exports = { IDS: { type: 'array', of: 'bigint', required: true } };\n",
      '.env': 'IDS=9007199254740993,9007199254740994\n',
    });
    const r = run(['print', dir, '--schema', 'env.schema.cjs', '--json'], dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(JSON.parse(r.stdout).IDS, ['9007199254740993', '9007199254740994']);
  }

  {
    const dir = mkProject({
      'env.schema.cjs': "module.exports = { db: { prefix: 'DB_', schema: { ORDER_ID: { type: 'bigint', required: true } } } };\n",
      '.env': 'DB_ORDER_ID=9007199254740993\n',
    });
    const r = run(['print', dir, '--schema', 'env.schema.cjs', '--json'], dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(JSON.parse(r.stdout).db.ORDER_ID, '9007199254740993');
  }

  {
    const dir = mkProject({
      'env.schema.cjs': "module.exports = { ORDER_ID: { type: 'bigint', required: true, sensitive: true }, PORT: { type: 'port', required: true } };\n",
      '.env': 'ORDER_ID=9007199254740993\nPORT=8080\n',
    });
    const masked = run(['print', dir, '--schema', 'env.schema.cjs', '--json'], dir);
    assert.strictEqual(masked.status, 0, masked.stderr);
    const maskedPayload = JSON.parse(masked.stdout);
    assert.strictEqual(maskedPayload.ORDER_ID, '[REDACTED]');
    assert.strictEqual(maskedPayload.PORT, 8080);

    const revealed = run(['print', dir, '--schema', 'env.schema.cjs', '--json', '--reveal'], dir);
    assert.strictEqual(revealed.status, 0, revealed.stderr);
    const revealedPayload = JSON.parse(revealed.stdout);
    assert.strictEqual(revealedPayload.ORDER_ID, '9007199254740993');
    assert.strictEqual(revealedPayload.PORT, 8080);
  }

  // Issue #569: check validates .env against an inline schema found in code.
  {
    const dir = mkProject({
      'src/app.js': "const { validateEnv } = require('env-saaf');\nvalidateEnv({ PORT: { type: 'int' } });\n",
      '.env': 'PORT=abc\n',
      '.env.example': 'PORT=\n',
    });
    const r = run(['check', dir, '--json'], dir);
    assert.strictEqual(r.status, 1, r.stderr + r.stdout);
    const payload = JSON.parse(r.stdout);
    assert.ok(Array.isArray(payload.invalid) && payload.invalid.length >= 1, r.stdout);
    assert.ok(payload.invalid.some((e) => /PORT/.test(typeof e === 'string' ? e : JSON.stringify(e))), r.stdout);
    assert.ok(/int|integer|number|PORT/i.test(JSON.stringify(payload.invalid)), r.stdout);

    const okDir = mkProject({
      'src/app.js': "const { validateEnv } = require('env-saaf');\nvalidateEnv({ PORT: { type: 'int' } });\n",
      '.env': 'PORT=3000\n',
      '.env.example': 'PORT=\n',
    });
    const ok = run(['check', okDir, '--json'], okDir);
    assert.strictEqual(ok.status, 0, ok.stderr + ok.stdout);
    const okPayload = JSON.parse(ok.stdout);
    assert.deepStrictEqual(okPayload.invalid || [], []);

    const schemaFile = mkProject({
      'src/app.js': "const { validateEnv } = require('env-saaf');\nvalidateEnv({ PORT: { type: 'int' } });\n",
      'env.schema.js': "module.exports = { PORT: { type: 'string' } };\n",
      '.env': 'PORT=abc\n',
      '.env.example': 'PORT=\n',
    });
    // --schema wins: 'abc' is valid as a string, so the inline int rule is not applied.
    const schemaWins = run(['check', schemaFile, '--schema', 'env.schema.js', '--json'], schemaFile);
    assert.strictEqual(schemaWins.status, 0, schemaWins.stderr + schemaWins.stdout);

    const nonLiteral = mkProject({
      'src/app.js': "const schema = { PORT: { type: 'int' } };\nvalidateEnv(schema);\nconsole.log(process.env.PORT);\n",
      '.env': 'PORT=abc\n',
      '.env.example': 'PORT=\n',
    });
    const ignored = run(['check', nonLiteral, '--json'], nonLiteral);
    assert.strictEqual(ignored.status, 0, ignored.stderr + ignored.stdout);
  }

  // Issue #475: `diff` compares two env files by key set (and optionally values).
  {
    const dir = mkProject({
      '.env': 'PORT=3000\nHOST=localhost\nSECRET=alpha\n',
      '.env.production': 'PORT=8080\nHOST=localhost\nDEBUG=false\n',
    });
    const r = run(['diff', '.env', '.env.production'], dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.ok(/only in \.env: SECRET/.test(r.stdout), r.stdout);
    assert.ok(/only in \.env\.production: DEBUG/.test(r.stdout), r.stdout);
    assert.ok(!/changed/.test(r.stdout), `values stay hidden without --values: ${r.stdout}`);
    assert.ok(!/alpha|8080|3000|false/.test(r.stdout + r.stderr), `no values leaked: ${r.stdout}${r.stderr}`);

    const sameKeys = run(['diff', '.env', '.env'], dir);
    assert.strictEqual(sameKeys.status, 0, sameKeys.stderr);
    assert.ok(/same keys/.test(sameKeys.stdout), sameKeys.stdout);

    const withValues = run(['diff', '.env', '.env.production', '--values'], dir);
    assert.strictEqual(withValues.status, 1, withValues.stderr);
    assert.ok(/changed: PORT/.test(withValues.stdout), withValues.stdout);
    assert.ok(!/3000|8080|alpha/.test(withValues.stdout + withValues.stderr), `no values leaked with --values: ${withValues.stdout}`);

    const json = run(['diff', '.env', '.env.production', '--json'], dir);
    assert.strictEqual(json.status, 1, json.stderr);
    const payload = JSON.parse(json.stdout);
    assert.deepStrictEqual(payload.onlyInA, ['SECRET']);
    assert.deepStrictEqual(payload.onlyInB, ['DEBUG']);
    assert.deepStrictEqual(payload.changed, ['PORT']);
    assert.strictEqual(payload.ok, false);

    const missing = run(['diff', '.env', '.env.missing'], dir);
    assert.strictEqual(missing.status, 2, missing.stderr);
    assert.ok(/not found/.test(missing.stderr), missing.stderr);

    const usage = run(['diff', '.env'], dir);
    assert.strictEqual(usage.status, 2, usage.stderr);
    assert.ok(/two files/.test(usage.stderr), usage.stderr);
  }

  // Issue #576: `diff --values` exits 1 when a value differs, even when the
  // key sets match (it used to print `changed: ...` and still exit 0).
  {
    const dir = mkProject({
      '.env': 'PORT=3000\nHOST=localhost\n',
      '.env.production': 'PORT=8080\nHOST=localhost\n',
    });
    const withValues = run(['diff', '.env', '.env.production', '--values'], dir);
    assert.strictEqual(withValues.status, 1, withValues.stderr);
    assert.ok(/changed: PORT/.test(withValues.stdout), withValues.stdout);
    assert.ok(!/3000|8080/.test(withValues.stdout + withValues.stderr), `no values leaked: ${withValues.stdout}`);

    const json = run(['diff', '.env', '.env.production', '--values', '--json'], dir);
    assert.strictEqual(json.status, 1, json.stderr);
    const payload = JSON.parse(json.stdout);
    assert.strictEqual(payload.ok, false);
    assert.deepStrictEqual(payload.onlyInA, []);
    assert.deepStrictEqual(payload.onlyInB, []);
    assert.deepStrictEqual(payload.changed, ['PORT']);

    // Same keys and same values: still exit 0 with --values.
    const same = run(['diff', '.env', '.env', '--values'], dir);
    assert.strictEqual(same.status, 0, same.stderr);
  }

  // Issue #578: a --schema file that cannot be loaded reports one clean line
  // and exit 2, without Node's `Require stack:` block.
  {
    const dir = mkProject({
      'src/app.js': SRC_WITH_USAGE,
      '.env.example': EXAMPLE_BOTH,
      'throws.schema.js': "throw new Error('boom while loading');\n",
      'broken.schema.json': '{ "PORT": ',
    });
    const missing = run(['check', dir, '--schema', 'nope.json'], dir);
    assert.strictEqual(missing.status, 2, missing.stdout + missing.stderr);
    assert.ok(missing.stderr.startsWith('env-saaf: cannot load schema nope.json: '), missing.stderr);
    assert.ok(!/Require stack/.test(missing.stdout + missing.stderr), missing.stderr);
    assert.strictEqual(missing.stderr.trim().split('\n').length, 1, missing.stderr);

    const missingJson = run(['check', dir, '--schema', 'nope.json', '--json'], dir);
    assert.strictEqual(missingJson.status, 2, missingJson.stderr);
    const payload = JSON.parse(missingJson.stdout);
    assert.strictEqual(payload.ok, false);
    assert.ok(payload.error.startsWith('env-saaf: cannot load schema nope.json: '), payload.error);
    assert.ok(!/Require stack|\n/.test(payload.error), payload.error);

    const throws = run(['check', dir, '--schema', 'throws.schema.js'], dir);
    assert.strictEqual(throws.status, 2, throws.stderr);
    assert.strictEqual(throws.stderr.trim(), 'env-saaf: cannot load schema throws.schema.js: boom while loading');

    const malformed = run(['check', dir, '--schema', 'broken.schema.json'], dir);
    assert.strictEqual(malformed.status, 2, malformed.stderr);
    assert.ok(malformed.stderr.startsWith('env-saaf: cannot load schema broken.schema.json: '), malformed.stderr);
    assert.strictEqual(malformed.stderr.trim().split('\n').length, 1, malformed.stderr);
  }

  // Issue #579: a generateExample placeholder left in the real .env fails
  // `check` with the key named and the value never echoed.
  {
    const files = {
      'src/app.js': 'const k = process.env.API_KEY;\nconst p = process.env.PORT;\nconst u = process.env.SITE_URL;\nconst e = process.env.ADMIN_EMAIL;\nconst d = process.env.DB_PASS;\nconst c = process.env.CACHE;\nconsole.log(k, p, u, e, d, c);\n',
      '.env.example': 'API_KEY=\nPORT=\nSITE_URL=\nADMIN_EMAIL=\nDB_PASS=\nCACHE=\n',
      'env.schema.js': "module.exports = {\n  API_KEY: { type: 'string' },\n  PORT: { type: 'port' },\n  SITE_URL: { type: 'url' },\n  ADMIN_EMAIL: { type: 'email' },\n  DB_PASS: { type: 'string', sensitive: true },\n  CACHE: { type: 'string', choices: ['none', 'redis'] },\n};\n",
    };
    const bad = mkProject({
      ...files,
      '.env': 'API_KEY=your_value_here\nPORT=3000\nSITE_URL=https://example.com\nADMIN_EMAIL=user@example.com\nDB_PASS=changeme\nCACHE=none\n',
    });
    const r = run(['check', bad, '--schema', 'env.schema.js'], bad);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    for (const key of ['API_KEY', 'SITE_URL', 'ADMIN_EMAIL', 'DB_PASS']) {
      assert.match(r.stdout, new RegExp(`PLACEHOLDER in \\.env: ${key} `));
    }
    assert.doesNotMatch(r.stdout, /PLACEHOLDER in \.env: (?:PORT|CACHE) /);
    assert.doesNotMatch(r.stdout + r.stderr, /your_value_here|example\.com|changeme/);
    const json = run(['check', bad, '--schema', 'env.schema.js', '--json'], bad);
    assert.strictEqual(json.status, 1, json.stdout + json.stderr);
    assert.deepStrictEqual(JSON.parse(json.stdout).placeholders, ['API_KEY', 'SITE_URL', 'ADMIN_EMAIL', 'DB_PASS']);
    assert.doesNotMatch(json.stdout, /your_value_here|example\.com|changeme/);

    const good = mkProject({
      ...files,
      '.env': 'API_KEY=local-dev-key-7f3a\nPORT=3000\nSITE_URL=https://app.test\nADMIN_EMAIL=ops@app.test\nDB_PASS=hunter-two-9\nCACHE=none\n',
    });
    const ok = run(['check', good, '--schema', 'env.schema.js', '--json'], good);
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.strictEqual(JSON.parse(ok.stdout).placeholders, undefined);

    const other = mkProject({ ...files, '.env.production': 'API_KEY=your_value_here\nPORT=3000\n' });
    const values = run(['check', other, '--schema', 'env.schema.js', '--values', '.env.production'], other);
    assert.strictEqual(values.status, 1, values.stdout + values.stderr);
    assert.match(values.stdout, /PLACEHOLDER in \.env\.production: API_KEY /);

    // The template itself is meant to hold placeholders, so validating it
    // with --file keeps passing.
    const template = mkProject({
      'src/app.js': 'console.log(process.env.API_KEY);\n',
      '.env.example': 'API_KEY=your_value_here\n',
      'env.schema.js': "module.exports = { API_KEY: { type: 'string' } };\n",
    });
    const self = run(['check', template, '--file', '.env.example', '--schema', 'env.schema.js'], template);
    assert.strictEqual(self.status, 0, self.stdout + self.stderr);

    const spelled = run(['check', template, '--values', './.env.example', '--schema', 'env.schema.js'], template);
    assert.strictEqual(spelled.status, 0, spelled.stdout + spelled.stderr);

    // Data and deliberate choices are not leftovers; a sample built from the
    // actual rule (protocols, separator) still is.
    const shaped = mkProject({
      'src/app.js': 'console.log(process.env.ITEMS, process.env.CACHE, process.env.MAILS, process.env.HOOK, process.env.HOME_URL, process.env.HUGE, process.env.PADDED, process.env.ALERTS, process.env.SITES, process.env.APP_NAME, process.env.POSTGRES_DB, process.env.KEY);\n',
      '.env.example': 'ITEMS=\nCACHE=\nMAILS=\nHOOK=\nHOME_URL=\nHUGE=\nPADDED=\nALERTS=\nSITES=\nAPP_NAME=\nPOSTGRES_DB=\nKEY=\n',
      'env.schema.js': "module.exports = {\n  ITEMS: { type: 'json' },\n  CACHE: { type: 'string', choices: ['none'] },\n  MAILS: { type: 'array', of: 'email', choices: ['user@example.com', 'admin@example.com', 'dev@example.com'] },\n  HOOK: { type: 'url', protocols: ['http'] },\n  HOME_URL: { type: 'url', default: 'https://example.com' },\n  HUGE: { type: 'array', of: 'url', minItems: 1000000000 },\n  PADDED: { type: 'url', minLength: 30 },\n  ALERTS: { type: 'array', of: 'email', default: ['user@example.com ', 'admin@example.com'] },\n  SITES: { type: 'array', of: 'url', separator: ';' },\n};\n",
      '.env': 'ITEMS=[1,2,3]\nCACHE=" none "\nMAILS=user@example.com,admin@example.com,dev@example.com\nHOOK=http://example.com\nHOME_URL=https://example.com\nHUGE=https://app.test\nPADDED=https://example.com/xxxxxxxxxx\nALERTS=user@example.com,admin@example.com\nSITES=https://a.example;https://b.example;https://c.example\nAPP_NAME=my-app\nPOSTGRES_DB=my_database\nKEY=your_api_key_here\n',
    });
    const shapedRun = run(['check', shaped, '--schema', 'env.schema.js', '--json'], shaped);
    assert.strictEqual(shapedRun.status, 1, shapedRun.stdout + shapedRun.stderr);
    assert.deepStrictEqual(JSON.parse(shapedRun.stdout).placeholders, ['HOOK', 'PADDED', 'SITES', 'KEY']);

    const inline = mkProject({
      'src/app.js': "const { validateEnv } = require('env-saaf');\nvalidateEnv({ API_KEY: { type: 'string' } });\n",
      '.env': 'API_KEY=your_value_here\n',
      '.env.example': 'API_KEY=\n',
    });
    const inlineRun = run(['check', inline], inline);
    assert.strictEqual(inlineRun.status, 1, inlineRun.stdout + inlineRun.stderr);
    assert.match(inlineRun.stdout, /PLACEHOLDER in \.env: API_KEY /);
  }

  // --- the assertions are real: a deliberately wrong exit-code expectation fails
  {
    const dir = mkProject({ 'src/app.js': SRC_WITH_USAGE, '.env.example': EXAMPLE_BOTH });
    const r = run(['check', dir], dir);
    assert.throws(
      () => assert.strictEqual(r.status, 99, 'deliberately wrong expectation'),
      /deliberately wrong expectation/,
    );
  }
} finally {
  cleanup();
}

console.log('test-cli.js: all CLI integration tests passed');
