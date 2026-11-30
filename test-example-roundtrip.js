// Issue #476: every example generateExample writes must pass its own schema.
// Each case runs generateExample(schema) -> parseEnvFile(text) -> validateEnv(schema, values).
// Cases that cannot round-trip by design are listed in EXCEPTIONS with the
// reason, and the suite checks that they still fail for that reason.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { generateExample, parseEnvFile, validateEnv } = require('./index');

// One schema per case. A case is [name, schema]; keys are the env names.
const one = (rule, key = 'KEY') => ({ [key]: rule });

const TYPES = [
  'string', 'number', 'int', 'bigint', 'boolean', 'url', 'file', 'port', 'email', 'json', 'uuid',
  'jwt', 'hex', 'ipv4', 'ipv6', 'semver', 'semverRange', 'base64', 'date', 'duration', 'host', 'cron',
  'timezone', 'array',
];

const CASES = [];
for (const type of TYPES) {
  CASES.push([`${type}`, one({ type })]);
  CASES.push([`${type} optional`, one({ type, required: false })]);
  CASES.push([`${type} secret-named key`, one({ type }, 'API_SECRET')]);
}

CASES.push(
  // choices
  ['string choices', one({ choices: ['dev', 'prod'] })],
  ['int choices', one({ type: 'int', choices: [3, 5] })],
  ['number choices', one({ type: 'number', choices: [1.5, 2.5] })],
  // numeric bounds
  ['number min/max', one({ type: 'number', min: 5, max: 6 })],
  ['int min', one({ type: 'int', min: 100 })],
  ['int max', one({ type: 'int', max: -5 })],
  ['port min/max', one({ type: 'port', min: 8000, max: 8001 })],
  ['bigint min', one({ type: 'bigint', min: '99999999999999999999' })],
  ['duration min', one({ type: 'duration', min: '2h' })],
  ['date min', one({ type: 'date', min: '2030-01-01' })],
  ['date max', one({ type: 'date', max: '2020-01-01' })],
  // string lengths
  ['string minLength', one({ type: 'string', minLength: 40 })],
  ['string maxLength', one({ type: 'string', maxLength: 3 })],
  ['email maxLength', one({ type: 'email', maxLength: 10 })],
  ['base64 minLength', one({ type: 'base64', minLength: 50 })],
  ['jwt minLength', one({ type: 'jwt', minLength: 500 })],
  ['hex length', one({ type: 'hex', length: 64 })],
  ['hex length with bounds', one({ type: 'hex', length: 3, minLength: 2, maxLength: 5 })],
  ['host minLength', one({ type: 'host', minLength: 80 })],
  ['semverRange minLength', one({ type: 'semverRange', minLength: 12 })],
  ['timezone minLength', one({ type: 'timezone', minLength: 12 })],
  ['array of semverRange', one({ type: 'array', of: 'semverRange' })],
  // pattern subset
  ['pattern', one({ type: 'string', pattern: '^[A-Z]{3}-\\d{2}$' })],
  ['secret-named pattern', one({ type: 'string', pattern: '^sk_[a-z0-9]{8}$' }, 'STRIPE_SECRET')],
  // protocols
  ['url https', one({ type: 'url', protocols: ['https'] })],
  ['url ftp', one({ type: 'url', protocols: ['ftp'] })],
  ['url redis', one({ type: 'url', protocols: ['redis'] })],
  // arrays
  ['array of int', one({ type: 'array', of: 'int' })],
  ['array of url https', one({ type: 'array', of: 'url', protocols: ['https'] })],
  ['array minItems', one({ type: 'array', minItems: 3 })],
  ['array separator', one({ type: 'array', separator: ';' })],
  // groups, required keys and conflicts
  ['group', { DB: { prefix: 'DB_', schema: { HOST: { type: 'host' }, PORT: { type: 'port' } } } }],
  ['several required keys', { A: { type: 'string' }, B: { type: 'int' }, C: { type: 'url' } }],
  ['conflictsWith', { A: { type: 'string', conflictsWith: ['B'] }, B: { type: 'string' } }],
);

// Cases that cannot round-trip by design, with the error they must still raise.
const EXCEPTIONS = new Map([
  // The example points at ./config.json, which generateExample does not
  // create; the file type requires an existing readable file.
  ['file', /expected a readable file/],
  ['file optional', /expected a readable file/],
  ['file secret-named key', /expected a readable file/],
]);

function roundTrip(schema) {
  const text = generateExample(schema);
  validateEnv(schema, parseEnvFile(text));
  return text;
}

let passed = 0;
for (const [name, schema] of CASES) {
  const expected = EXCEPTIONS.get(name);
  if (expected) {
    assert.throws(() => roundTrip(schema), expected, `${name}: expected the documented failure`);
  } else {
    assert.doesNotThrow(() => roundTrip(schema), `${name}: the generated example fails its own schema`);
  }
  passed++;
}
for (const name of EXCEPTIONS.keys()) {
  assert.ok(CASES.some(([caseName]) => caseName === name), `exception "${name}" names no case`);
}

// Every type of the README type table (the table whose first row is `string`) has a case.
const lines = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8').split('\n');
const start = lines.findIndex((line) => line.startsWith('| `string` |'));
assert.ok(start !== -1, 'README type table not found');
const readmeTypes = [];
for (let i = start; i < lines.length && lines[i].startsWith('|'); i++) {
  const m = /^\| `([A-Za-z0-9]+)` \|/.exec(lines[i]);
  if (m) readmeTypes.push(m[1]);
}
assert.ok(readmeTypes.length >= 20, `README type table looks truncated (${readmeTypes.length} types)`);
for (const type of readmeTypes) {
  assert.ok(TYPES.includes(type), `README type "${type}" has no round-trip case`);
}

// The check itself catches a broken placeholder: an example the schema rejects fails.
assert.throws(() => validateEnv(one({ type: 'port' }), parseEnvFile('KEY=not-a-port\n')));

console.log(`test-example-roundtrip.js: ${passed} cases (${EXCEPTIONS.size} documented exceptions), all round-trip`);
