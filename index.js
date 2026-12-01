'use strict';
/**
 * env-saaf — zero-dependency env validator.
 * v0.2.0 adds: parseEnvFile, scanCode (process.env usage in code),
 * diffEnv (used vs documented), and a CLI (bin: env-saaf).
 * v0.1.0 core: validateEnv with typed coercion.
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { isProxy } = require('node:util').types;

// Issue #294: expose the structured form of every diagnostic alongside the
// printable `errors` strings. A leading `KEY: ` is recognised only when the key
// is the whole first token (no spaces or extra colons), so global messages such
// as `unknown option "x" (validateEnv accepts: ...)` are not split at the colon
// inside them. Grouped keys are already full env names (e.g. `DB_HOST`), and
// dotted names are left intact.
function errorDetails(errors) {
  return errors.map(message => {
    const match = /^([^\s:]+): ([\s\S]*)$/.exec(message);
    return match
      ? { key: match[1], message: match[2] }
      : { key: '', message };
  });
}

// Issue #350: build printable `KEY (from path): ...` strings and structured
// `details` from the original path in parallel. Never recover `source` by
// parsing the printable form - paths may contain `): ` and must round-trip.
function applyFileSources(errors, errorSources) {
  const reported = [];
  const details = [];
  for (let i = 0; i < errors.length; i++) {
    const message = errors[i];
    const source = errorSources[i];
    const match = /^([^\s:]+): ([\s\S]*)$/.exec(message);
    if (!match) {
      reported.push(message);
      details.push({ key: '', message });
      continue;
    }
    const key = match[1];
    const body = match[2];
    if (source) {
      reported.push(`${key} (from ${source}): ${body}`);
      details.push({ key, message: body, source });
    } else {
      reported.push(message);
      details.push({ key, message: body });
    }
  }
  return { reported, details };
}

class EnvSaafError extends Error {
  constructor(errors, message, details) {
    super(typeof message === 'string' ? message : 'Invalid environment variables:\n' + errors.map(e => `  - ${e}`).join('\n'));
    this.name = 'EnvSaafError';
    this.errors = errors;
    this.details = details !== undefined ? details : errorDetails(errors);
  }
}

// Format examples per built-in type, kept in one place so every type's error
// message shows an example and schema validation cannot drift apart from
// coercion when a new type is added (issue #58).
// Issue #507: URL schemes whose host must be a DNS name or an IP address.
const WEB_URL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

const TYPE_EXAMPLES = {
  string: 'hello',
  email: 'user@example.com',
  number: '3.14',
  int: '42',
  bigint: '9007199254740993',
  json: '{"key":"value"}',
  boolean: 'true/false, yes/no, on/off, 1/0, y/n',
  url: 'https://example.com',
  uuid: '550e8400-e29b-41d4-a716-446655440000',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  hex: 'deadbeef',
  ipv4: '192.168.0.1',
  ipv6: '::1',
  semver: '1.2.3',
  semverRange: '^1.0.0',
  base64: 'aGVsbG8=',
  port: '3000',
  date: '2026-01-31',
  file: './config.json',
  duration: '500ms, 30s, 15m, 2h, 1d, 1w, 1h30m',
  host: 'db.internal, localhost, 10.0.0.5',
  cron: '0 0 * * *',
  timezone: 'UTC',
  array: 'a,b,c',
};

const KNOWN_TYPES = new Set(Object.keys(TYPE_EXAMPLES));
const TYPE_NAMES = [...KNOWN_TYPES, 'integer'];
const ITEM_TYPE_NAMES = TYPE_NAMES.filter(type => type !== 'array');

function canonicalType(type) {
  return type === 'integer' ? 'int' : type;
}

function normalizeTypeAliases(rule) {
  if (!isObject(rule)) return rule;
  const type = rule.type;
  const of = rule.of;
  if (type !== 'integer' && of !== 'integer') return rule;
  // Keep inherited options and leave the caller's rule (possibly frozen) alone.
  const descriptors = Object.getOwnPropertyDescriptors(rule);
  if (type === 'integer') descriptors.type = { value: canonicalType(type), enumerable: descriptors.type?.enumerable ?? false };
  if (of === 'integer') descriptors.of = { value: canonicalType(of), enumerable: descriptors.of?.enumerable ?? false };
  return Object.create(Object.getPrototypeOf(rule), descriptors);
}

function typeHint(type, candidates) {
  const suggestion = typeof type === 'string' && nearMissKey(type, candidates);
  return suggestion ? ` (did you mean "${canonicalType(suggestion)}"?)` : '';
}

// Types whose coerced value is always a string. String-only options
// (`pattern`, `minLength`, `maxLength`) are rejected up front on any other
// type so they cannot sit silently ignored as dead config (issue #211).
const STRING_TYPES = new Set([
  'string', 'email', 'url', 'file', 'uuid', 'jwt', 'hex', 'ipv4', 'ipv6', 'semver', 'semverRange', 'base64', 'host', 'cron', 'timezone',
]);
const KNOWN_RULE_OPTIONS = new Set([
  'type',
  'required',
  'description',
  'deprecated',
  'requiredIf',
  'conflictsWith',
  'default',
  'choices',
  'min',
  'max',
  'minLength',
  'maxLength',
  'length',
  'protocols',
  'pattern',
  'validate',
  'transform',
  'trim',
  'sensitive',
  'of',
  'separator',
  'minItems',
  'maxItems',
  'unique',
  'skipEmpty',
  'aliases',
]);

// Issue #250: option names `validateEnv` accepts — a typo'd option must fail
// fast instead of running silently as if it was never passed (same class of
// bug as #218, one layer up: there the rule options, here the options object).
const KNOWN_VALIDATE_OPTIONS = new Set(['throwOnError', 'strict', 'onWarn', 'formatError', 'rules']);
// `loadEnv` forwards its validateEnv options, plus its own file options.
const KNOWN_LOAD_ENV_OPTIONS = new Set([
  ...KNOWN_VALIDATE_OPTIONS, 'path', 'paths', 'env', 'override', 'assign',
]);

function usesDurationBounds(rule) {
  return rule.type === 'duration' || (rule.type === 'array' && rule.of === 'duration');
}

// Only string duration bounds need coercion; numeric bounds retain their contract.
function numericBound(key, rule, value) {
  return usesDurationBounds(rule) && typeof value === 'string'
    ? coerce(key, value, 'duration') : value;
}

// Issue #417: normalize a `bigint` min/max bound to a bigint. Bounds may be
// a bigint, an integer, or an integer string ('9007199254740993', '1_000').
// Anything else (a fraction, a non-integer string, another type) is not a
// usable bound and returns null so callers can reject or skip it.
function bigintBound(key, rule, value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    try { return coerce(key, value, 'bigint'); } catch { return null; }
  }
  return null;
}

// Compare and export duration choices in milliseconds without changing the schema.
function normalizedChoices(key, rule) {
  const type = rule.type === 'array' ? rule.of : rule.type;
  return type === 'duration'
    ? rule.choices.map(choice => typeof choice === 'string' ? coerce(key, choice, type) : choice)
    : rule.choices;
}

function isJsonChoice(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function formatJsonChoice(value) {
  // Preserve non-finite numbers instead of serializing them as null.
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateEnvObject(env) {
  if (!isObject(env)) throw new EnvSaafError(['env must be an object']);
}

// Issue #228: a group rule nests a sub-schema under one prefix, so
// { DB: { prefix: 'DB_', schema: { HOST: {...} } } } reads the env var
// DB_HOST and returns { DB: { HOST: ... } }. A rule carrying a `schema`
// property is always treated as a group attempt — malformed ones are
// rejected up front in validateSchema rather than silently ignored.
function groupShape(rule) {
  if (!isObject(rule)) return false;
  if (rule.schema === undefined) return false;
  return rule.type === undefined
    && isObject(rule.schema);
}

// Issue #568: a `default` is only usable in a shape its type can produce.
// A default that is not (`{}`, `[]`, `null`, a function) is a schema typo, and
// left alone it is stringified at runtime (`default: {}` becomes
// "[object Object]"). `json` takes any parsed JSON value, `array` takes an
// array or the delimited string a value would be written as, and `date` takes a
// Date or a date string.
const DEFAULT_SCALAR_TYPES = ['string', 'number', 'boolean', 'bigint'];

function defaultShapeError(key, type, value) {
  const canonical = canonicalType(type);
  if (typeof value === 'function' || typeof value === 'symbol') {
    return canonical === 'json'
      ? `${key}: "default" must be a JSON value, not a ${typeof value}`
      : `${key}: "default" must be a string, number, boolean or bigint`;
  }
  if (canonical === 'json') return null;
  if (canonical === 'array') {
    return Array.isArray(value) || DEFAULT_SCALAR_TYPES.includes(typeof value)
      ? null
      : `${key}: "default" must be a string or an array`;
  }
  if (canonical === 'date') {
    return value instanceof Date || DEFAULT_SCALAR_TYPES.includes(typeof value)
      ? null
      : `${key}: "default" must be a string or a Date`;
  }
  return DEFAULT_SCALAR_TYPES.includes(typeof value)
    ? null
    : `${key}: "default" must be a string, number, boolean or bigint`;
}

function invalidSchema(errors) {
  const unique = [...new Set(errors)];
  return new EnvSaafError(unique, 'Invalid schema:\n' + unique.map(e => `  - ${e}`).join('\n'));
}

// Keep env prefixes separate from result paths: APP_DB_HOST becomes APP.DB.HOST.
// Only active ancestors are circular; a shared sub-schema can appear in several groups.
function walkSchema(schema, onRule, onGroup = () => {}, prefix = '', path = [], ancestors = new Set()) {
  if (ancestors.has(schema)) throw invalidSchema([`${path.join('.')}: group "schema" contains a circular reference`]);
  ancestors.add(schema);
  for (const [key, rule] of Object.entries(schema)) {
    if (groupShape(rule)) {
      if (typeof rule.prefix !== 'string' || rule.prefix.trim() === '') continue; // shape validation reports it
      const groupPath = [...path, key];
      const groupPrefix = prefix + rule.prefix;
      onGroup(groupPath, groupPrefix);
      walkSchema(rule.schema, onRule, onGroup, groupPrefix, groupPath, ancestors);
    } else {
      onRule(prefix + key, rule, [...path, key], prefix);
    }
  }
  ancestors.delete(schema);
}

// Flatten a (valid) schema into plain rules keyed by full env name, plus a
// map back to each grouped result path for re-nesting.
function flattenSchema(schema, prefix = '') {
  const entries = [];
  const groupOf = new Map();
  walkSchema(schema, (key, rule, path) => {
    entries.push([key, normalizeTypeAliases(rule)]);
    if (path.length > 1) groupOf.set(key, path);
  }, undefined, prefix);
  return { flat: Object.fromEntries(entries), groupOf };
}

// Re-nest flat results: DB_HOST -> out.DB.HOST. Groups whose keys all
// validated absent simply do not appear, same as flat optional keys.
function nestGroups(out, groupOf) {
  const nested = {};
  const groups = [];
  const put = (object, key, value) => Object.defineProperty(object, key, {
    value, enumerable: true, writable: true, configurable: true,
  });
  for (const [k, v] of Object.entries(out)) {
    const path = groupOf.get(k) || [k];
    let current = nested;
    for (const key of path.slice(0, -1)) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) {
        put(current, key, {});
        groups.push(current[key]);
      }
      current = current[key];
    }
    put(current, path[path.length - 1], v);
  }
  // Freeze only the containers we created, leaving rule values untouched.
  for (const group of groups) Object.freeze(group);
  return nested;
}

function compilePattern(pattern, key, errors, patterns) {
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern !== 'string') {
    errors.push(`${key}: "pattern" must be a RegExp or string`);
    return;
  }
  const cached = patterns.get(pattern);
  if (cached !== undefined) return cached;
  try {
    const compiled = new RegExp(pattern);
    patterns.set(pattern, compiled);
    return compiled;
  } catch {
    errors.push(`${key}: "pattern" is not a valid regular expression string`);
  }
}

// Issue #345: `conflictsWith` accepts one non-empty key name or a non-empty
// list of non-empty key names. Indexed iteration rejects sparse array holes.
function normalizeConflictsWith(conflictsWith) {
  if (conflictsWith === undefined) return [];
  if (typeof conflictsWith === 'string') {
    return conflictsWith.trim() === '' ? null : [conflictsWith];
  }
  if (!Array.isArray(conflictsWith) || conflictsWith.length === 0) return null;
  const list = [];
  for (let i = 0; i < conflictsWith.length; i++) {
    const entry = conflictsWith[i];
    if (typeof entry !== 'string' || entry.trim() === '') return null;
    list.push(entry);
  }
  return list;
}

// Issue #346: `options.rules` accepts a single cross-field hook or an array of
// hooks. Indexed iteration rejects sparse holes as non-functions.
function normalizeRules(rules) {
  if (rules === undefined) return [];
  if (typeof rules === 'function') return [rules];
  if (Array.isArray(rules)) {
    const list = [];
    for (let i = 0; i < rules.length; i++) {
      if (typeof rules[i] !== 'function') {
        throw new TypeError('env-saaf: "rules" option must be a function or an array of functions');
      }
      list.push(rules[i]);
    }
    return list;
  }
  throw new TypeError('env-saaf: "rules" option must be a function or an array of functions');
}

// Validate the shape of the schema itself, independent of any env values.
// These checks used to live only inside the per-key coercion loop, so an
// invalid rule on an absent optional key was never reached and slipped through
// silently (issue #134). Errors name the key and the offending option.
function validateSchema(schema) {
  validateSchemaRules(schema, msg => console.warn(msg));
}

function validateSchemaRules(schema, warn, patterns = new Map(), prefix = '', ancestors = new Set(), isRoot = true) {
  if (!isObject(schema)) throw invalidSchema(['schema must be an object']);
  if (ancestors.has(schema)) throw invalidSchema([`${prefix}: group "schema" contains a circular reference`]);
  ancestors = new Set(ancestors).add(schema);
  const errors = [];
  const keys = new Set(Object.keys(schema).map(key => prefix + key));
  const aliasOwners = new Map();
  for (const [name, originalRule] of Object.entries(schema)) {
    const key = prefix + name;
    if (!isObject(originalRule)) {
      errors.push(`${key}: rule must be an object`);
      continue;
    }
    const rule = normalizeTypeAliases(originalRule);
    // Issue #228: group rule — validate its shape, then its inner rules under
    // their full (prefixed) names so errors read `DB_HOST: ...`, not `HOST`.
    if (rule.schema !== undefined) {
      if (rule.type !== undefined) {
        errors.push(`${key}: a group rule cannot also set "type" — put types on the inner rules`);
      }
      for (const opt of Object.keys(rule)) {
        if (opt !== 'schema' && opt !== 'prefix') {
          errors.push(`${key}: group rules only support "prefix" and "schema" (unexpected "${opt}")`);
        }
      }
      if (typeof rule.prefix !== 'string' || rule.prefix.trim() === '') {
        errors.push(`${key}: group rule needs a non-empty string "prefix" (e.g. "DB_")`);
      }
      const inner = rule.schema;
      if (!isObject(inner)) {
        errors.push(`${key}: group "schema" must be an object mapping inner names to rules`);
      } else {
        const innerKeys = Object.keys(inner);
        if (innerKeys.length === 0) errors.push(`${key}: group "schema" must not be empty`);
        if (typeof rule.prefix === 'string' && rule.prefix.trim() !== '') {
          try {
            validateSchemaRules(inner, () => {}, patterns, prefix + rule.prefix, ancestors, false);
          } catch (e) {
            if (e instanceof EnvSaafError) errors.push(...e.errors);
            else throw e;
          }
        }
      }
      continue;
    }
    for (const opt of Object.keys(rule)) {
      if (!KNOWN_RULE_OPTIONS.has(opt)) {
        errors.push(`${key}: unknown option "${opt}"`);
      }
    }
    if (rule.description !== undefined && typeof rule.description !== 'string') {
      errors.push(`${key}: "description" must be a string`);
    }
    if (rule.deprecated !== undefined && typeof rule.deprecated !== 'boolean' && typeof rule.deprecated !== 'string') {
      errors.push(`${key}: "deprecated" must be a boolean or a string`);
    }
    if (rule.type !== undefined && !KNOWN_TYPES.has(rule.type)) {
      errors.push(`${key}: unknown type "${rule.type}"${typeHint(rule.type, TYPE_NAMES)}`);
    }
    const effectiveType = rule.type === undefined ? 'string' : rule.type;
    if (KNOWN_TYPES.has(effectiveType) && !STRING_TYPES.has(effectiveType)) {
      for (const opt of ['pattern', 'minLength', 'maxLength']) {
        if (rule[opt] !== undefined) {
          errors.push(`${key}: "${opt}" only applies to string types (cannot be used with type '${effectiveType}')`);
        }
      }
    }
    // Issue #282: the mirror image of the check above — `of` / `separator` /
    // `unique` are only read for `array` rules, and `protocols` only for
    // `url` rules (and for `array` rules, where it flows to `of: 'url'`
    // items). Anywhere else they are dead config that looks like it does
    // something, so reject them up front. `min` / `max` are deliberately NOT
    // rejected off the numeric types: they apply to any numeric *value* (see
    // the runtime check in validateEnvCore), whatever the declared type.
    if (KNOWN_TYPES.has(effectiveType)) {
      if (effectiveType !== 'array') {
        for (const opt of ['of', 'separator', 'unique', 'skipEmpty']) {
          if (rule[opt] !== undefined) {
            errors.push(`${key}: "${opt}" only applies to type 'array' (cannot be used with type '${effectiveType}')`);
          }
        }
      }
      if (effectiveType !== 'url' && effectiveType !== 'array' && rule.protocols !== undefined) {
        errors.push(`${key}: "protocols" only applies to type 'url' (cannot be used with type '${effectiveType}')`);
      }
      // Issue #453: `length` is only read for `hex` rules (the exact
      // character count for fixed-size tokens and hashes); anywhere else
      // it is dead config in the same way `protocols` is off `url`.
      if (effectiveType !== 'hex' && rule.length !== undefined) {
        errors.push(`${key}: "length" only applies to type 'hex' (cannot be used with type '${effectiveType}')`);
      }
    }
    const pattern = rule.pattern;
    if (pattern !== undefined) compilePattern(pattern, key, errors, patterns);
    if (rule.validate !== undefined && typeof rule.validate !== 'function') {
      errors.push(`${key}: "validate" must be a function`);
    }
    if (rule.transform !== undefined && typeof rule.transform !== 'function') {
      errors.push(`${key}: "transform" must be a function`);
    }
    // Issue #292: for `date` rules, `min` / `max` are ISO date (or
    // datetime) strings — or Date objects — compared chronologically
    // against the parsed value. A number is rejected with a clear message
    // rather than accepted with unclear meaning, and a bound that is not
    // a valid date is a schema error.
    if (effectiveType === 'date') {
      for (const opt of ['min', 'max']) {
        if (rule[opt] === undefined) continue;
        if (typeof rule[opt] === 'number') {
          errors.push(`${key}: "${opt}" must be an ISO date string for type 'date' (e.g. '2026-01-01'), not a number`);
        } else {
          let parsed = null;
          try { parsed = coerce(key, rule[opt], 'date'); } catch (_) { /* not a date */ }
          if (!(parsed instanceof Date) || Number.isNaN(parsed.getTime())) {
            errors.push(`${key}: "${opt}" must be a valid ISO 8601 date for type 'date' (e.g. '2026-01-01')`);
          }
        }
      }
      // Issue #220, for dates: `min` above `max` describes a range that
      // can never match, so it is a schema bug.
      if (rule.min !== undefined && rule.max !== undefined) {
        let lo = null, hi = null;
        try { lo = coerce(key, rule.min, 'date'); } catch (_) {}
        try { hi = coerce(key, rule.max, 'date'); } catch (_) {}
        if (lo instanceof Date && hi instanceof Date && lo.getTime() > hi.getTime()) {
          errors.push(`${key}: "min" must not exceed "max"`);
        }
      }
    } else if (usesDurationBounds(rule)) {
      const parsed = {};
      for (const opt of ['min', 'max']) {
        if (rule[opt] === undefined) continue;
        try {
          if (typeof rule[opt] !== 'number' && typeof rule[opt] !== 'string') throw new Error();
          const bound = numericBound(key, rule, rule[opt]);
          if (!Number.isFinite(bound)) throw new Error();
          parsed[opt] = bound;
        } catch (_) {
          errors.push(`${key}: "${opt}" must be a number or valid duration string for type 'duration'`);
        }
      }
      if (parsed.min !== undefined && parsed.max !== undefined && parsed.min > parsed.max) {
        errors.push(`${key}: "min" must not exceed "max"`);
      }
    } else if (effectiveType === 'bigint') {
      // Issue #417: for `bigint` rules, `min` / `max` may be a bigint, an
      // integer, or an integer string (e.g. min: 9007199254740993n or
      // '9007199254740993') — a plain number would lose precision above
      // the safe-integer range, so all three spellings are accepted. A
      // fraction or a non-integer string is a schema bug, as is a `min`
      // above `max` (issue #220).
      const parsed = {};
      for (const opt of ['min', 'max']) {
        if (rule[opt] === undefined) continue;
        const bound = bigintBound(key, rule, rule[opt]);
        if (bound === null) {
          errors.push(`${key}: "${opt}" must be a bigint, an integer, or an integer string for type 'bigint' (e.g. '9007199254740993')`);
        } else {
          parsed[opt] = bound;
        }
      }
      if (parsed.min !== undefined && parsed.max !== undefined && parsed.min > parsed.max) {
        errors.push(`${key}: "min" must not exceed "max"`);
      }
    } else {
      for (const opt of ['min', 'max']) {
        if (rule[opt] !== undefined && (typeof rule[opt] !== 'number' || !Number.isFinite(rule[opt]))) {
          errors.push(`${key}: "${opt}" must be a number`);
        }
      }
      // Issue #220: `min` above `max` describes a range that can never match,
      // so it is a schema bug — reject it up front instead of failing oddly
      // (or never) when the variable is checked.
      if (rule.min !== undefined && rule.max !== undefined
        && typeof rule.min === 'number' && typeof rule.max === 'number'
        && Number.isFinite(rule.min) && Number.isFinite(rule.max)
        && rule.min > rule.max) {
        errors.push(`${key}: "min" must not exceed "max"`);
      }
    }
    for (const opt of ['minLength', 'maxLength']) {
      if (rule[opt] !== undefined && (!Number.isInteger(rule[opt]) || rule[opt] < 0)) {
        errors.push(`${key}: "minLength" and "maxLength" must be non-negative integers`);
      }
    }
    // Issue #220: same as `min`/`max` — a length range that can never match.
    if (rule.minLength !== undefined && rule.maxLength !== undefined
      && Number.isInteger(rule.minLength) && Number.isInteger(rule.maxLength)
      && rule.minLength > rule.maxLength) {
      errors.push(`${key}: "minLength" must not exceed "maxLength"`);
    }
    if (rule.length !== undefined && (!Number.isInteger(rule.length) || rule.length < 0)) {
      errors.push(`${key}: "length" must be a non-negative integer`);
    }
    if (rule.default !== undefined && KNOWN_TYPES.has(effectiveType)) {
      const shapeError = defaultShapeError(key, effectiveType, rule.default);
      if (shapeError) errors.push(shapeError);
    }
    // Issue #220: an empty `choices` list can never match any value — it is
    // a schema bug, not a value that fails validation. Issue #450: a
    // non-array `choices` is the same class of bug — a string would degrade
    // to substring matching and a number would crash with a raw TypeError
    // at runtime, so reject it here with the same message.
    if (rule.choices !== undefined && (!Array.isArray(rule.choices) || rule.choices.length === 0)) {
      errors.push(`${key}: "choices" must be a non-empty array`);
    }
    // Issue #305: a choice is compared against the *coerced* value
    // (`rule.choices.includes(val)`), so a choice written in the wrong shape
    // can never match any real input: the string '1' for an `int`, 'true' for
    // a `boolean`. Coerce each choice the way a value is coerced and reject
    // the ones that fail or come back different from what was written.
    // Duration strings are allowed: normalize them to milliseconds when comparing.
    // Issue #320: on an `array` rule choices apply to each coerced item, so
    // validate them against `of` (the item type) instead of 'array'.
    // String-typed rules are fine. A `date` value is always a freshly parsed
    // Date object, so no choice (Date or string) can ever be equal to it.
    // Non-finite numbers (Infinity, NaN) are left alone: toJsonSchema() drops
    // them from the generated `enum` on purpose, so they stay valid here.
    if (Array.isArray(rule.choices) && rule.choices.length > 0) {
      const choiceType = effectiveType === 'array' ? (rule.of || 'string') : effectiveType;
      let choicesValid = true;
      if (choiceType === 'date') {
        choicesValid = false;
        errors.push(`${key}: "choices" cannot be used with type 'date' (a parsed date is a new Date object, so no choice can ever match)`);
      } else if (choiceType === 'json' && rule.choices.some(choice => !isJsonChoice(choice))) {
        choicesValid = false;
        errors.push(`${key}: "choices" for type 'json' must contain only strings, numbers, booleans or null`);
      } else if (['number', 'int', 'port', 'bigint', 'boolean', 'duration'].includes(choiceType)) {
        for (const choice of rule.choices) {
          if (typeof choice === 'number' && !Number.isFinite(choice)) continue;
          let matches = false;
          try {
            const value = coerce(key, choice, choiceType);
            matches = value === choice || (choiceType === 'duration' && typeof choice === 'string');
          }
          catch { /* not a value this type can produce */ }
          if (!matches) {
            choicesValid = false;
            const shownChoice = typeof choice === 'string' ? JSON.stringify(choice) : String(choice);
            errors.push(`${key}: "choices" entry ${shownChoice} can never match type '${choiceType}' (a choice must be a value this type can produce)`);
          }
        }
      }
      // Issue #519: reject a schema default that violates its own `choices` up front,
      // using the same coercion and comparison validateEnv applies at runtime.
      const itemTypeOk = effectiveType !== 'array' || rule.of === undefined
        || (typeof rule.of === 'string' && KNOWN_TYPES.has(rule.of) && rule.of !== 'array');
      const separatorOk = rule.separator === undefined
        || (typeof rule.separator === 'string' && rule.separator.length > 0);
      if (choicesValid && rule.default !== undefined && KNOWN_TYPES.has(effectiveType) && itemTypeOk && separatorOk) {
        const sensitive = rule.sensitive === true;
        const shown = sensitive ? maskValue(rule.default) : rule.default;
        if (defaultShapeError(key, effectiveType, rule.default) === null) {
          try {
            const val = coerce(key, rule.default, effectiveType, rule.trim !== false, rule.protocols, sensitive, rule.of, rule.separator, rule.skipEmpty === true);
            const choices = normalizedChoices(key, rule);
            const isArray = Array.isArray(val);
            const badIndex = isArray ? val.findIndex(item => !choices.includes(item)) : -1;
            if (isArray ? badIndex !== -1 : !choices.includes(val)) {
              const jsonChoices = effectiveType === 'json' || (effectiveType === 'array' && rule.of === 'json');
              const expected = (jsonChoices ? rule.choices.map(formatJsonChoice) : rule.choices).join(', ');
              const actual = isArray ? val[badIndex] : val;
              let received;
              if (jsonChoices && !sensitive && isJsonChoice(actual)) {
                received = formatJsonChoice(actual);
              } else if (isArray) {
                const item = safeString(actual);
                received = `"${sensitive ? maskValue(item) : item}"`;
              } else {
                received = `"${shown}"`;
              }
              const itemLocation = isArray ? ` (item ${badIndex})` : '';
              errors.push(`${key}: "default" must be one of [${expected}], got ${received}${itemLocation}`);
            }
          } catch (err) {
            errors.push(err.message);
          }
        }
      }
    }
    // Issue #50: `protocols` is a non-empty array of schemes (e.g. ['https']);
    // a bare string, an empty array or a non-scheme entry is a schema bug.
    if (rule.protocols !== undefined) {
      const bad = !Array.isArray(rule.protocols) || rule.protocols.length === 0
        || rule.protocols.some(p => typeof p !== 'string' || !/^[a-zA-Z][a-zA-Z0-9+.-]*:?$/.test(p));
      if (bad) {
        errors.push(`${key}: "protocols" must be a non-empty array of schemes, e.g. ['https']`);
      }
    }
    if (rule.sensitive !== undefined && typeof rule.sensitive !== 'boolean') {
      errors.push(`${key}: "sensitive" must be a boolean`);
    }
    // Issue #291: `unique` is a boolean flag for `array` rules.
    if (rule.unique !== undefined && typeof rule.unique !== 'boolean') {
      errors.push(`${key}: "unique" must be a boolean`);
    }
    if (rule.skipEmpty !== undefined && typeof rule.skipEmpty !== 'boolean') {
      errors.push(`${key}: "skipEmpty" must be a boolean`);
    }
    if (rule.requiredIf !== undefined) {
      const cond = rule.requiredIf;
      const isObj = cond !== null && typeof cond === 'object' && !Array.isArray(cond);
      if (!isObj || typeof cond.key !== 'string' || cond.key.trim() === '') {
        errors.push(`${key}: "requiredIf" must be an object with a non-empty string "key" and either "equals" or "in"`);
      } else {
        const hasEquals = Object.prototype.hasOwnProperty.call(cond, 'equals') && cond.equals !== undefined;
        const hasIn = Object.prototype.hasOwnProperty.call(cond, 'in') && cond.in !== undefined;
        if (hasEquals === hasIn) {
          errors.push(`${key}: "requiredIf" must specify either "equals" or "in" (not both)`);
        } else if (hasIn && (!Array.isArray(cond.in) || cond.in.length === 0)) {
          errors.push(`${key}: "requiredIf.in" must be a non-empty array`);
        }
        // Issue #204: a `requiredIf` naming its own key can never fire — absent
        // means the condition is false, present means the key is satisfied.
        if (cond.key === key) {
          errors.push(`${key}: "requiredIf" must name a different key, not itself`);
        }
      }
    }
    // Issue #204: `required: true` together with `requiredIf` is contradictory
    // (`required` would silently win and the condition would be dead config).
    if (rule.required && rule.requiredIf !== undefined) {
      errors.push(`${key}: "required" and "requiredIf" cannot be used together (use one or the other)`);
    }
    // Issue #340: a key with a `default` can never be missing, so `required`
    // would never fire. `requiredIf` + `default` is left alone on purpose.
    if (rule.required && rule.default !== undefined) {
      errors.push(`${key}: "required" and "default" cannot be used together (remove one of them)`);
    }
    // Issue #345: validate `conflictsWith` shape and self-references up front;
    // undeclared targets are checked against the complete flattened root schema
    // below so inner group rules can reference top-level or sibling-group keys.
    if (rule.conflictsWith !== undefined) {
      const conflicts = normalizeConflictsWith(rule.conflictsWith);
      if (conflicts === null) {
        errors.push(`${key}: "conflictsWith" must be a non-empty string or a non-empty array of non-empty strings`);
      } else {
        for (const target of new Set(conflicts)) {
          if (target === key) {
            errors.push(`${key}: "conflictsWith" must name a different key, not itself`);
          }
        }
      }
    }
    if (rule.of !== undefined && (typeof rule.of !== 'string' || !KNOWN_TYPES.has(rule.of) || rule.of === 'array')) {
      errors.push(`${key}: "of" must be a valid item type (e.g. 'string', 'number', 'url')${typeHint(rule.of, ITEM_TYPE_NAMES)}`);
    }
    if (rule.separator !== undefined && (typeof rule.separator !== 'string' || rule.separator.length === 0)) {
      errors.push(`${key}: "separator" must be a non-empty string`);
    }
    // Issue #207: `minItems` / `maxItems` bound the item count of an `array`
    // rule. Both must be non-negative integers, `minItems` must not exceed
    // `maxItems`, and the options only apply to `type: 'array'` — on any
    // other type they would be dead config, so they are rejected up front.
    for (const opt of ['minItems', 'maxItems']) {
      if (rule[opt] !== undefined && (!Number.isInteger(rule[opt]) || rule[opt] < 0)) {
        errors.push(`${key}: "${opt}" must be a non-negative integer`);
      }
    }
    if (rule.minItems !== undefined && rule.maxItems !== undefined
      && Number.isInteger(rule.minItems) && Number.isInteger(rule.maxItems)
      && rule.minItems > rule.maxItems) {
      errors.push(`${key}: "minItems" must not exceed "maxItems"`);
    }
    if ((rule.minItems !== undefined || rule.maxItems !== undefined) && rule.type !== 'array') {
      errors.push(`${key}: "minItems" and "maxItems" only apply to type 'array'`);
    }
    if (rule.aliases !== undefined) {
      const bad = !Array.isArray(rule.aliases)
        || rule.aliases.some(a => typeof a !== 'string' || a.trim() === '');
      if (bad) {
        errors.push(`${key}: "aliases" must be an array of non-empty strings`);
      } else {
        for (const alias of rule.aliases) {
          if (keys.has(alias)) {
            errors.push(`${key}: alias "${alias}" conflicts with a declared schema key`);
          } else if (aliasOwners.has(alias) && aliasOwners.get(alias) !== key) {
            errors.push(`${key}: alias "${alias}" is already used by "${aliasOwners.get(alias)}"`);
          } else {
            aliasOwners.set(alias, key);
          }
        }
      }
    }
  }
  // Issue #228: after flattening, no two schema entries may produce the same
  // env name (a group prefix colliding with a declared key, or two groups
  // overlapping) — that would silently read one env var for two rules.
  const flatOwners = new Map();
  for (const key of keys) flatOwners.set(key, `"${key}"`);
  walkSchema(schema, (key, rule, path, fullPrefix) => {
    if (path.length === 1) return; // flat names and group names were reserved above
    const group = prefix + path.slice(0, -1).join('.');
    if (flatOwners.has(key)) {
      errors.push(`${group}: prefix "${fullPrefix}" makes "${key}" collide with ${flatOwners.get(key)}`);
    } else {
      flatOwners.set(key, `the "${group}" group`);
    }
  }, undefined, prefix);
  // Issue #228: aliases inside a group are FULL env names, and each group used
  // to be validated with its own fresh alias map — so an alias in one group
  // could name another group's key (or a flat key) and one env var would then
  // silently feed two rules. Run the alias collision check over the FLATTENED
  // schema as well; the per-group recursion above already reports the
  // within-group cases, and the dedupe below keeps every message single.
  const { flat } = flattenSchema(schema, prefix);
  const flatKeys = new Set(Object.keys(flat));
  const flatAliasOwners = new Map();
  for (const [fkey, frule] of Object.entries(flat)) {
    if (frule === null || typeof frule !== 'object' || Array.isArray(frule)
      || !Array.isArray(frule.aliases)
      || frule.aliases.some(a => typeof a !== 'string' || a.trim() === '')) continue; // already reported above
    for (const alias of frule.aliases) {
      if (flatKeys.has(alias)) {
        errors.push(`${fkey}: alias "${alias}" conflicts with a declared schema key`);
      } else if (flatAliasOwners.has(alias) && flatAliasOwners.get(alias) !== fkey) {
        errors.push(`${fkey}: alias "${alias}" is already used by "${flatAliasOwners.get(alias)}"`);
      } else {
        flatAliasOwners.set(alias, fkey);
      }
    }
  }
  // Issue #345: reject `conflictsWith` targets that are not declared anywhere
  // in the root flattened schema (unlike `requiredIf`, external undeclared
  // variables are not allowed here).
  if (isRoot) {
    for (const [fkey, frule] of Object.entries(flat)) {
      if (!frule || frule.conflictsWith === undefined) continue;
      const conflicts = normalizeConflictsWith(frule.conflictsWith);
      if (conflicts === null) continue;
      for (const target of new Set(conflicts)) {
        if (target !== fkey && !flatKeys.has(target)) {
          errors.push(`${fkey}: "conflictsWith" references undeclared key "${target}"`);
        }
      }
    }
  }
  if (errors.length) {
    // Issue #283: a schema problem is a bug in the schema, not a bad env value.
    // Label it "Invalid schema:" so users debug the right thing; the errors
    // array is unchanged, only the header differs from genuine value errors.
    throw invalidSchema(errors);
  }
  // Check only the complete flattened schema: a group may reference a key
  // in another group or at the top level. External flags remain supported.
  for (const [key, rule] of Object.entries(flat)) {
    if (rule && rule.requiredIf && !flatKeys.has(rule.requiredIf.key)) {
      warn(`env-saaf: ${key}: requiredIf references undeclared key "${rule.requiredIf.key}"; check for a typo or declare the key (external env flags still work)`);
    }
  }
  return patterns;
}

// Numeric configuration strings are decimal; Number() alone also accepts
// JavaScript radix prefixes. Numeric values (including defaults) stay unchanged.
function decimalNumber(value) {
  return typeof value === 'string' && /^\s*0[xob]/i.test(value) ? NaN : Number(value);
}

// Underscore separators in numeric literals ('1_000', '1_000.5', like a
// JavaScript numeric literal): a single '_' between digits only — never
// leading, trailing or doubled (issue #412). Anything else is returned
// unchanged, so the existing errors keep their messages.
function stripNumericUnderscores(value) {
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (!/^[+-]?(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*))?(?:[eE][+-]?(?:\d(?:_?\d)*))?$/.test(s)) return value;
  return s.replace(/_/g, '');
}

function assertSafeInteger(key, value, shown) {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${key}: integer magnitude exceeds Number.MAX_SAFE_INTEGER (${Number.MAX_SAFE_INTEGER}); use type: 'bigint', got "${shown}"`);
  }
}

// Semantic version: MAJOR.MINOR.PATCH, no leading zeroes in numeric parts;
// optional pre-release/build suffixes and one optional lowercase 'v' prefix.
// Shared by coerce() and toJsonSchema() so runtime and schema checks match.
// Issue #351: the JSON Schema pattern for base64 mirrors the runtime check
// (standard or URL-safe alphabet, no mixing, unpadded lengths 4n+2/4n+3, and
// padding only on a multiple of four).
const B64_STD = '[A-Za-z0-9+/]';
const B64_URL = '[A-Za-z0-9_-]';
const BASE64_RE = new RegExp(
  `^(?:(?:${B64_STD}{4})+(?:${B64_STD}{2}==|${B64_STD}{3}=)?`
  + `|${B64_STD}{2,3}(?:${B64_STD}{4})*`
  + `|(?:${B64_STD}{4})*(?:${B64_STD}{2}==|${B64_STD}{3}=)`
  + `|(?:${B64_URL}{4})+(?:${B64_URL}{2}==|${B64_URL}{3}=)?`
  + `|${B64_URL}{2,3}(?:${B64_URL}{4})*`
  + `|(?:${B64_URL}{4})*(?:${B64_URL}{2}==|${B64_URL}{3}=))$`);

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// npm-style version ranges (issue #534), the node-semver grammar without the
// semver package: `||` unions of comparator sets; a set is one hyphen range
// (`1.2.3 - 2.3.4`) or space-separated comparators, each an optional
// operator (<, <=, >, >=, =, ~, ~>, ^) and a partial version whose parts may
// be x, X or * (`1`, `1.2`, `1.x`, `*`). Prerelease and build suffixes follow
// the semver type, so does the one optional lowercase 'v'. Spaces after an
// operator are allowed (`>= 1.0.0`). An empty side of `||` is rejected:
// node-semver reads it as `*`, which would accept every version.
const SEMVER_RANGE_PART = '(?:0|[1-9]\\d*|[xX*])';
const SEMVER_RANGE_ID = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)';
const SEMVER_RANGE_PARTIAL = `v?${SEMVER_RANGE_PART}(?:\\.${SEMVER_RANGE_PART}(?:\\.${SEMVER_RANGE_PART}`
  + `(?:-${SEMVER_RANGE_ID}(?:\\.${SEMVER_RANGE_ID})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?)?)?`;
const SEMVER_RANGE_COMPARATOR_RE = new RegExp(`^(?:<=|>=|~>|[<>=~^])?${SEMVER_RANGE_PARTIAL}$`);
const SEMVER_RANGE_HYPHEN_RE = new RegExp(`^${SEMVER_RANGE_PARTIAL}\\s+-\\s+${SEMVER_RANGE_PARTIAL}$`);

function isSemverRange(value) {
  return value.split(/\s*\|\|\s*/).every((set) => {
    if (set === '') return false;
    if (SEMVER_RANGE_HYPHEN_RE.test(set)) return true;
    // `>= 1.0.0` and `~> 1.2.3` are one comparator; the operator keeps its
    // version. Leading or trailing blanks leave an empty token and fail.
    return set.replace(/(<=|>=|~>|[<>=~^])\s+/g, '$1').split(/\s+/).every((c) => SEMVER_RANGE_COMPARATOR_RE.test(c));
  });
}

// Cron expressions (issue #472): five space-separated fields (minute hour
// day-of-month month day-of-week) or one of the @yearly/@monthly/@weekly/
// @daily/@hourly macros. Each field accepts `*`, single values, ranges,
// lists and steps; month and day-of-week also accept JAN–DEC / SUN–SAT
// names (either case). Returns null when the expression is valid, otherwise
// a short description of the first problem found, naming the field.
const CRON_MACROS = new Set(['@yearly', '@monthly', '@weekly', '@daily', '@hourly']);
const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 } },
  { name: 'day-of-week', min: 0, max: 7, names: { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 } },
];

function cronProblem(value) {
  const s = String(value).trim();
  if (CRON_MACROS.has(s)) return null;
  const fields = s.split(/\s+/);
  if (fields.length !== 5) return `expected 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`;
  for (let i = 0; i < fields.length; i++) {
    const field = CRON_FIELDS[i];
    const label = `field ${i + 1} (${field.name})`;
    // A field is a comma-separated list; each item is `*`, a value, a range
    // (`a-b`), a step (`*/n`, `a/n`, `a-b/n`), or a combination of those.
    for (const item of fields[i].split(',')) {
      if (item === '') return `${label} is empty`;
      const parts = item.split('/');
      if (parts.length > 2) return `${label} has more than one '/'`;
      if (parts.length === 2) {
        if (!/^\d+$/.test(parts[1]) || Number(parts[1]) === 0) return `${label} has an invalid step "${parts[1]}"`;
      }
      const bounds = parts[0] === '*' ? [] : parts[0].split('-');
      if (bounds.length > 2) return `${label} has an invalid range "${parts[0]}"`;
      const numbers = [];
      for (const part of bounds) {
        if (part === '') return `${label} is empty`;
        if (part === '*') return `${label} has an invalid value "*" (use a plain "*" for the whole field)`;
        const named = field.names ? field.names[part.toUpperCase()] : undefined;
        if (named !== undefined) { numbers.push(named); continue; }
        if (!/^\d+$/.test(part)) return `${label} has an invalid value "${part}"`;
        const n = Number(part);
        if (n < field.min || n > field.max) return `${label} is out of range (${field.min}–${field.max})`;
        numbers.push(n);
      }
      if (numbers.length === 2 && numbers[0] > numbers[1]) return `${label} range "${parts[0]}" is reversed`;
    }
  }
  return null;
}

// Time zones (issue #473): Node 16 has no Intl.supportedValuesOf, so probe
// the name through DateTimeFormat instead — it throws a RangeError for
// unknown zones on every supported version. 'UTC' is always valid and skips
// the probe. Canonical IANA names (Region/City) and the POSIX-style aliases
// ICU knows ('EST5EDT', 'CET', 'GMT0') all pass the probe.
function isTimezone(value) {
  if (value === 'UTC') return true;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// Issue #468: CSV-style splitting for `array` values — a double-quoted item
// may contain the separator, and "" inside a quoted item is an escaped quote.
// Whitespace around a quoted item is tolerated; unquoted items come back
// exactly as `String.split` would return them, so existing behaviour (trim,
// skipEmpty, per-item coercion) is unchanged. Returns items as
// { value, quoted } so the caller can keep a quoted item's exact content
// (no trimming) while unquoted items keep today's rules. Backslash escapes
// inside a quoted item follow the double-quoted .env rules (\n, \r, \", \\;
// any other \x stays literal), so a printed value round-trips. Throws an
// Error naming the key and the 0-based item index on a malformed quote, in
// the style of the other array errors.
function splitArrayItems(key, raw, separator) {
  const items = [];
  let i = 0;
  const n = raw.length;
  let index = 0;
  while (true) {
    // Tolerate whitespace before a quoted item; an unquoted item starts at
    // the original position so its whitespace survives for trim: false.
    let j = i;
    while (j < n && /\s/.test(raw[j]) && raw.slice(j, j + separator.length) !== separator) j++;
    if (j < n && raw[j] === '"') {
      let value = '';
      let k = j + 1;
      let closed = false;
      while (k < n) {
        const ch = raw[k];
        if (ch === '\\' && k + 1 < n) {
          const next = raw[k + 1];
          if (next === 'n') { value += '\n'; k += 2; continue; }
          if (next === 'r') { value += '\r'; k += 2; continue; }
          if (next === '"') { value += '"'; k += 2; continue; }
          if (next === '\\') { value += '\\'; k += 2; continue; }
          value += ch + next; k += 2; continue;
        }
        if (ch === '"') {
          if (raw[k + 1] === '"') { value += '"'; k += 2; continue; }
          closed = true;
          break;
        }
        value += ch;
        k++;
      }
      if (!closed) {
        throw new Error(`${key}[${index}]: unterminated quoted item — a double-quoted array item must end with a closing " (e.g. '"a,b",c')`);
      }
      items.push({ value, quoted: true });
      // After the closing quote only whitespace may follow before the
      // separator or the end of the value.
      let m = k + 1;
      while (m < n && /\s/.test(raw[m])) m++;
      if (m >= n) break;
      if (raw.slice(m, m + separator.length) !== separator) {
        throw new Error(`${key}[${index}]: unexpected ${JSON.stringify(raw.slice(m, m + 10))} after quoted item — a quoted item must be followed by ${JSON.stringify(separator)} or the end of the value`);
      }
      i = m + separator.length;
      index++;
      if (i >= n) { items.push({ value: '', quoted: false }); break; }
      continue;
    }
    // Unquoted item: runs to the next separator (or the end), exactly as
    // String.split would cut it.
    const end = raw.indexOf(separator, i);
    if (end === -1) {
      items.push({ value: raw.slice(i), quoted: false });
      break;
    }
    items.push({ value: raw.slice(i, end), quoted: false });
    i = end + separator.length;
    index++;
    if (i >= n) { items.push({ value: '', quoted: false }); break; }
  }
  return items;
}

function coerce(key, raw, type, trim = true, protocols, sensitive = false, of = 'string', separator = ',', skipEmpty = false) {
  // trim: false (issue #84) keeps the raw value exactly as provided — for
  // values where the whitespace IS the value (a password with a significant
  // trailing space). The default stays true: stray spaces from pasted
  // secrets are trimmed. Numbers and booleans are unaffected either way —
  // Number() ignores surrounding whitespace, and the boolean spellings are
  // matched on the trimmed value below.
  const v = typeof raw === 'string' ? (trim ? raw.trim() : raw) : raw;
  const shown = sensitive ? maskValue(raw) : raw;
  switch (type) {
    case 'string': return String(v);
    case 'email': {
      // Pragmatic check, not full RFC 5322 (issue #452): one '@', a
      // 1-64 char local part with no leading/trailing/consecutive dots,
      // a domain of 1-63 char labels (alphanumeric + hyphens, never
      // starting or ending with a hyphen), total address at most 254
      // chars, and no whitespace. IP-literal domains (a@[127.0.0.1])
      // still pass, as do plus-addressing, subdomains and uppercase.
      const s = String(v);
      const at = s.indexOf('@');
      const local = s.slice(0, at);
      const domain = s.slice(at + 1);
      const badLocal = local.length < 1 || local.length > 64
        || local.startsWith('.') || local.endsWith('.') || local.includes('..');
      const badDomain = (() => {
        if (domain.startsWith('[') && domain.endsWith(']')) {
          const inner = domain.slice(1, -1);
          const quad = inner.split('.');
          if (quad.length === 4 && quad.every((n) => /^\d{1,3}$/.test(n) && Number(n) <= 255)) return false;
          return !/^IPv6:[0-9A-Fa-f:]+$/.test(inner);
        }
        if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return true;
        return domain.split('.').some((label) => label.length < 1 || label.length > 63
          || !/^[A-Za-z0-9-]+$/.test(label) || label.startsWith('-') || label.endsWith('-'));
      })();
      if (s.length > 254 || at <= 0 || at !== s.lastIndexOf('@') || at === s.length - 1
        || /\s/.test(s) || badLocal || badDomain) {
        throw new Error(`${key}: expected a valid email address (e.g. ${TYPE_EXAMPLES.email}), got "${shown}"`);
      }
      return s;
    }
    case 'number': {
      // Reject NaN as well as non-finite results (Infinity, -Infinity, and
      // exponent overflow like '1e999'): Number() parses them without error,
      // and a silent Infinity breaks downstream maths (issue #175).
      // Underscore separators ('1_000.5') are stripped first (issue #412).
      const digits = stripNumericUnderscores(v);
      const n = decimalNumber(digits);
      if (v === '' || !Number.isFinite(n)) throw new Error(`${key}: expected a number (e.g. ${TYPE_EXAMPLES.number}), got "${shown}"`);
      // Plain integer text must stay exact (issue #460). Fractions,
      // exponents and already-numeric values retain floating-point behaviour.
      if (typeof digits === 'string' && /^[+-]?\d+$/.test(digits.trim())) assertSafeInteger(key, n, shown);
      return n;
    }
    case 'int': {
      // Whole numbers only: counts, retries, pool sizes. Only plain integer
      // literals pass — optional sign + digits ('42', '-3', '007'). Decimal
      // and scientific spellings ('1.0', '1e3', '1.5e2') are rejected even
      // when they happen to be whole numbers (issue #277): in a .env file
      // they are almost always a copied float or a formatted export, and
      // silently accepting them hides the mistake. Non-string values (a
      // number passed directly, e.g. as a default) need to be a safe
      // integer; '3.5', 'abc', and non-finite values ('Infinity', '1e999')
      // do not pass. The shape is checked on the trimmed spelling so
      // surrounding whitespace behaves the same with trim: false.
      // Underscore separators ('1_000', like a JavaScript numeric literal)
      // are accepted (issue #412); a misplaced underscore fails the shape
      // check below with the usual message.
      const digits = typeof v === 'string' ? stripNumericUnderscores(v) : v;
      if (typeof v === 'string' && !/^[+-]?\d+$/.test(String(digits).trim())) throw new Error(`${key}: expected an integer (e.g. ${TYPE_EXAMPLES.int}), got "${shown}"`);
      const n = decimalNumber(digits);
      if (v === '' || !Number.isFinite(n) || !Number.isInteger(n)) throw new Error(`${key}: expected an integer (e.g. ${TYPE_EXAMPLES.int}), got "${shown}"`);
      assertSafeInteger(key, n, shown);
      return n;
    }
    case 'bigint': {
      // Exact integers beyond Number.MAX_SAFE_INTEGER: order IDs,
      // snowflake IDs, wei amounts. Same plain-literal shape as `int` —
      // optional sign + digits ('9007199254740993', '-3', '007') — but
      // the value comes back as a real bigint instead of a lossy double.
      // Decimal and scientific spellings ('1.0', '1e3') are rejected like
      // `int` (issue #277), as are radix prefixes ('0x10'). Underscore
      // separators ('1_000') are accepted like `int` (issue #412). A
      // bigint or an integer passed directly (e.g. as a default) is
      // converted; anything else fails with the usual message (issue #417).
      if (typeof v === 'bigint') return v;
      if (typeof v === 'number') {
        if (!Number.isInteger(v)) throw new Error(`${key}: expected a bigint (e.g. ${TYPE_EXAMPLES.bigint}), got "${shown}"`);
        return BigInt(v);
      }
      if (typeof v !== 'string') throw new Error(`${key}: expected a bigint (e.g. ${TYPE_EXAMPLES.bigint}), got "${shown}"`);
      const digits = stripNumericUnderscores(v);
      if (!/^[+-]?\d+$/.test(String(digits).trim())) throw new Error(`${key}: expected a bigint (e.g. ${TYPE_EXAMPLES.bigint}), got "${shown}"`);
      return BigInt(digits);
    }
    case 'json': {
      // Structured config in one variable: '{"beta":true,"maxItems":3}'.
      // Valid JSON of any shape (object, array, primitive) is parsed and
      // returned as-is; a non-string value (e.g. an object passed directly
      // in the env argument) is already parsed, so it passes through.
      if (typeof v !== 'string') return v;
      try { return JSON.parse(v); }
      catch { throw new Error(`${key}: expected valid JSON (e.g. ${TYPE_EXAMPLES.json}), got "${shown}"`); }
    }
    case 'boolean': {
      if (typeof v === 'boolean') return v;
      const s = String(v).trim().toLowerCase();
      if (['true', '1', 'yes', 'on', 'y'].includes(s)) return true;
      if (['false', '0', 'no', 'off', 'n'].includes(s)) return false;
      throw new Error(`${key}: expected a boolean (e.g. ${TYPE_EXAMPLES.boolean}), got "${shown}"`);
    }
    case 'url': {
      // Validate only — never modify: new URL(...).toString() normalizes
      // the value (a bare origin gains a trailing slash), which can break
      // the user's string comparisons.
      let parsed;
      try { parsed = new URL(String(v)); }
      catch { throw new Error(`${key}: expected a valid URL (e.g. ${TYPE_EXAMPLES.url}), got "${shown}"`); }
      // Issue #507: the WHATWG parser lets characters such as ',' into the
      // hostname of a web URL, so two URLs joined by a comma passed. For these
      // schemes the host is a DNS name (or a bracketed IPv6 address): allow
      // only letters, digits, '.', '-' and '_' (accepted today, used by
      // container service names). Other schemes keep their own host syntax,
      // e.g. a multi-host mongodb://h1,h2/db connection string.
      if (WEB_URL_SCHEMES.has(parsed.protocol) && !/^\[.*\]$/.test(parsed.hostname)
          && !/^[A-Za-z0-9._-]*$/.test(parsed.hostname)) {
        throw new Error(`${key}: expected a valid URL (e.g. ${TYPE_EXAMPLES.url}), got "${shown}"`);
      }
      // Issue #50: `protocols` allowlists the schemes (e.g. ['https']).
      // Schemes compare case-insensitively, with or without a trailing ':'.
      if (Array.isArray(protocols)) {
        const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
        const allowed = protocols.map(p => String(p).replace(/:$/, '').toLowerCase());
        if (!allowed.includes(scheme)) {
          throw new Error(`${key}: expected a URL with one of these protocols (${protocols.join(', ')}), got "${shown}"`);
        }
      }
      return String(v);
    }
    case 'file': {
      const s = String(v);
      try {
        if (fs.statSync(s).isFile()) {
          // Open read-only so actual filesystem permissions are checked on Windows too.
          const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
          fs.closeSync(fs.openSync(s, flags));
          return s;
        }
      } catch {
        // Report the variable and its path consistently for filesystem failures.
      }
      throw new Error(`${key}: expected a readable file (e.g. ${TYPE_EXAMPLES.file}), got "${sensitive ? maskValue(s) : s}"`);
    }
    case 'uuid': {
      // Canonical UUID: 8-4-4-4-12 hex groups. Upper- and lowercase hex
      // are both accepted, and the value is returned exactly as provided.
      const s = String(v);
      if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) {
        throw new Error(`${key}: expected a valid UUID (e.g. ${TYPE_EXAMPLES.uuid}), got "${shown}"`);
      }
      return s;
    }
    case 'jwt': {
      // Issue #471: JSON Web Token shape only — exactly three base64url
      // segments, and the header and payload must decode to JSON objects.
      // The signature is never verified: a token that merely looks right
      // still passes, so a truncated or mangled token fails here at boot
      // instead of later as a confusing 401 from the API. The value is
      // returned exactly as provided.
      const s = String(v);
      const parts = s.split('.');
      const segmentsOk = parts.length === 3 && parts.every(p => /^[A-Za-z0-9_-]+$/.test(p));
      const payloadsOk = segmentsOk && parts.slice(0, 2).every(p => {
        try {
          const decoded = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
          return decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded);
        } catch { return false; }
      });
      if (!segmentsOk || !payloadsOk) {
        throw new Error(`${key}: expected a valid JSON Web Token (e.g. ${TYPE_EXAMPLES.jwt}), got "${shown}"`);
      }
      return s;
    }
    case 'hex': {
      // Hex strings only: API tokens, colour codes, hashes. An empty
      // value never reaches here (it counts as missing), so '+' is right.
      const s = String(v);
      if (!/^[0-9a-fA-F]+$/.test(s)) {
        throw new Error(`${key}: expected a hexadecimal string (e.g. ${TYPE_EXAMPLES.hex}), got "${shown}"`);
      }
      return s;
    }
    case 'ipv4': {
      // Dotted-quad IPv4: four decimal octets, each 0-255. A leading zero
      // is rejected (except a lone '0') because '010.0.0.1' is ambiguous —
      // some systems read it as octal. The value is returned unchanged.
      const s = String(v);
      const parts = s.split('.');
      const badOctet = parts.some(p => !/^(0|[1-9][0-9]*)$/.test(p) || Number(p) > 255);
      if (parts.length !== 4 || badOctet) {
        throw new Error(`${key}: expected a valid IPv4 address (e.g. ${TYPE_EXAMPLES.ipv4}), got "${shown}"`);
      }
      return s;
    }
    case 'ipv6': {
      // Whatever `host` already accepts as IPv6 (issue #342): compressed
      // forms, IPv4-mapped addresses and a scoped zone such as fe80::1%eth0.
      const s = String(v);
      if (net.isIP(s) !== 6) {
        throw new Error(`${key}: expected a valid IPv6 address (e.g. ${TYPE_EXAMPLES.ipv6}), got "${shown}"`);
      }
      return s;
    }
    case 'semver': {
      // Semantic version: MAJOR.MINOR.PATCH, no leading zeroes in the
      // numeric parts; pre-release and build suffixes are allowed
      // (1.2.3-beta.1, 1.2.3+build.5). One optional lowercase 'v' prefix
      // is accepted (v1.2.3 — what `git describe` and release pipelines
      // emit); an uppercase 'V' or a double 'vv' is rejected. The value
      // is returned unchanged, prefix included.
      const s = String(v);
      if (!SEMVER_RE.test(s)) {
        throw new Error(`${key}: expected a valid semantic version (e.g. ${TYPE_EXAMPLES.semver}), got "${shown}"`);
      }
      return s;
    }
    case 'semverRange': {
      // An npm version range (^1.2.3, >=1.2.0 <2.0.0, 1.x || 2.x). The value
      // is returned unchanged, for the tool that resolves it.
      const s = String(v);
      if (!isSemverRange(s)) {
        throw new Error(`${key}: expected a valid semver range (e.g. ${TYPE_EXAMPLES.semverRange}), got "${shown}"`);
      }
      return s;
    }
    case 'cron': {
      // A schedule expression: five fields or one of the @macros. The value
      // is returned unchanged, so the scheduler sees exactly what was set.
      const s = String(v);
      const problem = cronProblem(s);
      if (problem !== null) {
        throw new Error(`${key}: expected a valid cron expression (e.g. ${TYPE_EXAMPLES.cron}), got "${shown}"; ${problem}`);
      }
      return s;
    }
    case 'timezone': {
      // An IANA time zone name (issue #473). The value is returned unchanged,
      // so logs and schedules use exactly what was set — a typo such as
      // 'Asia/Kolkatta' must fail here instead of silently falling back to UTC.
      const s = String(v);
      if (!isTimezone(s)) {
        throw new Error(`${key}: expected a valid IANA time zone name (e.g. ${TYPE_EXAMPLES.timezone}), got "${shown}"`);
      }
      return s;
    }
    case 'base64': {
      const s = String(v);
      const match = /^([A-Za-z0-9+/_-]+)(={0,2})$/.exec(s);
      if (!match || (/[+/]/.test(s) && /[-_]/.test(s)) ||
          match[1].length % 4 === 1 || (match[2] && s.length % 4 !== 0)) {
        throw new Error(`${key}: expected a valid base64 string (e.g. ${TYPE_EXAMPLES.base64}), got "${shown}"`);
      }
      return s;
    }
    case 'date': {
      // ISO 8601 dates and datetimes: '2026-01-31' or
      // '2026-01-31T10:00:00Z' (seconds, fractional seconds and a Z or
      // ±HH:MM offset are optional). Returns a Date. Impossible dates are
      // rejected — new Date() would silently roll '2026-02-31' over to
      // March, so the components are checked against the calendar first
      // (leap years included). A Date passed directly (e.g. as a default)
      // passes through when it is valid.
      if (v instanceof Date) {
        if (Number.isNaN(v.getTime())) throw new Error(`${key}: expected a valid ISO 8601 date (e.g. ${TYPE_EXAMPLES.date}), got "${shown}"`);
        return v;
      }
      const s = String(v);
      const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(s);
      if (!m) {
        throw new Error(`${key}: expected a valid ISO 8601 date (e.g. ${TYPE_EXAMPLES.date}), got "${shown}"`);
      }
      const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
      const hour = m[4] === undefined ? 0 : Number(m[4]);
      const minute = m[5] === undefined ? 0 : Number(m[5]);
      const second = m[6] === undefined ? 0 : Number(m[6]);
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
      if (month < 1 || month > 12 || day < 1 || day > (daysInMonth || 0)
        || hour > 23 || minute > 59 || second > 59) {
        throw new Error(`${key}: expected a valid ISO 8601 date (e.g. ${TYPE_EXAMPLES.date}), got "${shown}"`);
      }
      const d = new Date(s);
      if (Number.isNaN(d.getTime())) {
        throw new Error(`${key}: expected a valid ISO 8601 date (e.g. ${TYPE_EXAMPLES.date}), got "${shown}"`);
      }
      return d;
    }
    case 'duration': {
      // Human durations: '500ms', '30s', '15m', '2h', '1d', '1w' become
      // milliseconds; compounds ('1h30m', '2d12h') sum their parts. A bare
      // number is already milliseconds. Units are case-insensitive and
      // decimals are allowed ('1.5h'), negatives and unknown units are
      // rejected. A number passed directly (e.g. as a default) is taken
      // as milliseconds, like the number type.
      if (typeof v === 'number') {
        if (!Number.isFinite(v) || v < 0) {
          throw new Error(`${key}: expected a duration (e.g. ${TYPE_EXAMPLES.duration}), got "${shown}"`);
        }
        return v;
      }
      const s = String(v).trim();
      const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
      let ms;
      if (/^\d+(?:\.\d+)?$/.test(s)) {
        // A bare number is already milliseconds.
        ms = Number(s);
      } else {
        // Compound durations (issue #224): a sequence of number+unit parts
        // is summed — '1h30m', '1h 30m', '2d12h'. Every part needs an
        // explicit unit, so a trailing bare number ('1h30') is rejected,
        // as are unknown units, negatives and repeated units.
        const part = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)/iy;
        const seenUnits = new Set();
        let pos = 0, total = 0, parts = 0;
        while (pos < s.length) {
          part.lastIndex = pos;
          const pm = part.exec(s);
          if (!pm) break;
          const unit = pm[2].toLowerCase();
          if (seenUnits.has(unit)) break;
          seenUnits.add(unit);
          total += Number(pm[1]) * mult[unit];
          parts++;
          pos = part.lastIndex;
          while (pos < s.length && s[pos] === ' ') pos++;
        }
        if (!parts || pos !== s.length) {
          throw new Error(`${key}: expected a duration (e.g. ${TYPE_EXAMPLES.duration}), got "${shown}"`);
        }
        ms = total;
      }
      if (!Number.isFinite(ms)) {
        throw new Error(`${key}: expected a duration (e.g. ${TYPE_EXAMPLES.duration}), got "${shown}"`);
      }
      return ms;
    }
    case 'host': {
      // A hostname or IP address, with no scheme, path or port:
      // 'db.internal', 'localhost', '10.0.0.5' and '::1' pass, while
      // 'https://x', 'db/x' and 'example.com:8080' fail. IPv6 is checked
      // with net.isIP, so a colon only passes as part of a real IPv6
      // address; anything else with a colon is host:port and is rejected.
      const s = String(v);
      if (s.includes('://') || s.includes('/')) {
        throw new Error(`${key}: expected a hostname or IP address (e.g. ${TYPE_EXAMPLES.host}), got "${shown}"`);
      }
      if (net.isIP(s) === 6 || net.isIP(s) === 4) return s;
      if (s.includes(':')) {
        throw new Error(`${key}: expected a hostname or IP address (e.g. ${TYPE_EXAMPLES.host}), got "${shown}"`);
      }
      const hostname = s.endsWith('.') ? s.slice(0, -1) : s;
      if (!/^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(hostname)) {
        throw new Error(`${key}: expected a hostname or IP address (e.g. ${TYPE_EXAMPLES.host}), got "${shown}"`);
      }
      return s;
    }
    case 'port': {
      // Issue #277: same plain-literal rule as 'int' — '8080.0' and '1e3'
      // are rejected even though they resolve to a port in range.
      if (typeof v === 'string' && !/^[+-]?\d+$/.test(v.trim())) {
        throw new Error(`${key}: expected a port (0-65535, e.g. ${TYPE_EXAMPLES.port}), got "${shown}"`);
      }
      const n = decimalNumber(v);
      const zeroWithoutValue = n === 0 && typeof v !== 'number'
        && (typeof v !== 'string' || v.trim() === '');
      if (zeroWithoutValue || !Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`${key}: expected a port (0-65535, e.g. ${TYPE_EXAMPLES.port}), got "${shown}"`);
      }
      return n;
    }
    case 'array': {
      // Split a delimited string (or validate an already-parsed array, e.g. a
      // default) and coerce each item with `of` (default 'string'). Empty items
      // are rejected rather than silently dropped so accidental double or
      // trailing separators fail fast with the offending index and value.
      // Issue #468: a string value is split CSV-style — a double-quoted item
      // may contain the separator, "" inside it is an escaped quote, and its
      // exact content survives (no trimming); unquoted items behave exactly
      // as before. The same parsing applies to array defaults given as strings.
      let parts;
      if (Array.isArray(raw)) {
        parts = raw.map((item) => ({ value: item, quoted: false }));
      } else if (typeof raw === 'string') {
        // `of: 'json'` is exempt: quotes there are JSON string syntax, not
        // CSV quoting — `"word"` must reach JSON.parse with its quotes.
        parts = (of || 'string') === 'json'
          ? raw.split(separator).map((value) => ({ value, quoted: false }))
          : splitArrayItems(key, raw, separator);
      } else {
        throw new Error(`${key}: expected a delimited list (e.g. ${TYPE_EXAMPLES.array}), got "${shown}"`);
      }
      if (skipEmpty) {
        // Issue #348: drop accidental empty items (trailing or doubled
        // separators) before indexing, so the error index and the counts match
        // the items that remain.
        parts = parts.filter(({ value: part }) => typeof part === 'string' ? (trim ? part.trim() : part) !== '' : part !== undefined && part !== null);
      }
      const itemType = of || 'string';
      return parts.map(({ value: part, quoted }, i) => {
        const itemKey = `${key}[${i}]`;
        // A quoted item keeps its exact content; the rule's trim applies to
        // unquoted items only (issue #468).
        const itemTrim = trim && !quoted;
        const itemVal = typeof part === 'string' ? (itemTrim ? part.trim() : part) : part;
        if (itemVal === undefined || itemVal === null || itemVal === '') {
          if (itemType === 'string') {
            const rawStr = part === undefined || part === null ? '' : String(part);
            const itemShown = sensitive ? maskValue(rawStr) : rawStr;
            throw new Error(`${itemKey}: expected a non-empty value, got "${itemShown}"`);
          }
          return coerce(itemKey, part === undefined || part === null ? '' : part, itemType, itemTrim, protocols, sensitive);
        }
        return coerce(itemKey, part, itemType, itemTrim, protocols, sensitive);
      });
    }
    default: throw new Error(`${key}: unknown type "${type}"`);
  }
}

function safeString(v) {
  try { return String(v); }
  catch { return Object.prototype.toString.call(v); }
}

// Verify a post-transform value still matches the rule's declared `type`
// (issue #210). Unlike `coerce()`, this never converts a wrong JS type such as
// turning `42` into `'42'` for `type: 'string'` or `'5'` into `5` for `type: 'int'`.
function verifyTransformedType(key, val, type, protocols, sensitive, of) {
  const rawStr = safeString(val);
  const shown = sensitive ? maskValue(rawStr) : rawStr;
  switch (type) {
    case 'string':
      if (typeof val !== 'string') {
        throw new Error(`${key}: expected a string (e.g. ${TYPE_EXAMPLES.string}), got "${shown}"`);
      }
      return val;
    case 'number':
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`${key}: expected a number (e.g. ${TYPE_EXAMPLES.number}), got "${shown}"`);
      }
      return val;
    case 'int':
      if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val)) {
        throw new Error(`${key}: expected an integer (e.g. ${TYPE_EXAMPLES.int}), got "${shown}"`);
      }
      return val;
    case 'bigint':
      if (typeof val !== 'bigint') {
        throw new Error(`${key}: expected a bigint (e.g. ${TYPE_EXAMPLES.bigint}), got "${shown}"`);
      }
      return val;
    case 'port':
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 65535) {
        throw new Error(`${key}: expected a port (0-65535, e.g. ${TYPE_EXAMPLES.port}), got "${shown}"`);
      }
      return val;
    case 'duration':
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new Error(`${key}: expected a duration (e.g. ${TYPE_EXAMPLES.duration}), got "${shown}"`);
      }
      return val;
    case 'boolean':
      if (typeof val !== 'boolean') {
        throw new Error(`${key}: expected a boolean (e.g. ${TYPE_EXAMPLES.boolean}), got "${shown}"`);
      }
      return val;
    case 'date':
      if (!(val instanceof Date) || Number.isNaN(val.getTime())) {
        throw new Error(`${key}: expected a valid ISO 8601 date (e.g. ${TYPE_EXAMPLES.date}), got "${shown}"`);
      }
      return val;
    case 'json':
      if (val === undefined || typeof val === 'function' || typeof val === 'symbol'
        || typeof val === 'bigint' || (typeof val === 'number' && !Number.isFinite(val))) {
        throw new Error(`${key}: expected valid JSON (e.g. ${TYPE_EXAMPLES.json}), got "${shown}"`);
      }
      return val;
    case 'array': {
      if (!Array.isArray(val)) {
        throw new Error(`${key}: expected an array (e.g. ${TYPE_EXAMPLES.array}), got "${shown}"`);
      }
      const itemType = of || 'string';
      for (let i = 0; i < val.length; i++) {
        verifyTransformedType(`${key}[${i}]`, val[i], itemType, protocols, sensitive);
      }
      return val;
    }
    default:
      // Remaining built-in types ('email', 'url', 'file', 'uuid', 'jwt',
      // 'hex', 'ipv4', 'semver', 'base64', 'host') are string-valued: reject
      // non-strings before delegating to `coerce()` so e.g. `42` is never
      // silently stringified to `'42'`.
      if (typeof val !== 'string') {
        throw new Error(`${key}: expected a ${type} string (e.g. ${TYPE_EXAMPLES[type]}), got "${shown}"`);
      }
      return coerce(key, val, type, false, protocols, sensitive);
  }
}

function maskSensitiveMessage(msg, raw, val, sensitive) {
  if (!sensitive) return msg;
  const rawStr = String(raw);
  if (rawStr) msg = msg.split(rawStr).join(maskValue(rawStr));
  const valStr = String(val);
  if (valStr && valStr !== rawStr) msg = msg.split(valStr).join(maskValue(valStr));
  return msg;
}

// Core of validateEnv: validates the schema (issue #228 groups included),
// coerces every env value against the FLATTENED rules, and returns the flat
// result plus the group map so callers can re-nest. Never throws EnvSaafError.
// Issue #350: optional `valueSources` maps each env key whose merged value
// came from a loaded file to that path. Errors carry a parallel `errorSources`
// entry for the *selected* input origin (alias winner, not merely the schema
// key); schema defaults and ambient-only values leave it unset.
function validateEnvCore(schema, env, options, valueSources) {
  const out = {}; const errors = []; const errorSources = [];
  const pushErr = (message, source) => {
    errors.push(message);
    errorSources.push(source);
  };
  // Issue #250: reject a typo'd option up front, before looking at any values
  // — the check runs even when the variable is absent and even with
  // { throwOnError: false }, like schema errors.
  for (const opt of Object.keys(options)) {
    if (!KNOWN_VALIDATE_OPTIONS.has(opt)) {
      throw new EnvSaafError([`unknown option "${opt}" (validateEnv accepts: throwOnError, strict, onWarn, formatError, rules)`]);
    }
  }
  // Reject a malformed schema before looking at any values, so a typo on an
  // absent optional key fails immediately instead of passing silently.
  if (options.onWarn !== undefined && typeof options.onWarn !== 'function') {
    throw new TypeError('env-saaf: "onWarn" option must be a function');
  }
  const patterns = validateSchemaRules(schema, options.onWarn || (msg => console.warn(msg)));
  // Issue #228: groups are validated as groups above, then flattened, so the
  // whole existing pipeline (aliases, defaults, requiredIf, strict) works on
  // full env names unchanged and errors name DB_HOST, not DB.HOST.
  const { flat, groupOf } = flattenSchema(schema);
  if (options.formatError !== undefined && typeof options.formatError !== 'function') {
    throw new TypeError('env-saaf: "formatError" option must be a function');
  }
  const rules = normalizeRules(options.rules);
  const warn = options.onWarn || ((msg) => console.warn(msg));
  const isUnset = (value, trim = true) => value === undefined || value === null || value === ''
    || (trim && typeof value === 'string' && value.trim() === '');
  const setKeys = Object.keys(env).filter((k) => !isUnset(env[k]));
  if (options.strict) {
    const knownAliases = new Set();
    for (const rule of Object.values(flat)) {
      if (rule && Array.isArray(rule.aliases)) {
        for (const alias of rule.aliases) knownAliases.add(alias);
      }
    }
    const declaredKeys = Object.keys(flat);
    for (const key of Object.keys(env)) {
      if (!Object.prototype.hasOwnProperty.call(flat, key)
        && !knownAliases.has(key)
        && !isUnset(env[key])) {
        const hint = nearMissKey(key, declaredKeys);
        const src = valueSources && Object.prototype.hasOwnProperty.call(valueSources, key)
          ? valueSources[key] : undefined;
        pushErr(`${key}: set but not in schema (strict mode)`
          + (hint ? ` (did you mean ${hint}? it is declared in the schema)` : ''), src);
      }
    }
  }
  const pendingRequiredIf = [];
  const presentKeys = new Set();
  const presentSources = new Map();
  for (const [key, rule] of Object.entries(flat)) {
    let raw = env[key];
    // Issue #276: in a hand-built env object, `null` counts as "not set"
    // (exactly like `undefined`) — it must not reach coercion and become
    // the literal string "null".
    if (raw === null) raw = undefined;
    if (!isUnset(raw, rule.trim !== false)) {
      const notice = deprecationNotice(rule.deprecated);
      if (notice) warn(`env-saaf: ${key} is ${notice}`);
    }
    // Issue #350: remember which env key supplied the selected input (canonical
    // or alias winner). Schema defaults clear this so a bad default is never
    // blamed on a file that only contributed an empty placeholder.
    let originKey;
    // Issue #53: aliases let a renamed variable migrate without a flag day.
    // Empty and whitespace-only strings count as unset unless trim is false.
    if (Array.isArray(rule.aliases) && rule.aliases.length) {
      const seenAliases = new Set([key]);
      const populatedAliases = [];
      for (const alias of rule.aliases) {
        if (seenAliases.has(alias)) continue;
        seenAliases.add(alias);
        if (!isUnset(env[alias], rule.trim !== false)) populatedAliases.push(alias);
      }
      if (!isUnset(raw, rule.trim !== false)) {
        originKey = key;
        for (const alias of populatedAliases) {
          warn(`env-saaf: ${alias} is ignored because ${key} is set`);
        }
      } else if (populatedAliases.length) {
        const [winner, ...ignored] = populatedAliases;
        originKey = winner;
        raw = env[winner];
        warn(`env-saaf: ${winner} is deprecated; use ${key} instead`);
        for (const alias of ignored) {
          warn(`env-saaf: ${alias} is ignored because ${winner} is set; use ${key} instead`);
        }
      } else if (raw !== undefined) {
        originKey = key;
      }
    } else if (!isUnset(raw, rule.trim !== false)) {
      originKey = key;
    } else if (raw !== undefined) {
      originKey = key;
    }
    // Keep the original value for type-error diagnostics. Coercion applies
    // trimming where appropriate; the unset check still treats blank input
    // as absent unless trim is explicitly disabled.
    if (isUnset(raw, rule.trim !== false)) raw = undefined;
    const valueSource = () => (
      valueSources && originKey !== undefined
        && Object.prototype.hasOwnProperty.call(valueSources, originKey)
        ? valueSources[originKey] : undefined
    );
    // Issue #276: an object (or an array on a scalar rule) in a hand-built
    // env object can never be an env value — fail with an error naming the
    // key instead of coercing it to "[object Object]" or "". Two types are
    // exempt by design: `array` rules validate already-parsed arrays item
    // by item, and `json` rules pass already-parsed values through.
    if (raw !== undefined && typeof raw === 'object') {
      const ruleType = rule.type || 'string';
      const parsedOk = ruleType === 'json' || (ruleType === 'array' && Array.isArray(raw));
      if (!parsedOk) {
        pushErr(`${key}: expected a string value, got ${Array.isArray(raw) ? 'an array' : 'an object'}`, valueSource());
        continue;
      }
    }
    // A default goes through the same coercion and checks as a real value,
    // so a typo in it fails startup with the key named. A supplied value
    // still wins; transform is skipped for defaults (see below).
    let usingDefault = false;
    if (raw === undefined || raw === '') {
      if (rule.default !== undefined) {
        raw = rule.default;
        usingDefault = true;
        originKey = undefined;
      } else {
        if (rule.required) {
          // Issue #349: a set-but-undeclared near miss is the usual cause; a
          // case-only mismatch always qualifies. Names only, never values.
          const hint = nearMissKey(key, setKeys.filter((k) => k !== key));
          const where = hint && !Object.prototype.hasOwnProperty.call(flat, hint)
            ? 'it is set but not in the schema' : 'it is set';
          pushErr(`${key}: missing required variable`
            + (hint ? ` (did you mean ${hint}? ${where})` : ''), valueSource());
        }
        else if (rule.requiredIf !== undefined) pendingRequiredIf.push([key, rule.requiredIf]);
        continue;
      }
    }
    presentKeys.add(key);
    presentSources.set(key, valueSource());
    const sensitive = rule.sensitive === true;
    const shown = sensitive ? maskValue(raw) : raw;
    const type = rule.type || 'string';
    try {
      const val = coerce(key, raw, type, rule.trim !== false, rule.protocols, sensitive, rule.of, rule.separator, rule.skipEmpty === true);
      // min/max: allowed range for numeric values and duration-array items.
      // Runs right after coercion, before choices/pattern/transform; the
      // error names the allowed range. min alone or max alone both work.
      const durationItems = type === 'array' && rule.of === 'duration';
      if ((typeof val === 'number' || durationItems) && (rule.min !== undefined || rule.max !== undefined)) {
        const lo = rule.min !== undefined ? numericBound(key, rule, rule.min) : -Infinity;
        const hi = rule.max !== undefined ? numericBound(key, rule, rule.max) : Infinity;
        const badIndex = durationItems ? val.findIndex(item => item < lo || item > hi) : -1;
        if (durationItems ? badIndex !== -1 : val < lo || val > hi) {
          // Bare numbers and numeric strings are milliseconds; retain explicit duration units.
          const duration = usesDurationBounds(rule);
          const min = duration && Number.isFinite(Number(rule.min)) ? `${lo}ms` : rule.min;
          const max = duration && Number.isFinite(Number(rule.max)) ? `${hi}ms` : rule.max;
          const range = rule.min !== undefined && rule.max !== undefined ? `${min}–${max}`
            : rule.min !== undefined ? `at least ${min}` : `at most ${max}`;
          const item = durationItems ? `${val[badIndex]}ms` : shown;
          const shownItem = durationItems && sensitive ? maskValue(item) : item;
          const name = durationItems ? `${key}[${badIndex}]` : key;
          pushErr(`${name}: expected ${duration ? 'a duration' : 'a number'} ${range}, got "${shownItem}"`, valueSource());
          continue;
        }
      }
      // Issue #417: min/max bounds for `bigint` values — the bound may be
      // a bigint, an integer, or an integer string, compared exactly (no
      // lossy double in between). Inclusive on both ends. Bounds are
      // validated up front in validateSchema, so an unusable bound here
      // can only come from a schema that skipped validation; it is skipped
      // rather than crashing the run.
      if (typeof val === 'bigint' && (rule.min !== undefined || rule.max !== undefined)) {
        const lo = rule.min !== undefined ? bigintBound(key, rule, rule.min) : null;
        const hi = rule.max !== undefined ? bigintBound(key, rule, rule.max) : null;
        if ((lo !== null && val < lo) || (hi !== null && val > hi)) {
          const range = lo !== null && hi !== null ? `${String(rule.min)}–${String(rule.max)}`
            : lo !== null ? `at least ${String(rule.min)}` : `at most ${String(rule.max)}`;
          pushErr(`${key}: expected a bigint ${range}, got "${shown}"`, valueSource());
          continue;
        }
      }
      // Issue #292: min/max bounds for `date` values — ISO date/datetime
      // strings (or Date objects) from the rule, compared chronologically
      // against the parsed Date. Inclusive on both ends; a date-time value
      // compares against a date-only bound by its instant, so
      // '2026-01-01T00:00:00Z' is on the '2026-01-01' bound. Bounds are
      // validated up front in validateSchema, so an unparseable bound here
      // can only come from a schema that skipped validation; it is skipped
      // rather than crashing the run. Defaults go through the same check
      // because they are coerced here too.
      if (val instanceof Date && (rule.min !== undefined || rule.max !== undefined)) {
        let lo = null, hi = null;
        try { if (rule.min !== undefined) lo = coerce(key, rule.min, 'date'); } catch (_) {}
        try { if (rule.max !== undefined) hi = coerce(key, rule.max, 'date'); } catch (_) {}
        const t = val.getTime();
        if ((lo !== null && t < lo.getTime()) || (hi !== null && t > hi.getTime())) {
          // A Date bound is written like toJsonSchema's `$comment` (issue #497): cut
          // to its day only at UTC midnight, so the message never names a day the
          // rejected value is on. A string bound is shown as the rule wrote it.
          const boundText = (b) => (b instanceof Date ? dateBoundText(b) : String(b));
          const range = lo !== null && hi !== null ? `between ${boundText(rule.min)} and ${boundText(rule.max)}`
            : lo !== null ? `on or after ${boundText(rule.min)}` : `on or before ${boundText(rule.max)}`;
          pushErr(`${key}: expected a date ${range}, got "${shown}"`, valueSource());
          continue;
        }
      }
      // minItems/maxItems: allowed item count for array values (issue #207).
      // Runs right after coercion, before choices/pattern; the error names
      // the count and the bound. Either option works alone, and defaults go
      // through the same check because they are coerced here too.
      if (Array.isArray(val) && (rule.minItems !== undefined || rule.maxItems !== undefined)) {
        const lo = rule.minItems !== undefined ? rule.minItems : 0;
        const hi = rule.maxItems !== undefined ? rule.maxItems : Infinity;
        if (val.length < lo || val.length > hi) {
          const range = rule.minItems !== undefined && rule.maxItems !== undefined ? `${rule.minItems}–${rule.maxItems} items`
            : rule.minItems !== undefined ? `at least ${rule.minItems} items` : `at most ${rule.maxItems} items`;
          pushErr(`${key}: expected ${range}, got ${val.length}`, valueSource());
          continue;
        }
      }
      // Issue #291: `unique: true` rejects repeated items, compared after
      // item coercion — so '1,01' for `of: 'int'` counts as a duplicate.
      // Runs right after coercion, next to minItems/maxItems; the error
      // names the key and the duplicated item. Defaults go through the
      // same check because they are coerced here too.
      if (Array.isArray(val) && rule.unique === true) {
        const seen = new Set();
        let duplicate;
        let found = false;
        for (const item of val) {
          // Objects (dates, parsed JSON items) compare by their JSON form.
          const itemKey = item !== null && typeof item === 'object' ? JSON.stringify(item) : item;
          if (seen.has(itemKey)) { duplicate = item; found = true; break; }
          seen.add(itemKey);
        }
        if (found) {
          const shownDup = sensitive ? maskValue(safeString(duplicate)) : safeString(duplicate);
          pushErr(`${key}: duplicate value "${shownDup}" (unique: true)`, valueSource());
          continue;
        }
      }
      // minLength/maxLength: allowed length for string values (string,
      // email, url, file, uuid, jwt, hex, ipv4, semver, base64, host). Checked
      // after coercion, before choices/pattern; the error names the allowed
      // length. Non-string types are rejected up front in validateSchema.
      if (typeof val === 'string' && (rule.minLength !== undefined || rule.maxLength !== undefined)) {
        if ((rule.minLength !== undefined && (!Number.isInteger(rule.minLength) || rule.minLength < 0))
          || (rule.maxLength !== undefined && (!Number.isInteger(rule.maxLength) || rule.maxLength < 0))) {
          pushErr(`${key}: "minLength" and "maxLength" must be non-negative integers`, valueSource());
          continue;
        }
        const lo = rule.minLength !== undefined ? rule.minLength : 0;
        const hi = rule.maxLength !== undefined ? rule.maxLength : Infinity;
        if (val.length < lo || val.length > hi) {
          const range = rule.minLength !== undefined && rule.maxLength !== undefined ? `${rule.minLength}–${rule.maxLength} characters`
            : rule.minLength !== undefined ? `at least ${rule.minLength} characters` : `at most ${rule.maxLength} characters`;
          const shownLength = sensitive ? shown : (typeof raw === 'string' && rule.trim !== false ? raw.trim() : shown);
          pushErr(`${key}: expected a string ${range} long, got "${shownLength}"`, valueSource());
          continue;
        }
      }
      // length: exact length in characters for the hex type (fixed-size
      // tokens and hashes). Checked after coercion, before choices/pattern;
      // the error names the expected length.
      if (rule.type === 'hex' && rule.length !== undefined) {
        if (!Number.isInteger(rule.length) || rule.length < 0) {
          pushErr(`${key}: "length" must be a non-negative integer`, valueSource());
          continue;
        }
        if (typeof val === 'string' && val.length !== rule.length) {
          pushErr(`${key}: expected a string ${rule.length} characters long, got "${shown}"`, valueSource());
          continue;
        }
      }
      if (rule.choices) {
        const choices = normalizedChoices(key, rule);
        // Array values are checked item by item, including parsed JSON arrays.
        const isArray = Array.isArray(val);
        const badIndex = isArray ? val.findIndex(item => !choices.includes(item)) : -1;
        if (isArray ? badIndex !== -1 : !choices.includes(val)) {
          const jsonChoices = type === 'json' || (type === 'array' && rule.of === 'json');
          const expected = (jsonChoices ? rule.choices.map(formatJsonChoice) : rule.choices).join(', ');
          const actual = isArray ? val[badIndex] : val;
          let received;
          if (jsonChoices && !sensitive && isJsonChoice(actual)) {
            received = formatJsonChoice(actual);
          } else if (isArray) {
            const item = safeString(actual);
            received = `"${sensitive ? maskValue(item) : item}"`;
          } else {
            received = `"${shown}"`;
          }
          const itemLocation = isArray ? ` (item ${badIndex})` : '';
          pushErr(`${key}: expected one of [${expected}], got ${received}${itemLocation}`, valueSource());
          continue;
        }
      }
      // Keep compiled strings off the caller's rules so frozen schemas work
      // and later validations can see changes to the source.
      const source = rule.pattern;
      if (source !== undefined) {
        const pattern = compilePattern(source, key, errors, patterns);
        while (errorSources.length < errors.length) errorSources.push(valueSource());
        if (pattern === undefined) continue;
        if (typeof val === 'string' && !pattern.test(val)) {
          pushErr(`${key}: expected to match ${pattern}, got "${shown}"`, valueSource());
          continue;
        }
      }
      // validate: custom rule run after coercion and built-in checks (including
      // on defaults), before transform (issue #52). Receives (value, env);
      // return true/undefined/null to pass, false for a generic error, or a
      // non-empty string error message to fail. A thrown error is collected
      // like any other validation failure, naming the key.
      if (rule.validate !== undefined) {
        let valid;
        try {
          valid = rule.validate(val, env);
        } catch (e) {
          const rawMsg = e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e);
          const msg = maskSensitiveMessage(rawMsg, raw, val, sensitive);
          pushErr(`${key}: validation failed: ${msg}`, valueSource());
          continue;
        }
        if (valid === false) {
          pushErr(`${key}: failed custom validation, got "${shown}"`, valueSource());
          continue;
        }
        if (typeof valid === 'string' && valid.length > 0) {
          const msg = maskSensitiveMessage(valid, raw, val, sensitive);
          pushErr(`${key}: ${msg}`, valueSource());
          continue;
        }
      }
      // transform: one custom step after coercion and all validation checks.
      // It runs only on values actually provided (not on defaults, which are
      // still coerced and validated). A throwing transform is collected like
      // any other validation error, with the key named — never thrown raw.
      // Its return value is verified against the declared `type` (issue #210).
      if (rule.transform !== undefined && !usingDefault) {
        if (typeof rule.transform !== 'function') {
          pushErr(`${key}: "transform" must be a function`, valueSource());
          continue;
        }
        let transformed;
        try {
          transformed = rule.transform(val);
        } catch (e) {
          const msg = maskSensitiveMessage(e.message, raw, val, sensitive);
          pushErr(`${key}: transform failed: ${msg}`, valueSource());
          continue;
        }
        out[key] = verifyTransformedType(key, transformed, type, rule.protocols, sensitive, rule.of);
        continue;
      }
      out[key] = val;
    } catch (e) { pushErr(e.message, valueSource()); }
  }
  // Pass 2a (issue #345): evaluate `conflictsWith` across resolved keys (aliases
  // and defaults count as set). Symmetric even when declared on one side only,
  // de-duplicated for reciprocal declarations, and free of secret/raw values.
  const conflictedKeys = new Set();
  const reportedConflicts = new Set();
  for (const [key, rule] of Object.entries(flat)) {
    if (!presentKeys.has(key) || rule.conflictsWith === undefined) continue;
    for (const other of normalizeConflictsWith(rule.conflictsWith)) {
      if (!presentKeys.has(other)) continue;
      const pairKey = [key, other].sort().map(k => JSON.stringify(k)).join(':');
      if (reportedConflicts.has(pairKey)) continue;
      reportedConflicts.add(pairKey);
      conflictedKeys.add(key);
      conflictedKeys.add(other);
      pushErr(`${key}: conflicts with ${other} (cannot set both)`, presentSources.get(key));
    }
  }
  for (const key of conflictedKeys) {
    delete out[key];
  }
  // Pass 2b (issue #51): evaluate `requiredIf` after Pass 1 has coerced values
  // and applied defaults across the whole schema, so declaration order never
  // matters. If the referenced key is not declared in the schema, fall back to
  // the raw `env` object so external flags like NODE_ENV still work.
  for (const [key, cond] of pendingRequiredIf) {
    let hasRef = false;
    let refVal;
    if (Object.prototype.hasOwnProperty.call(out, cond.key)) {
      hasRef = true;
      refVal = out[cond.key];
    } else if (!Object.prototype.hasOwnProperty.call(flat, cond.key)
      && Object.prototype.hasOwnProperty.call(env, cond.key)
      && !isUnset(env[cond.key])) {
      hasRef = true;
      refVal = env[cond.key];
    }
    if (!hasRef) continue;
    const matched = Object.prototype.hasOwnProperty.call(cond, 'in') && cond.in !== undefined
      ? cond.in.includes(refVal)
      : refVal === cond.equals;
    if (matched) {
      const hint = nearMissKey(key, setKeys.filter((k) => k !== key));
      const where = hint && !Object.prototype.hasOwnProperty.call(flat, hint)
        ? 'it is set but not in the schema' : 'it is set';
      pushErr(`${key}: missing required variable`
        + (hint ? ` (did you mean ${hint}? ${where})` : ''), undefined);
    }
  }
  // Issue #228: re-nest grouped keys (DB_HOST -> { DB: { HOST } }) and freeze.
  const result = Object.freeze(groupOf.size ? nestGroups(out, groupOf) : out);
  // Pass 3 (issue #346): run cross-field `rules` only when earlier checks left
  // no errors, so hooks always inspect a complete coerced result snapshot.
  if (!errors.length) {
    for (const rule of rules) {
      const outcome = rule(result);
      if (outcome === undefined || outcome === null) continue;
      if (typeof outcome === 'string') {
        if (outcome) pushErr(outcome);
        continue;
      }
      if (Array.isArray(outcome)) {
        for (let i = 0; i < outcome.length; i++) {
          const item = outcome[i];
          if (typeof item !== 'string') {
            throw new TypeError('env-saaf: "rules" hook must return a string, an array of strings, or undefined');
          }
          if (item) pushErr(item);
        }
        continue;
      }
      throw new TypeError('env-saaf: "rules" hook must return a string, an array of strings, or undefined');
    }
  }
  // Non-throwing mode lives in the public wrapper below; the core always
  // returns both the values and the errors (issue #55).
  return { flat, out, result, errors, errorSources };
}

// Issue #231: an opt-in hook may replace the message. It only ever sees an
// isolated copy of the error strings and the schema keys, never env values
// or the schema rules, and `error.errors` keeps the raw strings. Issue #279:
// a hook that throws is a programming error, so its error propagates out of
// validateEnv/loadEnv unchanged instead of vanishing behind the default
// message — the same way a non-function hook is a TypeError up front. A hook
// that returns a non-string still falls back to the default message.
// Shared by validateEnv and loadEnvSteps (which uses the core directly so
// `assign` writes the FLAT env names) so both honour the hook.
function formatErrorMessage(errors, schema, options) {
  let message;
  if (options.formatError) {
    const formatted = options.formatError(
      Object.freeze(errors.slice()),
      Object.freeze({ keys: Object.freeze(Object.keys(schema)) })
    );
    if (typeof formatted === 'string') message = formatted;
  }
  return message;
}

/** Damerau-Levenshtein distance (an adjacent swap is one edit), for key hints (issue #349). */
function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2; // only one-edit suggestions matter
  const d = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) d[i][0] = i;
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** One conservative near-miss for `key`, or null: same name ignoring case, or one edit. */
function nearMissKey(key, candidates) {
  if (key.length < 3) return null;
  let best = null;
  let bestDistance = 2;
  for (const candidate of candidates) {
    if (candidate === key || candidate.length < 3) continue;
    const distance = candidate.toLowerCase() === key.toLowerCase() ? 0 : editDistance(key, candidate);
    if (distance < bestDistance || (distance === bestDistance && best !== null && candidate < best)) {
      if (distance <= 1) {
        best = candidate;
        bestDistance = distance;
      }
    }
  }
  return best;
}

function validateEnv(schema, env = process.env, options = {}) {
  validateEnvObject(env);
  const { result, errors } = validateEnvCore(schema, env, options);
  if (options.throwOnError === false) return { env: result, errors, details: errorDetails(errors) };
  if (errors.length) {
    throw new EnvSaafError(errors, formatErrorMessage(errors, schema, options));
  }
  return result;
}

/**
 * Load a .env file and validate it in one call.
 * Options:
 *   path     — .env file to read (default '.env')
 *   env      — base env to merge with (default process.env); its values win unless override is true
 *   override — if true, values from the file win over `env` (default false)
 *   assign   — if true, write the validated values back into `env` as strings
 *              (date values use ISO text; objects/arrays are JSON-stringified)
 *              (default false — process.env is never mutated silently)
 * Any other options are passed through to validateEnv (e.g. { strict: true }).
 * An explicitly passed single `path` that does not exist always throws, naming
 * the path (a typo'd path must not boot the app silently). The implicit
 * default `.env` and empty file lists validate the base env even without a file.
 * Non-empty list forms skip missing entries, but error when no file is found
 * and the schema has a required variable without a default.
 */
function loadEnv(schema, options = {}) {
  const loader = loadEnvSteps(schema, options);
  let step = loader.next();
  while (!step.done) {
    let fileText;
    try {
      fileText = fs.readFileSync(step.value, 'utf8');
    } catch (error) {
      step = loader.throw(error);
      continue;
    }
    step = loader.next(fileText);
  }
  return step.value;
}

async function loadEnvAsync(schema, options = {}) {
  const loader = loadEnvSteps(schema, options);
  let step = loader.next();
  while (!step.done) {
    let fileText;
    try {
      fileText = await fs.promises.readFile(step.value, 'utf8');
    } catch (error) {
      step = loader.throw(error);
      continue;
    }
    step = loader.next(fileText);
  }
  return step.value;
}

// Yield each path in order so both loaders share parsing and error handling.
function* loadEnvSteps(schema, options) {
  if (schema === null || typeof schema !== 'object'
    || (Object.getPrototypeOf(schema) !== Object.prototype && Object.getPrototypeOf(schema) !== null)) {
    const message =
      "loadEnv expects a schema object as the first argument — did you mean loadEnv(schema, { path: '.env' })?";
    throw new EnvSaafError([message], message);
  }
  const { path: pathOpt, paths: pathsOpt, env = process.env, override = false, assign = false, ...rest } = options;
  validateEnvObject(env);
  // Issue #250: reject a typo'd loadEnv option up front (e.g. `overide`),
  // before reading any file — the typo would otherwise flow through to
  // validateEnv as an unknown option, but the loadEnv names make the fix
  // obvious at the call site.
  for (const opt of Object.keys(options)) {
    if (!KNOWN_LOAD_ENV_OPTIONS.has(opt)) {
      throw new EnvSaafError([`unknown option "${opt}" (loadEnv accepts: path, paths, env, override, assign, throwOnError, strict, onWarn, formatError, rules)`]);
    }
  }
  // One file or several: `path` may be a string or an array of strings, or
  // pass `paths: [...]`. Files are read in order and LATER files win over
  // earlier ones (e.g. ['.env', '.env.local']). Missing files in a list are
  // skipped; only when NO file is found does the missing-file rule below run.
  // An explicitly passed single `path` string is a deliberate instruction, so
  // a missing file there is reported instead of silently skipped (issue #158);
  // the implicit default `.env` and list forms keep the skip behaviour.
  // Issue #520: `paths` also takes a single file path, like `path` does.
  // Iterating a string would read it one character at a time, so `paths: '.env'`
  // used to fail with EISDIR on `.`; any other non-array is rejected by name.
  if (pathsOpt !== undefined && typeof pathsOpt !== 'string' && !Array.isArray(pathsOpt)) {
    throw new EnvSaafError(['paths must be a file path or an array of file paths']);
  }
  const explicitSinglePath = pathsOpt === undefined && pathOpt !== undefined && !Array.isArray(pathOpt) ? pathOpt : undefined;
  const fileList = pathsOpt !== undefined
    ? (typeof pathsOpt === 'string' ? [pathsOpt] : pathsOpt)
    : (pathOpt !== undefined ? (Array.isArray(pathOpt) ? pathOpt : [pathOpt]) : ['.env']);
  const fileEnv = {};
  // Issue #350: remember the winning file path for each key under layering
  // (later files overwrite earlier ones). Ambient precedence is applied below.
  const fileSources = Object.create(null);
  const stackRaw = {};
  const stackQuoteOf = {};
  const stackLineOf = Object.create(null);
  let foundAny = false;
  for (const filePath of fileList) {
    let fileText;
    try {
      fileText = yield filePath;
    } catch (e) {
      // A missing file keeps its own behaviour (skipped in a list, reported
      // when a required variable is missing below). Any other read failure —
      // a directory (EISDIR), permission denied (EACCES/EPERM) — names the
      // path instead of escaping as a raw Node error (issue #157).
      if (e.code !== 'ENOENT') {
        // Node can include the directory path in the async EISDIR message only.
        const detail = e.code === 'EISDIR' ? 'EISDIR: expected a file, found a directory' : e.message;
        throw new Error(`env-saaf: cannot read .env file at ${filePath}: ${detail}`);
      }
      if (explicitSinglePath !== undefined) {
        throw new Error(`env-saaf: .env file not found: ${filePath}`);
      }
      continue;
    }
    foundAny = true;
    // Issue #449: collect each file's raw values; a later file wins a key's
    // value together with its quote style and line, so references are
    // expanded once below, against the whole stack.
    const { raw, quoteOf, seen } = collectEnvFile(fileText);
    for (const key of Object.keys(raw)) {
      stackRaw[key] = raw[key];
      stackQuoteOf[key] = quoteOf[key];
      stackLineOf[key] = seen.get(key);
      fileSources[key] = filePath;
    }
  }
  // A reference reads the winning value across the files, then process.env,
  // before the ambient merge below, so a single file expands as it always has.
  const expanded = expandEnvValues(stackRaw, stackQuoteOf, (key) => stackLineOf[key], (key) => fileSources[key]);
  for (const key of Object.keys(expanded)) fileEnv[key] = expanded[key];
  if (!foundAny && fileList.length > 0 && (pathOpt !== undefined || pathsOpt !== undefined)) {
    // Issue #228: count required rules across groups too, under their full
    // env names, so a required DB_HOST is not missed when no file was found.
    const { flat } = flattenSchema(schema);
    const needed = Object.entries(flat)
      .filter(([, rule]) => rule && rule.required && rule.default === undefined)
      .map(([key]) => key);
    if (needed.length) {
      throw new Error(`env-saaf: .env file not found: ${fileList.join(', ')} (required variables missing: ${needed.join(', ')})`);
    }
  }
  // Same enumerable own-key copy object spread uses for ambient. Non-enumerable
  // ambient props (and inherited ones) do not participate in the merge, so
  // provenance must not treat them as ambient wins via hasOwnProperty on `env`.
  const ambient = { ...env };
  const merged = override ? { ...ambient, ...fileEnv } : { ...fileEnv, ...ambient };
  // Issue #350: report a source only for values that actually came from a
  // file after ambient/override precedence. Ambient-winning keys keep today's
  // message shape with no `source` field.
  const sources = Object.create(null);
  for (const key of Object.keys(fileSources)) {
    if (override || !Object.prototype.hasOwnProperty.call(ambient, key)) {
      sources[key] = fileSources[key];
    }
  }
  // loadEnv always throws. It can write into the caller's env with
  // `assign: true`, and a half-applied write is not a degraded mode anyone
  // asked for, so `throwOnError: false` is accepted but ignored here — call
  // validateEnv directly when you want to collect the errors (issue #55).
  // The core is used directly so `assign` writes the FLAT env names (a group
  // result nested under DB must not be written back as "DB=[object Object]").
  const { flat, out, result, errors, errorSources } = validateEnvCore(
    schema, merged, { ...rest, throwOnError: true }, sources
  );
  if (errors.length) {
    const { reported, details } = applyFileSources(errors, errorSources);
    throw new EnvSaafError(reported, formatErrorMessage(reported, schema, rest), details);
  }
  if (assign) {
    for (const [key, value] of Object.entries(out)) {
      // A json value (or a transform returning an object/array) must be written
      // back as JSON text so it round-trips through JSON.parse; String() on an
      // object would produce the useless "[object Object]".
      if (flat[key].type === 'date') env[key] = value.toISOString();
      else env[key] = (value !== null && typeof value === 'object') ? JSON.stringify(value) : String(value);
    }
  }
  return result;
}

/**
 * Expand backslash escapes in the inner text of a double-quoted value
 * (issue #333, dotenv parity): `\n` becomes a real newline, `\r` a carriage
 * return, `\\` a single backslash, and `\"` a quote. Any other backslash
 * stays literal, so `C:\path` is unchanged and `\\n` (an escaped backslash
 * followed by `n`) stays the literal two characters `\n`.
 */
function expandDoubleQuotedEscapes(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) { out += ch; continue; }
    const next = inner[i + 1];
    if (next === 'n') { out += '\n'; i++; }
    else if (next === 'r') { out += '\r'; i++; }
    else if (next === '\\') { out += '\\'; i++; }
    else if (next === '"') { out += '"'; i++; }
    else out += ch;
  }
  return out;
}

/** Parse .env text -> { KEY: value }. Handles quotes, `export `, comments,
 * multiline quoted values, and POSIX-style ${VAR} parameter expansion
 * (`:-`, `-`, `:?`, `?`, `:+`, `+`). */
/**
 * Index of the first `quote` in `text` that is not escaped by a backslash,
 * starting at `from`; -1 when the value is still unterminated (multiline).
 * A backslash escapes the single character after it, so `\\` before a quote
 * still lets that quote close the value.
 */
function closingQuoteIndex(text, quote, from = 1) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === quote) return i;
  }
  return -1;
}

// Issue #457: the public helpers name themselves when called with the wrong
// type, instead of a raw V8 TypeError, a misleading parse error or a silent
// empty result. A Buffer is rejected like any other non-string: decode it
// yourself (readFileSync(file, 'utf8')) so the encoding is a choice.
function expectString(fn, value, what) {
  if (typeof value !== 'string') throw new TypeError(`env-saaf: ${fn} expects ${what} as a string`);
}

function parseEnvFile(text) {
  expectString('parseEnvFile', text, 'the file contents');
  return parseEnvFileWithSource(text, undefined);
}

function parseEnvFileWithSource(text, sourceFile) {
  const { raw, quoteOf, seen } = collectEnvFile(text);
  return expandEnvValues(raw, quoteOf, (key) => seen.get(key), () => sourceFile);
}

// Read one .env text into raw values, without expanding `${...}` references:
// quotes are removed, comments stripped, multiline values joined and the
// double-quoted escapes applied. `quoteOf` keeps each key's quote style (a
// single-quoted value is never expanded) and `seen` its line number. loadEnv
// collects every file this way and expands once on the merged stack (#449).
function collectEnvFile(text) {
  // A file path passed by mistake (e.g. parseEnvFile('.env')) used to silently
  // return {} because no line matched KEY=VALUE. Detect that confusion: a
  // single-line string with no '=' that looks like a path is almost certainly
  // a path, not .env content. Real .env text has '=' or a newline (or is empty),
  // so none of those trip this guard.
  const input = String(text);
  if (!input.includes('\n') && !input.includes('=') && !input.trimStart().startsWith('#')) {
    const pathLike = input.startsWith('.')
      || input.startsWith('/') || input.startsWith('\\')
      || input.includes('/') || input.includes('\\')
      || /^[A-Za-z]:[\\/]/.test(input)
      || /\.(env|local|properties|config)$/i.test(input);
    if (pathLike) {
      throw new Error(
        "parseEnvFile expects .env text, not a file path — did you mean loadEnv(schema, { path: '.env' })?"
      );
    }
  }
  const seen = new Map();
  const raw = {};     // key -> value with quotes removed and comments stripped
  const quoteOf = {}; // key -> 'single' | 'double' | 'none'
  const lines = input.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    const m = t.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (!m) {
      // Reject malformed assignments as well as bare lines, without echoing values.
      throw new SyntaxError(`line ${i + 1}: expected KEY=VALUE`);
    }
    const key = m[1];
    if (seen.has(key)) {
      throw new Error(`env-saaf: duplicate key ${key} at line ${i + 1} (first defined at line ${seen.get(key)})`);
    }
    seen.set(key, i + 1);
    let val = m[2].trim();
    let quote = 'none';
    if (val.startsWith('"') || val.startsWith("'")) {
      // Quoted value: '#' inside quotes is safe; any comment after the closing
      // quote is dropped because only the quoted span is kept
      // (NAME="x # y" -> x # y; NAME="x" # note -> x)
      quote = val[0] === '"' ? 'double' : 'single';
      const q = val[0];
      let end = closingQuoteIndex(val, q);
      // Multiline value: the closing quote is not on this line, so keep
      // consuming lines (with their newlines) until it appears
      // (PRIVATE_KEY="-----BEGIN-----\n...\n-----END-----")
      while (end === -1 && i + 1 < lines.length) {
        i++;
        val += '\n' + lines[i];
        end = closingQuoteIndex(val, q);
      }
      // A backslash-escaped quote is part of the value, not the end of it
      // (B='it\'s' -> it's; D="it\"s" -> it"s). Single-quoted values stay
      // literal apart from that. Double-quoted values also expand \n and
      // \r (issue #333, dotenv parity); other backslashes are left
      // untouched (C:\path stays literal), and \\n stays literal too.
      // Issue #468: a quoted segment followed by more content ("a,b",c) is a
      // mixed value, not a quoted value with a comment — keep the whole raw
      // text so the array parser downstream can see the quotes. Only a
      // comment after the closing quote is still dropped; anything else used
      // to be silently discarded.
      const rest = end === -1 ? '' : val.slice(end + 1).trim();
      if (end !== -1 && rest !== '' && !rest.startsWith('#')) {
        quote = 'none';
        val = val.trim();
      } else {
        const inner = end === -1 ? val.slice(1) : val.slice(1, end);
        val = quote === 'double' ? expandDoubleQuotedEscapes(inner)
          : inner.split(String.fromCharCode(92) + q).join(q);
      }
    } else {
      // Unquoted value: a '#' preceded by whitespace begins an inline comment
      // (PORT=3000 # my port -> 3000; THEME_COLOR=#FF0000 and '#frag' without a preceding space are safe)
      const hash = val.search(/\s#/);
      if (hash !== -1) val = val.slice(0, hash).trim();
    }
    raw[key] = val;
    quoteOf[key] = quote;
  }
  return { raw, quoteOf, seen };
}

// Expand `${...}` references in collected values. A reference reads `raw`
// first, then process.env. `lineOf(key)` and `sourceOf(key)` give the line and
// file of the key whose value holds the reference, for `${X:?message}` errors.
function expandEnvValues(raw, quoteOf, lineOf, sourceOf) {
  // Interpolation uses file values before process.env. Keep escaped references
  // protected until all expansion rounds are complete.
  const ESC = String.fromCharCode(92) + '${';
  const PH = String.fromCharCode(1);
  const openRef = /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|:\?|:\+|-|\+|\?|(?=\}))/g;
  const expandRefs = (text, remaining, self) => {
    let result = '';
    let cursor = 0;
    for (const match of text.matchAll(openRef)) {
      if (match.index < cursor) continue;
      const [, name, operator] = match;
      const start = match.index + match[0].length;
      let end = start;
      let depth = 0;
      // Operands (defaults, alternates, error messages) may contain nested
      // references, literal brace pairs, or protected `\${` escapes.
      for (; end < text.length; end++) {
        if (text[end] === '{' || text[end] === PH) depth++;
        else if (text[end] === '}') {
          if (depth === 0) break;
          depth--;
        }
      }
      if (end === text.length) break; // Leave an unterminated reference literal.

      // While the line that sets `self` is being resolved, its own value is
      // not set yet (#185): with any parameter-expansion operator present, the
      // reference treats `self` as unset instead of re-reading the unresolved
      // raw text. Without an operator a plain self-reference is a one-key
      // cycle (#560): re-reading the raw text would re-expand it on every
      // round and amplify any surrounding text (`${A}-x` became
      // `${A}-x-x-x-x-x-x`), so — like the two-key cycle, which the round
      // budget leaves unresolved — it stays literal instead.
      const value = name === self && operator ? undefined
        : Object.prototype.hasOwnProperty.call(raw, name)
          ? raw[name].split(ESC).join(PH)
          : (Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined);
      const operand = text.slice(start, end);
      let replacement;
      if (!operator) {
        // A plain self-reference stays literal (#560); anything else expands
        // from the file value, then process.env, and is empty when unset.
        replacement = name === self ? text.slice(match.index, end + 1) : (value ?? '');
      } else {
        const colon = operator[0] === ':';
        const missing = value === undefined || (colon && expandValue(value, remaining, self) === '');
        if (operator === ':-' || operator === '-') {
          replacement = missing ? operand : value;
        } else if (operator === ':+' || operator === '+') {
          replacement = missing ? '' : operand;
        } else {
          if (missing) {
            const detail = expandValue(operand, remaining, self).split(PH).join('${')
              || (colon ? 'is unset or empty' : 'is unset');
            const sourceFile = sourceOf(self);
            const err = new Error(sourceFile !== undefined
              ? `env-saaf: ${self} (from ${sourceFile}) at line ${lineOf(self)}: ${name}: ${detail}`
              : `env-saaf: ${self} at line ${lineOf(self)}: ${name}: ${detail}`);
            if (sourceFile !== undefined) err.source = sourceFile;
            throw err;
          }
          replacement = value;
        }
      }
      result += text.slice(cursor, match.index) + replacement;
      cursor = end + 1;
    }
    return result + text.slice(cursor);
  };
  // Share the existing five-round budget with checks of interpolated values.
  const expandValue = (value, rounds, self) => {
    for (let remaining = rounds; remaining > 0; remaining--) {
      const next = expandRefs(value, remaining - 1, self);
      if (next === value) break;
      value = next;
    }
    return value;
  };
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (quoteOf[key] === 'single') { out[key] = val; continue; }
    const v = expandValue(val.split(ESC).join(PH), 5, key);
    out[key] = v.split(PH).join('${');
  }
  return out;
}

// A masked character: a position inside a comment or a literal. It is neither
// code nor whitespace, so nothing matches across it and it never looks like code.
const MASKED = '\u0000';

// Keywords after which a `/` opens a regular expression literal, not a division.
const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case',
  'do', 'else', 'yield', 'await', 'throw']);

// Punctuation after which a `/` opens a regular expression literal.
const REGEX_PUNCTUATION = '([{,;:=!&|?+-*%<>~^';

/**
 * The text of `src` with every comment and every literal's content turned into
 * MASKED, at the same offsets, so what is left is the code. A template literal's
 * `${...}` bodies stay code (a read inside one is a real read), and a newline
 * always survives, so the mask has the text's shape. A `/` where an expression
 * may start is read as a regular expression literal, so a quote inside it cannot
 * open a string (fixes #115).
 */
function codeOnly(src) {
  const out = src.split('');   // rewritten in place, so every offset stays where it was
  const stack = [{ mode: 'code', braces: 0 }];
  const top = () => stack[stack.length - 1];
  const mayStartRegex = (prev, word) => REGEX_AFTER.has(word)
    || (!word && (!prev || REGEX_PUNCTUATION.includes(prev)));
  // A newline is never masked: the mask keeps the text's shape for anything that
  // reads it line by line.
  const mask = (at) => {
    if (at < src.length && src[at] !== '\n' && src[at] !== '\r') out[at] = MASKED;
  };
  let prev = '';   // the last code character
  let word = '';   // the identifier or keyword just read in code
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '\n' || c === '\r') { i++; continue; }
    if (top().mode === 'template') {
      if (c === '\\') { mask(i); mask(i + 1); i += 2; continue; }
      if (c === '`') { stack.pop(); mask(i); i++; prev = '`'; word = ''; continue; }
      if (c === '$' && n === '{') {
        stack.push({ mode: 'code', braces: 0 }); i += 2; prev = '{'; word = ''; continue;
      }
      mask(i); i++; continue;
    }
    if (c === '/' && n === '/') {
      // End at LF, bare CR, or CRLF (stop before the break; do not swallow the next line).
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') { mask(i); i++; }
      continue;
    }
    if (c === '/' && n === '*') {
      mask(i); mask(i + 1); i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { mask(i); i++; }
      if (i < src.length) { mask(i); mask(i + 1); i += 2; }
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      mask(i); i++;
      while (i < src.length) {
        if (src[i] === '\n') break;   // an unterminated string ends at the line
        if (src[i] === '\\') { mask(i); mask(i + 1); i += 2; continue; }
        const ch = src[i]; mask(i); i++;
        if (ch === quote) break;
      }
      prev = quote; word = ''; continue;
    }
    if (c === '`') { stack.push({ mode: 'template' }); mask(i); i++; prev = '`'; word = ''; continue; }
    if (c === '/' && mayStartRegex(prev, word)) {
      mask(i); i++;
      let inClass = false;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\n') break;
        if (ch === '\\') { mask(i); mask(i + 1); i += 2; continue; }
        mask(i); i++;
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) break;
      }
      prev = '/'; word = ''; continue;
    }
    if (c === '{') { top().braces++; i++; prev = c; word = ''; continue; }
    if (c === '}') {
      if (top().braces === 0 && stack.length > 1) stack.pop();   // the end of a `${...}`
      else top().braces = Math.max(0, top().braces - 1);
      i++; prev = c; word = ''; continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) { word += c; prev = c; }
    else if (!/\s/.test(c)) { word = ''; prev = c; }   // whitespace leaves both as they were
    i++;
  }
  return out.join('');
}

/**
 * 1-based line number of a character index in `text`.
 * Counts LF, CRLF, and bare CR (without double-counting CRLF).
 */
function lineNumberAt(text, index) {
  const s = String(text);
  let line = 1;
  for (let i = 0; i < index; i++) {
    const c = s[i];
    if (c === '\r') {
      line++;
      if (s[i + 1] === '\n') i++;
    } else if (c === '\n') {
      line++;
    }
  }
  return line;
}

function findMatchingBrace(codeView, openIndex) {
  let depth = 1;
  for (let i = openIndex + 1; i < codeView.length; i++) {
    if (codeView[i] === '{') depth++;
    else if (codeView[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let start = 0;
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') braces++;
    else if (c === '}') braces = Math.max(0, braces - 1);
    else if (c === '(') parens++;
    else if (c === ')') parens = Math.max(0, parens - 1);
    else if (c === '[') brackets++;
    else if (c === ']') brackets = Math.max(0, brackets - 1);
    else if (c === delimiter && braces === 0 && parens === 0 && brackets === 0) {
      parts.push({ text: text.slice(start, i), start });
      start = i + 1;
    }
  }
  parts.push({ text: text.slice(start), start });
  return parts;
}

/**
 * Every env read in source text with its character index (same lexical rules as
 * scanCode). Hits keep encounter order so callers can attach file/line metadata.
 */
function collectEnvReads(text) {
  const src = String(text);
  const code = codeOnly(src);
  const isCode = (start, end) => {
    for (let i = start; i < end; i++) if (code[i] === MASKED) return false;
    return true;
  };
  const hits = [];
  const add = (key, index) => { hits.push({ key, index }); };
  // Each pattern is paired with the head whose span must be real code.
  // Issue #455: `process` and `import` must start the expression. The lookbehind
  // rejects a longer identifier (`subprocess.env`), a property of another object
  // (`foo.process.env`, `this.process.env`) and a private field (`#process`);
  // only `global.` and `globalThis.` may come before `process`, as they name the
  // global itself.
  const patterns = [
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'process.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'process.env'],
    // Backtick bracket access with a static key — `process.env[`KEY`]`:
    // a template with ${} interpolation cannot be known statically and
    // stays unmatched (the identifier charset excludes $ and {).
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'process.env'],
    // Vite exposes env through import.meta.env (issue #225) — same shapes.
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'import.meta.env'],
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'import.meta.env'],
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'import.meta.env'],
    // Optional chaining (issue #222): `process.env?.KEY`, `process.env?.['KEY']`,
    // `process.env?.[`KEY`]` — valid and increasingly common reads, same shapes
    // as the plain forms above.
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\?\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'process.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\?\.\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'process.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?process\.env\?\.\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'process.env'],
    // Optional chaining on import.meta.env (issue #222) as well.
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\?\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'import.meta.env'],
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\?\.\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'import.meta.env'],
    [/(?<![$\p{ID_Continue}.#])import\.meta\.env\?\.\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'import.meta.env'],
    // Bun exposes env through the Bun global (issue #461) — same shapes as
    // process.env, same global boundary, same optional-chaining forms.
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'Bun.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'Bun.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'Bun.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\?\.([A-Za-z_][A-Za-z0-9_]*)/gu, 'Bun.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\?\.\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\]/gu, 'Bun.env'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Bun\.env\?\.\[`([A-Za-z_][A-Za-z0-9_.-]*)`\]/gu, 'Bun.env'],
    // Deno has no indexable env object: reads go through Deno.env.get('KEY')
    // (and the presence check Deno.env.has('KEY')) with a static literal
    // (issue #462). Dynamic keys and template interpolation stay unmatched.
    // `Deno.env.toObject()` returns everything, so no single key is reported.
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\.get\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\s*\)/gu, 'Deno.env.get'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\.get\s*\(\s*`([A-Za-z_][A-Za-z0-9_.-]*)`\s*\)/gu, 'Deno.env.get'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\?\.get\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\s*\)/gu, 'Deno.env?.get'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\.has\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\s*\)/gu, 'Deno.env.has'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\.has\s*\(\s*`([A-Za-z_][A-Za-z0-9_.-]*)`\s*\)/gu, 'Deno.env.has'],
    [/(?<![$\p{ID_Continue}.#])(?:globalThis\.|global\.)?Deno\.env\?\.has\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\s*\)/gu, 'Deno.env?.has'],
  ];
  // The read itself must be code: a `process.env.X` in a comment or a string is
  // not a read. Bracket and destructured reads keep their key in a literal, so
  // only the env object they hang off has to be code. A `global.` or
  // `globalThis.` prefix is part of the match, so the check and the recorded
  // index are taken at `process` itself.
  for (const [re, head] of patterns) {
    for (const m of src.matchAll(re)) {
      const at = m.index + m[0].indexOf(head);
      if (isCode(at, at + head.length)) add(m[1], at);
    }
  }
  const codeView = code.split(MASKED).join(' ');
  // Issue #438: collect environment keys declared directly in
  // validateEnv({...}) and loadEnv({...}) schema object literals.
  const schemaCalls = /\b(?:validateEnv|loadEnv)\s*\(/g;

  for (const m of codeView.matchAll(schemaCalls)) {
    let openBrace = m.index + m[0].length;

    while (/\s/.test(codeView[openBrace] || '')) openBrace++;

    // Only inspect a literal object as the first argument.
    // Variables, function calls and require() are intentionally skipped.
    if (codeView[openBrace] !== '{') continue;

    const closeBrace = findMatchingBrace(codeView, openBrace);
    if (closeBrace === -1) continue;

    let memberStart = openBrace + 1;
    let braces = 0;
    let brackets = 0;
    let parens = 0;

      const collectMember = (start, end) => {
      let keyStart = start;

      while (keyStart < end && /\s/.test(codeView[keyStart])) {
        keyStart++;
      }

      // Quoted keys must be read from the original source,
      // because codeView masks string literals.
      const original = src.slice(start, end);
      const quoted = /^\s*(['"])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:/.exec(original);

      if (quoted) {
        add(quoted[2], start + original.indexOf(quoted[2]));
        return;
      }

      // Regular identifier keys.
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(
        codeView.slice(keyStart, end)
      );

      if (!match) return;

      const key = match[0];
      const keyEnd = keyStart + key.length;

      let colon = keyEnd;

      while (colon < end && /\s/.test(codeView[colon])) {
        colon++;
      }

      // Only accept object properties, not shorthand or spread properties.
      if (codeView[colon] !== ':') return;

      add(key, keyStart);
    };

    for (let i = openBrace + 1; i <= closeBrace; i++) {
      const c = codeView[i];

      if (c === '{') braces++;
      else if (c === '}') {
        if (braces === 0) {
          collectMember(memberStart, i);
          break;
        }
        braces--;
      } else if (c === '[') brackets++;
      else if (c === ']') brackets--;
      else if (c === '(') parens++;
      else if (c === ')') parens--;

      if (
        c === ',' &&
        braces === 0 &&
        brackets === 0 &&
        parens === 0
      ) {
        collectMember(memberStart, i);
        memberStart = i + 1;
      }
    }
  }
  // `=\s*` already bounds `process` on the left here; only the `global.` /
  // `globalThis.` prefix is new (issue #455), and only in front of `process.env`.
  const destructure = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:(?:globalThis\.|global\.)?process\.env|import\.meta\.env|(?:globalThis\.|global\.)?Bun\.env)/g;
  for (const m of codeView.matchAll(destructure)) {
    const start = m.index + m[0].indexOf('{') + 1;
    let offset = 0;
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].split('=')[0].trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        add(name, start + offset + part.indexOf(name));
      }
      // Split the masked view so commas in defaults cannot invent properties.
      if (part.trim().startsWith(':')) {
        const original = src.slice(start + offset, start + offset + part.length);
        const quoted = /^\s*(['"])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:/.exec(original);
        if (quoted) add(quoted[2], start + offset + original.indexOf(quoted[2]));
      }
      offset += part.length + 1;
    }
  }
  // Issue #459: `function f({ A } = process.env)` and arrow-parameter defaults
  // read env keys too. The `(`,` before the pattern keeps statement
  // destructuring above from being counted twice.
  const parameterDestructure = /(?<=[(,])\s*\{([^}]+)\}\s*=\s*(?:(?:globalThis\.|global\.)?process\.env|import\.meta\.env|(?:globalThis\.|global\.)?Bun\.env)/g;
  for (const m of codeView.matchAll(parameterDestructure)) {
    const start = m.index + m[0].indexOf('{') + 1;
    let offset = 0;
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].split('=')[0].trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        add(name, start + offset + part.indexOf(name));
      }
      if (part.trim().startsWith(':')) {
        const original = src.slice(start + offset, start + offset + part.length);
        const quoted = /^\s*(['"])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:/.exec(original);
        if (quoted) add(quoted[2], start + offset + original.indexOf(quoted[2]));
      }
      offset += part.length + 1;
    }
  }
  const aliases = new Map();
  const trivia = /(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n\u2028\u2029]*)*/y;
  const continuation = /(?!\+\+|--)(?:[.([+*\/%&|^?=<>-]|\x60|!=|(?:in|instanceof)\b)/y;
  const matchAliasSourceEnd = (afterEquals, sourceRe) => {
    // Skip comments without hiding strings or consuming the next declaration.
    trivia.lastIndex = afterEquals;
    trivia.exec(src);
    const sourceStart = trivia.lastIndex;
    sourceRe.lastIndex = sourceStart;
    if (!sourceRe.test(src) || !isCode(sourceStart, sourceRe.lastIndex)) return -1;
    const end = sourceRe.lastIndex;
    trivia.lastIndex = end;
    const [spacing] = trivia.exec(src);
    const next = trivia.lastIndex;
    continuation.lastIndex = next;
    // A line break ends the initializer only when the expression cannot continue.
    if (next === src.length || /[;,}]/.test(src[next]) ||
        (/[\r\n\u2028\u2029]/.test(spacing) && !continuation.test(src))) {
      return end;
    }
    return -1;
  };

  const declaration = /(?<![$\p{ID_Continue}.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gu;
  const directSource = /(?:process\.env|import\.meta\.env|Bun\.env)/y;
  for (const m of src.matchAll(declaration)) {
    const afterEquals = m.index + m[0].length;
    if (!isCode(m.index, afterEquals) || aliases.has(m[1])) continue;
    const end = matchAliasSourceEnd(afterEquals, directSource);
    if (end !== -1) aliases.set(m[1], end);
  }

  // Issue #481: `const p = process` creates a file-local alias for the process
  // object. Reads through `p.env.X` must be reported just like `process.env.X`.
  // The bare source check excludes `process.env` and longer identifiers, and
  // only declarations count, so a parameter or import named `process` is safe.
  // Issue #461: `const b = Bun` is the same shape — `b.env.X` reads Bun.env.
  const processObjectAliases = new Map();
  const bareProcess = /(?:process|Bun)(?![\w$.])/y;
  for (const m of src.matchAll(declaration)) {
    const afterEquals = m.index + m[0].length;
    if (!isCode(m.index, afterEquals) || aliases.has(m[1])) continue;
    const end = matchAliasSourceEnd(afterEquals, bareProcess);
    if (end !== -1 && !processObjectAliases.has(m[1])) processObjectAliases.set(m[1], end);
  }

  // Issue #425: `const { env } = process` and `const { env: myEnv } = process`
  // create file-local aliases for `process.env` under the same boundary rules.
  // Issue #461: `const { env } = Bun` is the same shape for `Bun.env`.
  const destructureAlias = /(?<![$\p{ID_Continue}.])(?:const|let|var)\s*\{/gu;
  const processSource = /(?:process|Bun)/y;
  for (const m of src.matchAll(destructureAlias)) {
    const openBrace = m.index + m[0].length - 1;
    if (!isCode(m.index, openBrace + 1)) continue;
    const closeBrace = findMatchingBrace(codeView, openBrace);
    if (closeBrace === -1) continue;
    trivia.lastIndex = closeBrace + 1;
    trivia.exec(src);
    const eqIndex = trivia.lastIndex;
    if (src[eqIndex] !== '=' || src[eqIndex + 1] === '=' || src[eqIndex + 1] === '>') continue;
    if (!isCode(eqIndex, eqIndex + 1)) continue;
    const end = matchAliasSourceEnd(eqIndex + 1, processSource);
    if (end === -1) continue;

    const bodyStart = openBrace + 1;
    const body = codeView.slice(bodyStart, closeBrace);
    for (const part of splitTopLevel(body, ',')) {
      const pattern = splitTopLevel(part.text, '=')[0].text;
      const segments = splitTopLevel(pattern, ':');
      let aliasName = '';
      if (segments.length === 1) {
        if (segments[0].text.trim() === 'env') aliasName = 'env';
      } else if (segments.length === 2) {
        const keyText = segments[0].text.trim();
        const rawKey = src.slice(bodyStart + part.start + segments[0].start,
          bodyStart + part.start + segments[0].start + segments[0].text.length);
        const isEnvKey = keyText === 'env' || /^\s*(['"])env\1\s*$/.test(rawKey);
        const target = segments[1].text.trim();
        if (isEnvKey && /^[A-Za-z_$][\w$]*$/.test(target)) aliasName = target;
      }
      if (aliasName && !aliases.has(aliasName)) aliases.set(aliasName, end);
    }
  }
  // Issue #463: `env` imported from the process module is a process.env
  // source too — named ESM imports, default/namespace imports (which bind
  // the process object itself), and require() forms. Only the 'process' /
  // 'node:process' specifier counts: `env` from any other module stays an
  // ordinary local. The specifier text lives inside a string literal, so it
  // is masked in codeView — match on src and check only the head (up to the
  // specifier's opening quote) is real code, which also keeps imports inside
  // comments and strings from registering.
  // The specifier's opening quote is the first quote at or after 'from' /
  // 'require' — the head before it must be real code.
  const specQuoteAt = (m, anchor) => m.index + m[0].indexOf(m[2], m[0].indexOf(anchor));
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*(['"])(?:node:)?process\2/g)) {
    const quoteAt = specQuoteAt(m, 'from');
    if (!isCode(m.index, quoteAt)) continue;
    const end = m.index + m[0].length;
    for (const part of m[1].split(',')) {
      const segs = part.split(/\s+as\s+/).map((s) => s.trim());
      if (segs[0] !== 'env' || segs.length > 2) continue;
      const name = segs[1] || 'env';
      if (/^[A-Za-z_$][\w$]*$/.test(name) && !aliases.has(name)) aliases.set(name, end);
    }
  }
  // Default and namespace imports bind the process object itself. A combined
  // default + named import (`import process, { env } from 'node:process'`)
  // registers both bindings.
  for (const m of src.matchAll(/import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^}]*)\})?\s*from\s*(['"])(?:node:)?process\3/g)) {
    const quoteAt = specQuoteAt(m, 'from');
    if (!isCode(m.index, quoteAt)) continue;
    const end = m.index + m[0].length;
    if (!processObjectAliases.has(m[1])) processObjectAliases.set(m[1], end);
    if (m[2] !== undefined) {
      for (const part of m[2].split(',')) {
        const segs = part.split(/\s+as\s+/).map((x) => x.trim());
        if (segs[0] !== 'env' || segs.length > 2) continue;
        const name = segs[1] || 'env';
        if (/^[A-Za-z_$][\w$]*$/.test(name) && !aliases.has(name)) aliases.set(name, end);
      }
    }
  }
  for (const m of src.matchAll(/import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])(?:node:)?process\2/g)) {
    const quoteAt = specQuoteAt(m, 'from');
    if (!isCode(m.index, quoteAt)) continue;
    if (!processObjectAliases.has(m[1])) processObjectAliases.set(m[1], m.index + m[0].length);
  }
  // require() forms: destructured env and the process object.
  for (const m of src.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*(['"])(?:node:)?process\2\s*\)/g)) {
    const quoteAt = specQuoteAt(m, 'require');
    if (!isCode(m.index, quoteAt)) continue;
    const end = m.index + m[0].length;
    for (const part of m[1].split(',')) {
      const pattern = part.split('=')[0].trim();
      const segs = pattern.split(':').map((s) => s.trim());
      let name = '';
      if (segs.length === 1 && segs[0] === 'env') name = 'env';
      else if (segs.length === 2 && segs[0] === 'env' && /^[A-Za-z_$][\w$]*$/.test(segs[1])) name = segs[1];
      if (name && !aliases.has(name)) aliases.set(name, end);
    }
  }
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])(?:node:)?process\2\s*\)/g)) {
    const quoteAt = specQuoteAt(m, 'require');
    if (!isCode(m.index, quoteAt)) continue;
    if (!processObjectAliases.has(m[1])) processObjectAliases.set(m[1], m.index + m[0].length);
  }
  if (aliases.size) {
    // Optional chaining on an alias (`env?.KEY`, `env?.['KEY']`) reads the key
    // just like the direct `process.env?.KEY` forms (issue #463: the imported
    // `env` goes through this same path, and the gap showed up while testing it).
    const access = /(?<![#$\p{ID_Continue}])([A-Za-z_$][\w$]*)(?:\.([A-Za-z_]\w*)(?![$\p{ID_Continue}])|\[(['"\x60])([A-Za-z_][\w.-]*)\3\]|\?\.([A-Za-z_]\w*)(?![$\p{ID_Continue}])|\?\.\[['"\x60]([A-Za-z_][\w.-]*)['"\x60]\])/gu;
    for (const m of src.matchAll(access)) {
      const declaredAt = aliases.get(m[1]);
      if (declaredAt === undefined || declaredAt > m.index || !isCode(m.index, m.index + m[1].length)) continue;
      let previous = m.index - 1;
      while (previous >= 0 && /\s/.test(codeView[previous])) previous--;
      if (codeView[previous] === '.' && codeView.slice(previous - 2, previous + 1) !== '...') continue;
      add(m[2] ?? m[4] ?? m[5] ?? m[6], m.index);
    }
    // Issue #456: destructuring from a process.env alias is the same read as
    // destructuring from process.env directly. Renames, defaults and rest
    // follow the same extraction rules as the direct destructure above.
    for (const [name, declaredAt] of aliases) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const aliasDestructure = new RegExp(
        `(?:const|let|var)\\s*\\{([^}]+)\\}\\s*=\\s*${escaped}(?![$\\p{ID_Continue}])`, 'gu');
      for (const m of codeView.matchAll(aliasDestructure)) {
        if (declaredAt > m.index) continue;
        const start = m.index + m[0].indexOf('{') + 1;
        let offset = 0;
        for (const part of m[1].split(',')) {
          const key = part.split(':')[0].split('=')[0].trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) add(key, start + offset + part.indexOf(key));
          if (part.trim().startsWith(':')) {
            const original = src.slice(start + offset, start + offset + part.length);
            const quoted = /^\s*(['"])([A-Za-z_][A-Za-z0-9_.-]*)\1\s*:/.exec(original);
            if (quoted) add(quoted[2], start + offset + original.indexOf(quoted[2]));
          }
          offset += part.length + 1;
        }
      }
    }
  }
  if (processObjectAliases.size) {
    for (const [name, declaredAt] of processObjectAliases) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prefix = `(?<![$\\p{ID_Continue}.])${escaped}\\.env`;
      const accessPatterns = [
        new RegExp(`${prefix}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'gu'),
        new RegExp(`${prefix}\\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\\]`, 'gu'),
        new RegExp(`${prefix}\\[\`([A-Za-z_][A-Za-z0-9_.-]*)\`\\]`, 'gu'),
        new RegExp(`${prefix}\\?\\.([A-Za-z_][A-Za-z0-9_]*)`, 'gu'),
        new RegExp(`${prefix}\\?\\.\\[['"]([A-Za-z_][A-Za-z0-9_.-]*)['"]\\]`, 'gu'),
        new RegExp(`${prefix}\\?\\.\\[\`([A-Za-z_][A-Za-z0-9_.-]*)\`\\]`, 'gu'),
      ];
      for (const re of accessPatterns) {
        for (const m of src.matchAll(re)) {
          if (declaredAt > m.index || !isCode(m.index, m.index + name.length)) continue;
          add(m[1], m.index);
        }
      }
      const aliasDestructure = new RegExp(
        `(?:const|let|var)\\s*\\{([^}]+)\\}\\s*=\\s*${escaped}\\.env`, 'g');
      for (const m of codeView.matchAll(aliasDestructure)) {
        if (declaredAt > m.index) continue;
        const start = m.index + m[0].indexOf('{') + 1;
        let offset = 0;
        for (const part of m[1].split(',')) {
          const key = part.split(':')[0].split('=')[0].trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) add(key, start + offset + part.indexOf(key));
          offset += part.length + 1;
        }
      }
    }
  }
  return hits;
}

function compareLocations(a, b) {
  // Primary: locale path order (documented relative-path sort).
  const byFile = a.file.localeCompare(b.file);
  if (byFile !== 0) return byFile;
  // Tie-break: UTF-16 ordinal so collating-equal but distinct paths (e.g. NFC vs NFD) stay deterministic.
  if (a.file !== b.file) {
    if (a.file < b.file) return -1;
    if (a.file > b.file) return 1;
  }
  if (a.line < b.line) return -1;
  if (a.line > b.line) return 1;
  return 0;
}

/** Own-property write so keys like `__proto__` / `constructor` cannot hit Object.prototype. */
function setLocationEntries(target, key, entries) {
  Object.defineProperty(target, key, {
    value: entries,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function buildLocationsMap(reads, file) {
  // Map accumulation is prototype-safe for keys like constructor / __proto__ / toString.
  const byKey = new Map();
  // Push in reverse encounter order so sorting must restore file/line order.
  for (let i = reads.length - 1; i >= 0; i--) {
    const { key, index, text } = reads[i];
    const entry = { file, line: lineNumberAt(text, index) };
    let list = byKey.get(key);
    if (!list) {
      list = [];
      byKey.set(key, list);
    }
    list.push(entry);
  }
  const locations = {};
  for (const [key, entries] of byKey) {
    entries.sort(compareLocations);
    setLocationEntries(locations, key, entries);
  }
  return locations;
}

/** Find every env read in JS/TS source text — `process.env.KEY`, Vite-style `import.meta.env.KEY`, `Bun.env.KEY` and `Deno.env.get('KEY')`. Returns sorted unique names. */
function scanCode(text) {
  expectString('scanCode', text, 'source text');
  const keys = new Set();
  for (const hit of collectEnvReads(text)) keys.add(hit.key);
  return [...keys].sort();
}

/**
 * Issue #335: same reads as `scanCode`, plus a `locations` map from each key to
 * `{ file, line }` entries (1-based lines). `file` defaults to `-` for piped text.
 */
function scanCodeLocations(text, file = '-') {
  expectString('scanCodeLocations', text, 'source text');
  const src = String(text);
  const reads = collectEnvReads(src).map(({ key, index }) => ({ key, index, text: src }));
  const vars = [...new Set(reads.map((r) => r.key))].sort();
  const locations = buildLocationsMap(reads, file);
  // Every reported variable gets a locations entry, even when somehow empty.
  for (const key of vars) {
    if (!Object.prototype.hasOwnProperty.call(locations, key)) {
      setLocationEntries(locations, key, []);
    }
  }
  return { vars, locations };
}

// Issue #235: single-file components (.vue/.svelte/.astro) hold code too —
// <script> blocks, Svelte instance scripts and Astro frontmatter all read
// process.env / import.meta.env — so the directory walk includes them.
// scanCode is text-based and already ignores comments/strings, so template
// markup does not produce false positives in the common cases.
const SCAN_EXTENSIONS = /\.(js|cjs|mjs|ts|mts|cts|tsx|jsx|vue|svelte|astro)$/;

/** Scan a folder (recursive) for env usage in .js/.cjs/.mjs/.ts/.mts/.cts/.tsx/.jsx/.vue/.svelte/.astro files. */
// Directories a scan never enters: installed packages, VCS metadata and build
// output. A stale bundle in one of these mentions keys the source no longer
// uses, which hides real drift from `check`.
const SCAN_SKIP_DIRECTORIES = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.next', 'out', 'target',
]);

/** Turn one exclusion glob into an anchored RegExp over a relative path. */
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++;   // `**/` also matches zero directories
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/** A predicate over a path relative to the scanned root (issue #355). */
function scanExcluder(patterns) {
  if (!patterns || !patterns.length) return () => false;
  const tests = patterns.map((pattern) => {
    const glob = String(pattern).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!glob) return () => false;
    const re = globToRegExp(glob);
    // A bare name matches that segment anywhere in the tree; a path with a
    // slash matches the relative path.
    return glob.includes('/')
      ? (rel) => re.test(rel)
      : (rel) => rel.split('/').some((segment) => re.test(segment));
  });
  return (rel) => tests.some((test) => test(rel));
}

// Issue #553: short, platform-independent details for the usual reasons a
// directory cannot be read; any other error keeps Node's own message.
const SCAN_DIR_ERROR_DETAILS = {
  ENOENT: 'directory not found',
  ENOTDIR: 'expected a directory, found a file',
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
};

// Issue #553: below the root, a directory that is unreadable or vanished
// mid-walk is skipped like a broken link; anything else stops the scan.
const SCAN_SKIPPED_DIR_ERRORS = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR']);

function scanDirError(d, e) {
  const detail = SCAN_DIR_ERROR_DETAILS[e.code];
  return new Error(`env-saaf: cannot read directory at ${d}: ${detail ? `${e.code}: ${detail}` : e.message}`);
}

function listScanFiles(dir, options = {}) {
  const files = [];
  const excluded = scanExcluder(options.exclude);
  // A real path is walked once, so a symlinked package is included but a
  // symlink cycle cannot loop forever (issue #339).
  const visited = new Set();
  const walk = (d, isRoot) => {
    let entries;
    try {
      const real = fs.realpathSync(d);
      if (visited.has(real)) return;
      visited.add(real);
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      // Issue #553: the root is never skipped; a missing root used to scan
      // as an empty project.
      if (!isRoot && SCAN_SKIPPED_DIR_ERRORS.has(e.code)) return;
      throw scanDirError(d, e);
    }
    for (const e of entries) {
      if (SCAN_SKIP_DIRECTORIES.has(e.name) || e.name.startsWith('.git')) continue;
      const p = path.join(d, e.name);
      if (excluded(path.relative(dir, p))) continue;
      let isDirectory = e.isDirectory();
      if (!isDirectory && e.isSymbolicLink()) {
        try {
          isDirectory = fs.statSync(p).isDirectory();
        } catch {
          continue;   // a broken link is not an error for the scan
        }
      }
      if (isDirectory) walk(p, false);
      else if (SCAN_EXTENSIONS.test(e.name)) files.push(p);
    }
  };
  walk(dir, true);
  return files;
}

// Issue #569: recover object-literal schemas passed to validateEnv/loadEnv
// so `check` can validate .env values without a separate --schema file.
function extractInlineEnvSchemas(text) {
  expectString('extractInlineEnvSchemas', text, 'source text');
  const src = text;
  const code = codeOnly(src);
  const codeView = code.split(MASKED).join(' ');
  const schemas = [];
  const schemaCalls = /\b(?:validateEnv|loadEnv)\s*\(/g;
  for (const m of codeView.matchAll(schemaCalls)) {
    let openBrace = m.index + m[0].length;
    while (/\s/.test(codeView[openBrace] || '')) openBrace++;
    // Same scope as #438: only a literal object as the first argument.
    if (codeView[openBrace] !== '{') continue;
    const closeBrace = findMatchingBrace(codeView, openBrace);
    if (closeBrace === -1) continue;
    const literal = src.slice(openBrace, closeBrace + 1);
    let value;
    try {
      value = new Function('"use strict"; return (' + literal + ');')();
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    try {
      validateSchema(value);
    } catch {
      continue;
    }
    schemas.push(value);
  }
  return schemas;
}

function scanDirInlineEnvSchemas(dir, options = {}) {
  expectString('scanDirInlineEnvSchemas', dir, 'a directory path');
  const schemas = [];
  for (const file of listScanFiles(dir, options)) {
    schemas.push(...extractInlineEnvSchemas(fs.readFileSync(file, 'utf8')));
  }
  return schemas;
}

function scanDir(dir, options = {}) {
  expectString('scanDir', dir, 'a directory path');
  const found = new Set();
  for (const p of listScanFiles(dir, options)) {
    scanCode(fs.readFileSync(p, 'utf8')).forEach(k => found.add(k));
  }
  return [...found].sort();
}

/**
 * Issue #335: directory scan with a `locations` map. File paths are relative to
 * `dir` using forward slashes; lines are 1-based. `vars` matches `scanDir`.
 */
function scanDirLocations(dir, options = {}) {
  expectString('scanDirLocations', dir, 'a directory path');
  const root = path.resolve(dir);
  const files = listScanFiles(dir, options)
    .map((abs) => ({
      abs,
      rel: path.relative(root, abs).split(path.sep).join('/'),
    }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const reads = [];
  for (const { abs, rel } of files) {
    const text = fs.readFileSync(abs, 'utf8');
    for (const { key, index } of collectEnvReads(text)) {
      reads.push({ key, index, text, file: rel });
    }
  }
  const vars = [...new Set(reads.map((r) => r.key))].sort();
  const byKey = new Map();
  for (let i = reads.length - 1; i >= 0; i--) {
    const { key, index, text, file } = reads[i];
    const entry = { file, line: lineNumberAt(text, index) };
    let list = byKey.get(key);
    if (!list) {
      list = [];
      byKey.set(key, list);
    }
    list.push(entry);
  }
  const locations = {};
  for (const key of vars) {
    const entries = byKey.get(key) || [];
    entries.sort(compareLocations);
    setLocationEntries(locations, key, entries);
  }
  return { vars, locations };
}

/** Compare code usage vs a documented set (e.g. keys of .env.example). */
function diffEnv(usedKeys, documentedKeys) {
  // Issue #457: both lists must be arrays; a Set or a string used to crash
  // with a raw "filter is not a function".
  if (!Array.isArray(usedKeys)) throw new TypeError('env-saaf: diffEnv expects "usedKeys" to be an array');
  if (!Array.isArray(documentedKeys)) throw new TypeError('env-saaf: diffEnv expects "documentedKeys" to be an array');
  const doc = new Set(documentedKeys);
  const used = new Set(usedKeys);
  return {
    usedNotDocumented: usedKeys.filter(k => !doc.has(k)),
    documentedNotUsed: documentedKeys.filter(k => !used.has(k)),
  };
}

/** Mask a scalar value. Strings, numbers and bigints use the same rule: "sk_live_123456" -> "sk***56", 123456 -> "12***56";
 *  short values are fully masked, and an empty string is returned unchanged — there is nothing to hide.
 *  Booleans always become "****", so true and false cannot be told apart (issue #448).
 *  null, undefined, symbols, functions and objects are returned unchanged (issue #281). */
function maskValue(v) {
  if (typeof v === 'boolean') return '****';
  if (typeof v === 'number' || typeof v === 'bigint') v = String(v);
  if (typeof v !== 'string') return v;
  const s = v;
  if (s.length === 0) return '';
  if (s.length <= 4) return '****';
  return s.slice(0, 2) + '***' + s.slice(-2);
}

/** Return a copy of an env object with string, number, boolean and bigint values masked.
 *  Plain objects and arrays are walked recursively (issue #234), so the masked
 *  structure mirrors the input shape; scalar leaves use the maskValue rules.
 *  null, undefined, symbols, functions and non-plain objects stay unchanged.
 *  A repeated reference (e.g. a cycle) is replaced with a fixed placeholder
 *  instead of hanging. The input is never mutated. */
function maskSecrets(obj) {
  const seen = new Set();
  const walk = (value) => {
    if (value === null || typeof value !== 'object') return maskValue(value);
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map(walk);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v);
    return out;
  };
  return walk(obj);
}

// Placeholder items for `type: 'array'`, per `of` item type (issue #223): every
// item is a literal that itself validates against that item type, so a generated
// .env.example passes `check` out of the box. No item contains a comma, so the
// default separator never splits one item in two (JSON items are single-key
// objects for the same reason).
const ARRAY_ITEM_EXAMPLES = {
  string: ['a', 'b', 'c'],
  email: ['user@example.com', 'admin@example.com', 'dev@example.com'],
  number: ['1.5', '2.5', '3.5'],
  int: ['1', '2', '3'],
  bigint: ['9007199254740993', '9007199254740994', '9007199254740995'],
  boolean: ['true', 'false', 'true'],
  url: ['https://a.example', 'https://b.example', 'https://c.example'],
  uuid: ['550e8400-e29b-41d4-a716-446655440000', '6ba7b810-9dad-11d1-80b4-00c04fd430c8', '7c9e6679-7425-40de-944b-e07fc1f90ae7'],
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIyIiwibmFtZSI6IkFkYSIsImlhdCI6MTcwMDAwMDAwMH0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIzIiwicm9sZSI6ImFkbWluIiwiaWF0IjoxNzAwMDAwMDAxfQ.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  hex: ['deadbeef', 'cafebabe', '0123abcd'],
  ipv4: ['192.168.0.1', '10.0.0.1', '172.16.0.1'],
  ipv6: ['::1', '2001:db8::1', 'fe80::1%eth0'],
  semver: ['1.0.0', '2.0.0', '0.1.0'],
  semverRange: ['^1.0.0', '~2.0.0', '>=3.0.0 <4.0.0'],
  base64: ['aGVsbG8=', 'd29ybGQ=', 'Zm9vYmFy'],
  port: ['3000', '8080', '5432'],
  date: ['2026-01-31', '2026-06-30', '2026-12-31'],
  duration: ['500ms', '30s', '15m'],
  host: ['localhost', 'db.internal', '10.0.0.5'],
  cron: ['0 0 * * *', '30 9 * * MON-FRI', '0 0 1 * *'],
  timezone: ['UTC', 'Asia/Kolkata', 'America/New_York'],
  json: ['{"a":1}', '{"b":2}', '{"c":3}'],
  file: ['./a.json', './b.json', './c.json'],
};

// A duration token must preserve its value after both coercion and splitting.
// Try equivalent units when the usual spelling contains the array separator.
function durationArrayToken(value, separator, preferred) {
  const forms = [formatDuration(value), decimalExample(value)];
  // Preserve a choice's spelling when it safely round-trips through the separator.
  if (typeof preferred === 'string') forms.unshift(preferred);
  for (const [unit, size] of DURATION_UNITS) {
    const quantity = decimalExample(value / size);
    if (Number(quantity) * size === value) forms.push(quantity + unit);
  }
  for (const form of forms) {
    for (const token of [form, form.toUpperCase()]) {
      // Checking the delimiter too catches overlaps such as '1m' + 'mm'.
      const parts = (token + separator).split(separator);
      if (parts.length === 2 && parts[0] === token && parts[1] === '' &&
          coerce('placeholder', token, 'duration') === value) return token;
    }
  }
}

function durationArrayPlaceholder(rule, separator) {
  const min = Math.max(0, numericBound('placeholder', rule, rule.min) ?? 0);
  const max = numericBound('placeholder', rule, rule.max) ?? Infinity;
  // As with other placeholders, contradictory constraints remain best-effort.
  if (min > max) return;
  const hasChoices = Array.isArray(rule.choices) && rule.choices.length > 0;
  let count = hasChoices ? rule.choices.length : Math.max(3, rule.minItems || 0);
  count = Math.max(count, rule.minItems || 0);
  if (rule.maxItems !== undefined) count = Math.min(count, Math.max(1, rule.maxItems));
  const examples = new Map();
  const add = (value, preferred) => {
    if (!Number.isFinite(value) || value < min || value > max || examples.has(value)) return;
    const token = durationArrayToken(value, separator, preferred);
    if (token !== undefined) examples.set(value, token);
  };
  if (hasChoices) {
    const choices = normalizedChoices('placeholder', rule);
    for (let i = 0; i < choices.length; i++) add(choices[i], rule.choices[i]);
    count = Math.max(examples.size, rule.minItems || 0);
    if (rule.maxItems !== undefined) count = Math.min(count, Math.max(1, rule.maxItems));
  } else {
    // Keep useful existing examples. Whole milliseconds also work with a '.'
    // separator, provided the interval contains enough of them.
    const whole = Math.floor(max) - Math.ceil(min) >= (rule.unique ? (rule.minItems || 1) - 1 : 0);
    const start = whole ? Math.ceil(min) : min;
    const end = whole ? Math.floor(max) : max;
    for (const token of ARRAY_ITEM_EXAMPLES.duration) {
      add(Math.min(end, Math.max(start, coerce('placeholder', token, 'duration'))));
    }
    if (!examples.size || (rule.unique && examples.size < count)) {
      const stop = Number.isFinite(end) ? end
        : Math.min(Number.MAX_VALUE, start + Math.max(1, start) * (count - 1));
      for (let i = 0; i < count; i++) {
        const value = Math.min(stop, start + (stop - start) * (i / Math.max(1, count - 1)));
        add(whole ? Math.floor(value) : value);
      }
      // At a floating-point binade boundary, interpolation can round together
      // despite enough distinct values. Inspect only the required next doubles.
      if (rule.unique && examples.size < (rule.minItems || 0)) {
        const bits = new DataView(new ArrayBuffer(8));
        let value = start;
        for (let i = 0; i < rule.minItems && value <= stop; i++) {
          add(value);
          bits.setFloat64(0, value);
          bits.setBigUint64(0, bits.getBigUint64(0) + 1n);
          value = bits.getFloat64(0);
        }
      }
    }
  }
  if (!examples.size) return;
  if (rule.unique) count = Math.min(count, examples.size);
  const tokens = hasChoices ? [...examples.values()]
    : [...examples].sort(([a], [b]) => a - b).map(([, token]) => token);
  return Array.from({ length: count }, (_, i) => tokens[i % tokens.length]).join(separator);
}

/** Placeholder for an `array` rule: example items of the `of` type (or the rule's `choices`), sized to fit minItems/maxItems, joined by `separator`. */
function urlPlaceholder(protocols, hostname = 'example.com') {
  const usable = Array.isArray(protocols)
    ? protocols.filter(p => typeof p === 'string' && /^[a-z][a-z0-9+.-]*:?$/i.test(p))
      .map(p => p.replace(/:$/, '').toLowerCase()) : [];
  const protocol = usable.includes('https') ? 'https' : (usable[0] ?? 'https');
  return `${protocol}://${hostname}`;
}

function arrayPlaceholder(rule) {
  const separator = rule.separator || ',';
  if (rule.of === 'duration' && (rule.min !== undefined || rule.max !== undefined)) {
    const bounded = durationArrayPlaceholder(rule, separator);
    if (bounded !== undefined) return bounded;
  }
  const hasChoices = Array.isArray(rule.choices) && rule.choices.length > 0;
  let examples;
  if (hasChoices) {
    // Issue #320: use allowed choices so the generated example validates.
    // A choice containing the separator cannot be represented in a delimited
    // value, so prefer ones that can. Dedupe keeps `unique: true` examples valid.
    const strings = rule.choices.map(choice => String(exampleNumber(choice, rule.of)));
    const usable = [...new Set(strings.filter(s => !s.includes(separator)))];
    examples = usable.length ? usable : [...new Set(strings)];
  } else if (rule.of === 'url') {
    examples = ['a', 'b', 'c'].map(host => urlPlaceholder(rule.protocols, `${host}.example`));
  } else {
    examples = ARRAY_ITEM_EXAMPLES[rule.of || 'string'] || ARRAY_ITEM_EXAMPLES.string;
  }
  // Without choices, keep the old three-example placeholder. With choices,
  // suggest each allowed item once and only cycle when minItems needs more.
  let count = hasChoices ? examples.length : Math.max(3, rule.minItems || 0);
  if (hasChoices && rule.minItems !== undefined) count = Math.max(count, rule.minItems);
  if (rule.maxItems !== undefined) count = Math.min(count, Math.max(1, rule.maxItems));
  // A unique array cannot repeat a choice, so do not ask for more items than
  // there are distinct choices (the schema itself is contradictory otherwise).
  if (hasChoices && rule.unique === true) count = Math.min(count, examples.length);
  const items = [];
  for (let i = 0; i < count; i++) items.push(examples[i % examples.length]);
  return items.join(separator);
}

// A template should not materialize arbitrarily large padding from schema bounds.
const MAX_STRING_EXAMPLE_LENGTH = 4 * 1024;
const STRING_EXAMPLE_GROWTH_BUDGET = 16 * 1024;

function resizeExample(example, length, pad = 'x') {
  return example.slice(0, length).padEnd(length, pad);
}

function boundedUrlPlaceholder(example, min, max, protocols) {
  const schemes = protocols === undefined ? ['https', 'x']
    : Array.isArray(protocols) ? protocols.filter(p => typeof p === 'string' && /^[a-z][a-z0-9+.-]*:?$/i.test(p))
      .filter(p => p.length <= max).map(p => p.replace(/:$/, '').toLowerCase()) : [];
  if (schemes.includes('https') && example.length >= min && example.length <= max) return example;
  for (const scheme of schemes) {
    const prefix = `${scheme}:`;
    const origin = `${prefix}//example.com`;
    const length = Math.min(max, Math.max(min, origin.length));
    if (length === origin.length) return origin;
    if (length > origin.length) return `${origin}/`.padEnd(length, 'x');
    const hostLength = length - prefix.length - 2;
    if (hostLength > 0) return `${prefix}//${resizeExample('example', hostLength)}`;
    if (length < prefix.length) continue;
    // WHATWG URLs accept short forms such as https:x and opaque URLs such as x:.
    const short = prefix.padEnd(length, 'x');
    try { new URL(short); return short; }
    catch { /* This scheme needs more room. Try the next one. */ }
  }
  return example;
}

function boundedHostPlaceholder(example, length) {
  // Host also accepts scoped IPv6 addresses, which do not share the hostname limit.
  if (length > 253) return 'fe80::1%example'.padEnd(length, 'x');
  let host = '';
  while (length > 63) {
    const labelLength = Math.min(63, length - 2);
    host += resizeExample(example, labelLength) + '.';
    length -= labelLength + 1;
  }
  return host + resizeExample(example, length);
}

function boundedStringPlaceholder(type, example, rule, limit) {
  const { minLength, maxLength } = rule;
  for (const bound of [minLength, maxLength]) {
    if (bound !== undefined && (!Number.isInteger(bound) || bound < 0)) return example;
  }
  let min = minLength ?? 0;
  let max = Math.min(maxLength ?? Infinity, limit);
  if (type === 'hex' && rule.length !== undefined) {
    if (!Number.isInteger(rule.length) || rule.length < min || rule.length > max) return example;
    min = max = rule.length;
  }
  // The effective range must fit the budget before any type-specific padding.
  if (min > max) return example;
  if (type === 'url') return boundedUrlPlaceholder(example, min, max, rule.protocols);
  if (example.length >= min && example.length <= max) return example;
  if (type === 'base64') {
    // Padded or not, a base64 value can never be 1 modulo 4 characters long.
    if (min % 4 === 1) min++;
    if (max % 4 === 1) max--;
    if (min > max) return example;
  }
  const length = Math.min(max, Math.max(min, example.length));
  if (length === 0) {
    // An empty assignment is valid only when trimming is enabled.
    return rule.trim === false ? example : '';
  }
  // Only built-in ASCII examples are resized. Author-supplied values are left alone.
  switch (type) {
    case 'string': return resizeExample(example, length);
    case 'hex': return resizeExample(example, length, '0');
    case 'base64': return 'A'.repeat(length);
    // The signature is never verified, so it can grow with base64url 'A's; the
    // header and payload stay the same JSON objects. A shorter JWT is not made.
    case 'jwt': return length > example.length ? example + 'A'.repeat(length - example.length) : example;
    case 'host': return boundedHostPlaceholder(example, length);
    case 'email': {
      const at = example.indexOf('@');
      const suffix = length > example.length - at ? example.slice(at) : '@x.y';
      return length > suffix.length ? resizeExample(example.slice(0, at), length - suffix.length) + suffix : example;
    }
    case 'ipv4':
      return ['0.0.0.0', '10.0.0.1', '10.0.0.10', '10.0.0.100', example,
        '192.168.0.10', '192.168.0.100', '192.168.10.100', '192.168.100.100'][length - 7] ?? example;
    case 'semver':
      return length < 6 ? example : length === 6 ? `v${example}` : `${example}+`.padEnd(length, 'x');
    case 'semverRange':
      // Each form up to 7 characters is still a range; a longer one grows
      // build metadata ('^1.0.0+x…').
      return length > 7 ? `${example}+`.padEnd(length, 'x')
        : ['*', '^1', '1.0', '~1.0', '1.0.0', example, '>=1.0.0'][length - 1] ?? example;
    case 'timezone':
      // A longer example must stay a real zone name: pick the shortest known
      // name that reaches the target length (UTC is 3, Europe/London 13,
      // America/New_York 16, America/Los_Angeles 19, Pacific/Port_Moresby 20,
      // America/Argentina/Buenos_Aires 30). Nothing longer is offered.
      return ['UTC', 'Europe/London', 'America/New_York', 'America/Los_Angeles',
        'Pacific/Port_Moresby', 'America/Argentina/Buenos_Aires']
        .find((zone) => zone.length >= length && zone.length <= max) ?? example;
    case 'file':
      if (length > example.length) return resizeExample('./config', length - 5) + '.json';
      return length > 2 ? `./${resizeExample('config', length - 2)}` : 'config'.slice(0, length);
    default: return example; // UUIDs have a fixed length.
  }
}

// Duration and integer parsers reject exponent notation, including for tiny/huge examples.
function decimalExample(value) {
  return value.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 21 });
}

// A numeric `number` default/choice or bound can exceed the safe-integer
// range. Keep it floating point in the example instead of emitting integer
// text that the precision check would reject when the file is read back.
function exampleNumber(value, type) {
  return type === 'number' && typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
    ? value.toExponential() : value;
}

const DURATION_UNITS = [['w', 604800000], ['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000], ['ms', 1]];

/** Format milliseconds back as a human duration ('2h', '1h30m', '45s',
 * '500ms') for generated examples (issue #414): an example file is read
 * by humans, so a bounded duration should read like the `15m` the
 * unbounded case already emits, never a bare millisecond count. Only
 * whole milliseconds decompose exactly. */
function formatDuration(ms) {
  // Fractions and huge values need their exact decimal spelling to round-trip.
  if (!Number.isSafeInteger(ms)) return decimalExample(ms);
  let rest = ms;
  let out = '';
  for (const [unit, size] of DURATION_UNITS) {
    const n = Math.floor(rest / size);
    if (n > 0) { out += n + unit; rest -= n * size; }
  }
  return out || '0ms';
}

/** Placeholder for a scalar (non-array) rule, per its declared type. Every
 * value is a literal that itself validates against the type (issue #251),
 * so a generated .env.example passes `check` out of the box — except `file`,
 * whose './config.json' path the user must create. */
function scalarPlaceholder(rule, stringGrowth) {
  const type = rule.type === undefined ? 'string' : rule.type;
  const placeholder = type === 'port' ? '3000' : type === 'url' ? urlPlaceholder(rule.protocols)
    : type === 'ipv4' ? '192.168.0.1' : type === 'ipv6' ? '::1' : type === 'semver' ? '1.0.0'
    : type === 'semverRange' ? '^1.0.0'
    : type === 'date' ? '2026-01-31' : type === 'duration' ? '15m' : type === 'host' ? 'localhost'
    : type === 'file' ? './config.json'
    : type === 'email' ? 'user@example.com' : type === 'uuid' ? '550e8400-e29b-41d4-a716-446655440000'
    : type === 'jwt' ? TYPE_EXAMPLES.jwt
    : type === 'number' ? '3.14' : type === 'int' ? '42' : type === 'bigint' ? '9007199254740993' : type === 'boolean' ? 'true'
    : type === 'json' ? '{"key":"value"}' : type === 'base64' ? 'aGVsbG8=' : type === 'hex' ? 'deadbeef'
    : type === 'cron' ? '0 0 * * *' : type === 'timezone' ? 'UTC'
    : 'your_value_here';
  // Issue #476: a hex `length` alone also bounds the example; it used to be
  // applied only next to minLength / maxLength, so { length: 64 } got 'deadbeef'.
  const hexLength = type === 'hex' && rule.length !== undefined;
  if (STRING_TYPES.has(type) && (rule.minLength !== undefined || rule.maxLength !== undefined || hexLength)) {
    const limit = Math.min(MAX_STRING_EXAMPLE_LENGTH, placeholder.length + stringGrowth.remaining);
    const bounded = boundedStringPlaceholder(type, placeholder, rule, limit);
    stringGrowth.remaining -= Math.max(0, bounded.length - placeholder.length);
    return bounded;
  }
  // Issue #292: a date placeholder outside its own min/max would fail its
  // own check — use the bound itself when the default example is out of
  // range. An unparseable bound leaves the default example (the schema
  // check rejects it up front anyway).
  if (type === 'date') {
    let example = placeholder;
    try {
      const exampleDate = coerce('placeholder', placeholder, 'date');
      if (typeof rule.min === 'string') {
        if (exampleDate < coerce('placeholder', rule.min, 'date')) example = rule.min;
      }
      if (typeof rule.max === 'string') {
        if (exampleDate > coerce('placeholder', rule.max, 'date')) example = rule.max;
      }
    } catch (_) { /* keep the default example */ }
    return example;
  }
  if (!['number', 'int', 'port', 'duration', 'bigint'].includes(type)) return placeholder;

  // Issue #417: a bigint placeholder stays above the safe-integer range
  // (that is the point of the type), clamped to the rule's bounds when
  // they exclude it. Bounds may be bigints, integers or integer strings.
  if (type === 'bigint') {
    const lo = rule.min !== undefined ? bigintBound('placeholder', rule, rule.min) : null;
    const hi = rule.max !== undefined ? bigintBound('placeholder', rule, rule.max) : null;
    if (lo !== null && hi !== null && lo > hi) return placeholder;
    const sample = 9007199254740993n;
    let value = sample;
    if (lo !== null && value < lo) value = lo;
    if (hi !== null && value > hi) value = hi;
    return String(value);
  }

  const lower = numericBound('placeholder', rule, rule.min);
  const upper = numericBound('placeholder', rule, rule.max);
  let min = Number.isFinite(lower) ? lower : -Infinity;
  let max = Number.isFinite(upper) ? upper : Infinity;
  if (type === 'port' || type === 'duration') min = Math.max(0, min);
  if (type === 'port') max = Math.min(65535, max);
  if (type === 'int' || type === 'port') {
    min = Math.ceil(min);
    max = Math.floor(max);
  }
  // Some bounds leave no value allowed by the type; no placeholder can fix them.
  if (min > max) return placeholder;

  const sample = type === 'duration' ? 15 * 60000 : Number(placeholder);
  const value = Math.min(max, Math.max(min, sample));
  if (value === sample) return placeholder;
  if (value === 0) return '0';
  // Issue #414: a bounded duration reads like '2h', not '7200000'.
  // Only whole milliseconds up to the safe-integer limit decompose
  // exactly — beyond that the re-parsed sum drifts by a few ms, so huge
  // or fractional values keep the numeric spelling (which round-trips).
  if (type === 'duration') return formatDuration(value);
  if (type === 'number' && !Number.isSafeInteger(value) && Number.isInteger(value)) return exampleNumber(value, type);
  // int/port and duration reject exponent notation, even for a valid value.
  return decimalExample(value);
}

function deprecationNotice(option) {
  if (option === true) return 'deprecated';
  if (typeof option !== 'string') return '';
  const reason = option.trim().replace(/[\r\n]+/g, ' ');
  return reason ? `deprecated: ${reason}` : 'deprecated';
}


/** Try to build a placeholder that matches a simple `pattern`. Returns
 * `null` when the pattern uses features we do not synthesize (lookarounds,
 * backreferences, negated classes, …), so the caller can keep today's
 * generic placeholder plus the #293 comment. Issue #467. */
function synthesizePattern(source) {
  if (typeof source !== 'string' || source === '') return null;
  // Lookarounds, backreferences, named groups, unicode properties: unsupported.
  if (/\(\?<?[=!]|\\[1-9]|\\k<|\\p\{|\\P\{|\(\?</.test(source)) return null;
  const s = source;
  let i = 0;

  const PLUS_STAR_COUNT = 3;
  const MAX_REPEAT = 64;

  function parseDisjunction() {
    const first = parseConcat();
    if (first == null) return null;
    while (s[i] === '|') {
      i++;
      // Consume (and require) the other alternatives so we reject
      // unsupported syntax in unused branches, but keep the first.
      if (parseConcat() == null) return null;
    }
    return first;
  }

  function parseConcat() {
    let out = '';
    while (i < s.length && s[i] !== '|' && s[i] !== ')') {
      const piece = parseAtom();
      if (piece == null) return null;
      out += piece;
    }
    return out;
  }

  function parseQuantifier(atom) {
    if (i >= s.length) return atom;
    const ch = s[i];
    let min;
    if (ch === '+') { i++; min = PLUS_STAR_COUNT; }
    else if (ch === '*') { i++; min = PLUS_STAR_COUNT; }
    else if (ch === '?') { i++; min = 1; }
    else if (ch === '{') {
      const m = s.slice(i).match(/^\{(\d+)(?:,(\d*)?)?\}/);
      if (!m) return null;
      i += m[0].length;
      min = Number(m[1]);
      if (!Number.isSafeInteger(min) || min < 0) return null;
    } else {
      return atom;
    }
    if (s[i] === '?' || s[i] === '+') return null; // lazy / possessive
    if (atom === '' && min > 0) return null;
    const n = Math.min(Math.max(min, 0), MAX_REPEAT);
    return atom.repeat(n);
  }

  function parseAtom() {
    const ch = s[i];
    if (ch === undefined) return '';
    if (ch === '^' || ch === '$') { i++; return parseQuantifier('') === '' ? '' : null; }
    if (ch === '.') { i++; return parseQuantifier('x'); }
    if (ch === '[') return parseQuantifier(parseClass());
    if (ch === '(') return parseQuantifier(parseGroup());
    if (ch === '\\') return parseQuantifier(parseEscape());
    if (ch === '|' || ch === ')') return '';
    if (ch === ']' || ch === '{' || ch === '}') return null;
    if (ch === '*' || ch === '+' || ch === '?') return null;
    i++;
    return parseQuantifier(ch);
  }

  function parseGroup() {
    if (s[i] !== '(') return null;
    i++;
    if (s.startsWith('?:', i)) i += 2;
    else if (s[i] === '?') return null;
    const inner = parseDisjunction();
    if (inner == null || s[i] !== ')') return null;
    i++;
    return inner;
  }

  function parseEscape() {
    if (s[i] !== '\\') return null;
    i++;
    const ch = s[i];
    if (ch === undefined) return null;
    i++;
    if (ch === 'd') return '0';
    if (ch === 'w') return 'a';
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    if (ch === '0') return '\0';
    if ('DWsSbBAvG'.includes(ch)) return null;
    return ch;
  }

  function parseClass() {
    if (s[i] !== '[') return null;
    i++;
    if (s[i] === '^') return null;
    let sample = null;
    if (s[i] === ']' || s[i] === '-') { sample = s[i]; i++; }
    while (i < s.length && s[i] !== ']') {
      if (s[i] === '\\') {
        const esc = parseEscape();
        if (esc == null) return null;
        if (sample == null) sample = esc[0] || esc;
        continue;
      }
      if (s[i + 1] === '-' && s[i + 2] && s[i + 2] !== ']') {
        const start = s[i];
        const end = s[i + 2];
        i += 3;
        if (sample == null) sample = start;
        if (start > end) return null;
        continue;
      }
      if (sample == null) sample = s[i];
      i++;
    }
    if (s[i] !== ']') return null;
    i++;
    return sample;
  }

  const out = parseDisjunction();
  if (out == null || i !== s.length) return null;
  return out;
}

/** Placeholder that satisfies a simple `pattern`, including minLength /
 * maxLength when those can be met by repeating the last sample character.
 * Returns `null` for an unsupported pattern or when the resized value
 * would no longer match, so `scalarPlaceholder` can take over. */
function patternPlaceholder(rule, stringGrowth) {
  const source = rule.pattern;
  if (typeof source !== 'string' && !(source instanceof RegExp)) return null;
  let compiled;
  try {
    compiled = source instanceof RegExp ? source : new RegExp(source);
  } catch {
    return null;
  }
  const body = source instanceof RegExp ? source.source : source;
  let value = synthesizePattern(body);
  if (value == null) return null;
  const type = rule.type === undefined ? 'string' : rule.type;
  const originalLength = value.length;
  if (STRING_TYPES.has(type) && (rule.minLength !== undefined || rule.maxLength !== undefined)) {
    const { minLength, maxLength } = rule;
    if ([minLength, maxLength].every(bound => bound === undefined || (Number.isInteger(bound) && bound >= 0))) {
      const limit = Math.min(MAX_STRING_EXAMPLE_LENGTH, value.length + stringGrowth.remaining);
      const min = minLength ?? 0;
      const max = Math.min(maxLength ?? Infinity, limit);
      if (min <= max) {
        const length = Math.min(max, Math.max(min, value.length));
        if (length !== value.length) {
          const pad = value.slice(-1) || 'x';
          value = value.slice(0, length).padEnd(length, pad);
        }
      }
    }
  }
  compiled.lastIndex = 0;
  if (!compiled.test(value)) return null;
  compiled.lastIndex = 0;
  stringGrowth.remaining -= Math.max(0, value.length - originalLength);
  return value;
}

/** Generate .env.example text from a schema. Values are placeholders/defaults only — never real secrets. */
function generateExample(schema) {
  // Issue #457: the same up-front check as validateSchema and toJsonSchema, so
  // null is a named schema error and 42 or [] no longer give an empty file.
  // Only the shape is checked: generateExample still does not validate rules.
  if (!isObject(schema)) throw invalidSchema(['schema must be an object']);
  // Secret-looking keys and `sensitive: true` rules get the same synthetic
  // placeholder as a non-secret key of that type (issue #527). A dummy JWT
  // or UUID is not a real secret, and an empty value would fail a required
  // rule's own schema. An explicit default still wins — the schema author
  // chose it.
  const lines = ['# Generated by env-saaf — put real values in .env (never commit .env)'];
  // Issues #466/#528: a key's conflict partners are the keys it names in
  // `conflictsWith` plus the keys that name it, so both sides of a pair are
  // annotated even when only one side declares the conflict. `flat` keys
  // are full env names, matching what `conflictsWith` names.
  const { flat } = flattenSchema(schema);
  const conflictPartners = new Map();
  for (const [name, rule] of Object.entries(flat)) {
    for (const other of normalizeConflictsWith(rule.conflictsWith) || []) {
      if (!conflictPartners.has(name)) conflictPartners.set(name, new Set());
      if (!conflictPartners.has(other)) conflictPartners.set(other, new Set());
      conflictPartners.get(name).add(other);
      conflictPartners.get(other).add(name);
    }
  }
  // Issue #528: keys already emitted as live values. A later key that
  // conflicts with one of them is commented out instead, so the generated
  // file validates against its own schema.
  const liveKeys = new Set();
  // Budget only growth from synthesized string bounds, not supplied values or normal examples.
  const stringGrowth = { remaining: STRING_EXAMPLE_GROWTH_BUDGET };
  // One entry's comment + KEY=value lines. `key` is always the FULL env name.
  const entry = (key, originalRule) => {
    let rule = normalizeTypeAliases(originalRule);
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) rule = {};
    // Issue #206: note aliases and requiredIf in the comment, so the
    // generated file documents the fallbacks and conditions a reader needs.
    // Issue #450: `generateExample` does not validate the schema first, so
    // a non-array `choices` must not crash the comment builder — only an
    // actual array is listed.
    let comment = `# type: ${rule.type || 'string'}${rule.required ? ', required' : ''}${Array.isArray(rule.choices) && rule.choices.length ? ', one of: ' + rule.choices.join('|') : ''}`;
    // Issue #343: the rule's own text leads the comment a reader sees.
    if (typeof rule.description === 'string' && rule.description.trim() !== '') {
      comment = `# ${rule.description.trim()}; ${comment.slice(2)}`;
    }
    // Issue #223: name the item type on array rules, so the generated file
    // documents what each comma-separated item must look like.
    if (rule.type === 'array') comment += `, items: ${rule.of || 'string'}`;
    if (typeof rule.pattern === 'string' || rule.pattern instanceof RegExp) comment += `, pattern: ${rule.pattern}`;
    if (Array.isArray(rule.aliases) && rule.aliases.length) {
      comment += `; also accepts ${rule.aliases.join(', ')} (deprecated)`;
    }
    if (rule.requiredIf !== undefined && rule.requiredIf !== null && typeof rule.requiredIf === 'object') {
      const cond = rule.requiredIf;
      const fmt = v => typeof v === 'string' ? `'${v}'` : String(v);
      if (cond.equals !== undefined) {
        comment += `; required when ${cond.key} is ${fmt(cond.equals)}`;
      } else if (Array.isArray(cond.in)) {
        comment += `; required when ${cond.key} is one of ${cond.in.map(fmt).join(', ')}`;
      }
    }
    const notice = deprecationNotice(rule.deprecated);
    if (notice) comment += `; ${notice}`;
    // Issues #466/#528: name the conflict partners in the comment. When a
    // partner is already emitted live, this key becomes a commented-out
    // suggestion instead, so the file still documents it but validates.
    const partners = [...(conflictPartners.get(key) || [])];
    const livePartner = partners.find(partner => liveKeys.has(partner));
    if (partners.length) {
      comment += livePartner
        ? `; conflicts with ${livePartner} — uncomment to use instead of ${livePartner}`
        : `; conflicts with ${partners.join(', ')} — set only one of them`;
    }
    const placeholder = rule.default !== undefined
      ? (rule.type === 'array' && Array.isArray(rule.default)
        ? rule.default.map(value => exampleNumber(value, rule.of)).join(rule.separator || ',') : rule.default)
      // Issue #223/#320: build the array placeholder from the `of` item type's
      // own examples, or from the allowed choices when present, so each
      // suggested item validates (fallback: string items). The item count
      // respects minItems/maxItems so the placeholder passes those bounds too
      // — examples cycle when more than three are needed.
      // Issue #527: secret-named and sensitive keys use this same placeholder
      // instead of an empty value.
      : rule.type === 'array'
        ? arrayPlaceholder(rule)
      : Array.isArray(rule.choices) && rule.choices.length ? rule.choices[0]
      // Issue #467: a simple `pattern` gets a value that itself matches,
      // so the generated example passes `check`. Unsupported patterns keep
      // the generic placeholder (and the #293 comment annotation).
      : patternPlaceholder(rule, stringGrowth) ?? scalarPlaceholder(rule, stringGrowth);
      if (livePartner) return [comment, `# ${key}=${exampleNumber(placeholder, rule.type)}`];
      liveKeys.add(key);
      return [comment, `${key}=${exampleNumber(placeholder, rule.type)}`];
  };
  // The .env file stays flat; each group level documents its complete prefix.
  walkSchema(schema, (key, rule) => lines.push(...entry(key, rule)), (path, prefix) => {
    lines.push(`# group ${path.join('.')} — the keys below are read from env vars prefixed with '${prefix}'`);
  });
  return lines.join('\n') + '\n';
}

function jsonSchemaForScalar(type, protocols) {
  switch (type) {
    case 'int': return { type: 'integer' };
    case 'bigint': return { type: 'string', pattern: '^-?[0-9]+$' };
    case 'port': return { type: 'integer', minimum: 0, maximum: 65535 };
    case 'number': return { type: 'number' };
    case 'duration': return { type: 'number', minimum: 0 };
    case 'boolean': return { type: 'boolean' };
    case 'json': return {};
    case 'date': return { type: 'string', anyOf: [{ format: 'date' }, { format: 'date-time' }] };
    case 'host': return { type: 'string', anyOf: [{ format: 'hostname' }, { format: 'ipv4' }, { format: 'ipv6' }] };
    case 'email': case 'uuid': case 'ipv4': case 'ipv6': return { type: 'string', format: type };
    case 'jwt': return { type: 'string', pattern: '^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$' };
    case 'hex': return { type: 'string', pattern: '^[0-9a-fA-F]+$' };
    case 'semver': return { type: 'string', pattern: SEMVER_RE.source };
    case 'base64': return { type: 'string', pattern: BASE64_RE.source };
    // Issue #472: a faithful pattern for cron is impractical, so the type is
    // a plain string here; the real validation lives in `validateEnv`.
    case 'cron': return { type: 'string' };
    // Issue #473: the same for a time zone name — the list of valid names
    // comes from ICU, so no pattern can enumerate it.
    case 'timezone': return { type: 'string' };
    // Issue #534: the same for a version range: `||` unions, hyphen ranges and
    // x-ranges make a faithful pattern impractical.
    case 'semverRange': return { type: 'string' };
    case 'url': {
      const property = { type: 'string', format: 'uri' };
      if (protocols) {
        // Pattern has no flags. Spell out ASCII case folding and escape scheme punctuation.
        const schemes = protocols.map(protocol => protocol.replace(/:$/, '').toLowerCase()
          .replace(/[+.]/g, '\\$&').replace(/[a-z]/g, ch => `[${ch}${ch.toUpperCase()}]`));
        property.pattern = `^(?:${schemes.join('|')}):`;
      }
      return property;
    }
    default: return { type: 'string' };
  }
}

function isJsonPrimitive(value) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value);
}

// Copy plain data without invoking user-defined getters or toJSON methods,
// and do not silently turn unsupported values into null or missing keys.
function copyJsonDefault(value, seen = new Set()) {
  if (isJsonPrimitive(value)) return value === 0 ? 0 : value;
  if (typeof value !== 'object') throw new TypeError('not JSON data');
  if (seen.has(value)) throw new TypeError('circular JSON data');
  seen.add(value);
  const copyEntry = key => copyJsonDefault(Object.getOwnPropertyDescriptor(value, key)?.value, seen);
  let copy;
  if (Array.isArray(value)) {
    copy = Array.from({ length: value.length }, (_, i) => copyEntry(i));
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) throw new TypeError('not JSON data');
    copy = Object.fromEntries(Object.keys(value).map(key => [key, copyEntry(key)]));
  }
  seen.delete(value);
  return copy;
}

function jsonSchemaDefault(key, rule, type) {
  const trim = rule.trim !== false;
  const convert = (raw, valueType) => {
    if (valueType === 'json') return copyJsonDefault(coerce(key, raw, valueType, trim));
    // Issue #417: JSON has no bigint, so a bigint default is exported as
    // the digit string the schema pattern accepts.
    if (valueType === 'bigint') return String(coerce(key, raw, valueType, trim));
    if (valueType === 'date' && raw instanceof Date) return Date.prototype.toISOString.call(raw);
    if (!isJsonPrimitive(raw)) throw new TypeError('not a primitive default');
    if (valueType === 'date' && typeof raw === 'string' && raw.includes('T')
      && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(trim ? raw.trim() : raw)) {
      // A date-time with no offset is local time; don't consult the host timezone.
      return undefined;
    }
    // A file default can document the path without checking the filesystem.
    const value = coerce(key, raw, valueType === 'file' ? 'string' : valueType, trim, rule.protocols);
    return valueType === 'date' ? value.toISOString() : value === 0 ? 0 : value;
  };
  try {
    if (type !== 'array') return convert(rule.default, type);
    const raw = rule.default;
    const parts = typeof raw === 'string' ? raw.split(rule.separator ?? ',') : raw;
    if (!Array.isArray(parts)) return undefined;
    return Array.from({ length: parts.length }, (_, i) => {
      const part = Object.getOwnPropertyDescriptor(parts, i)?.value;
      if (part === undefined || part === null || (trim && typeof part === 'string' ? part.trim() : part) === '') {
        throw new TypeError('empty array item');
      }
      const value = convert(part, rule.of ?? 'string');
      if (value === undefined) throw new TypeError('unsupported array item');
      return value;
    });
  } catch {
    return undefined;
  }
}

// A Date bound written in UTC: its day when it falls on midnight, the full
// instant otherwise. Shared by toJsonSchema's `$comment` and validateEnv's
// range error, so both show a bound the same way (issues #482 and #497).
function dateBoundText(bound) {
  const iso = Date.prototype.toISOString.call(bound);
  // Cut at the T, not at a fixed width: years past 9999 or before 0 are written
  // with six digits and a sign (+010000-01-01T…).
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, iso.indexOf('T')) : iso;
}

// A `date` bound as the rule wrote it, for the `$comment` of toJsonSchema. A
// Date object goes through dateBoundText. A date-time without an offset is local
// time, so it is not written down, the same way such defaults are skipped
// (jsonSchemaDefault).
function jsonSchemaDateBound(bound) {
  if (bound === undefined) return undefined;
  if (bound instanceof Date) return dateBoundText(bound);
  const text = String(bound);
  if (text.includes('T') && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) return undefined;
  return text;
}

/** Describe coerced values as JSON Schema, without reading the environment. */
// Convert one rule to its JSON Schema property, pushing `key` onto `required`
// when the rule demands it. A group rule nests its inner rules as one object
// schema instead of falling through to a plain string (issue #262).
function jsonSchemaForRule(key, originalRule, required) {
  const rule = normalizeTypeAliases(originalRule);
  if (groupShape(rule)) {
    const nestedRequired = [];
    const properties = Object.fromEntries(Object.entries(rule.schema).map(([innerKey, innerRule]) =>
      [innerKey, jsonSchemaForRule(innerKey, innerRule, nestedRequired)]));
    const property = { type: 'object', properties };
    if (nestedRequired.length) property.required = nestedRequired;
    return property;
  }
  const type = rule.type ?? 'string';
  let property;
  if (type === 'array') {
    const itemType = rule.of ?? 'string';
    const items = jsonSchemaForScalar(itemType, rule.protocols);
    if (itemType === 'duration') {
      if (rule.min !== undefined) items.minimum = Math.max(0, numericBound('schema', rule, rule.min));
      if (rule.max !== undefined) items.maximum = numericBound('schema', rule, rule.max);
    }
    if (itemType === 'string') items.minLength = 1;
    property = { type: 'array', items };
    if (rule.minItems !== undefined) property.minItems = rule.minItems;
    if (rule.maxItems !== undefined) property.maxItems = rule.maxItems;
    if (rule.unique === true) property.uniqueItems = true;
  } else {
    property = jsonSchemaForScalar(type, rule.protocols);
  }
  // Issue #482: JSON Schema has no keyword for comparing dates, so `date`
  // bounds travel as a `$comment` next to the `anyOf`. It is an annotation
  // only (Ajv's strict mode accepts it, unlike a custom `x-` keyword);
  // validateEnv stays the only place that enforces them.
  if (type === 'date') {
    const bounds = [['min', rule.min], ['max', rule.max]]
      .map(([name, bound]) => [name, jsonSchemaDateBound(bound)])
      .filter(([, text]) => text !== undefined)
      .map(([name, text]) => `${name} ${text}`);
    if (bounds.length) {
      property.$comment = `env-saaf bounds (inclusive, enforced by validateEnv only): ${bounds.join(', ')}`;
    }
  }
  // JSON Schema numerical bounds also apply to numbers in an otherwise unconstrained `json` rule.
  if (type === 'json' || property.type === 'number' || property.type === 'integer') {
    if (rule.min !== undefined) property.minimum = Math.max(numericBound('schema', rule, rule.min), property.minimum ?? -Infinity);
    if (rule.max !== undefined) property.maximum = Math.min(numericBound('schema', rule, rule.max), property.maximum ?? Infinity);
  }
  if (rule.minLength !== undefined) property.minLength = rule.minLength;
  if (rule.maxLength !== undefined) property.maxLength = rule.maxLength;
  if (type === 'hex' && rule.length !== undefined) {
    property.minLength = Math.max(rule.length, property.minLength ?? 0);
    property.maxLength = Math.min(rule.length, property.maxLength ?? Infinity);
  }
  if (typeof rule.description === 'string' && rule.description.trim() !== '') {
    property.description = rule.description.trim();
  }
  const pattern = rule.pattern;
  if (typeof pattern === 'string' || (pattern && !pattern.flags)) {
    if (property.pattern) property.allOf = [{ pattern: property.pattern }];
    property.pattern = typeof pattern === 'string' ? pattern : pattern.source;
  }
  if (Array.isArray(rule.choices)) {
    const choices = [...new Set(normalizedChoices(key, rule).filter(isJsonPrimitive))];
    if (choices.length) {
      // Issue #320: on an array rule the enum constrains each item. A
      // top-level enum would mean the whole array must equal a single choice.
      if (type === 'array') property.items.enum = choices;
      else property.enum = choices;
    }
  }
  if (rule.default !== undefined) {
    const value = jsonSchemaDefault(key, rule, type);
    if (value !== undefined) property.default = value;
  }
  if (rule.sensitive === true) property.writeOnly = true;
  // Issue #464: JSON Schema 2020-12 has a boolean `deprecated` keyword. Both
  // the boolean and message-string forms of the env-saaf option mean the same
  // thing to a schema consumer, so emit the keyword without the message.
  if (rule.deprecated === true || typeof rule.deprecated === 'string') {
    property.deprecated = true;
  }
  if (rule.required) required.push(key);
  return property;
}

function jsonSchemaRequiredPath(key, groupOf, match) {
  const path = groupOf.get(key) || [key];
  let constraint = { required: [path[path.length - 1]] };
  if (match) constraint.properties = { [path[path.length - 1]]: match };
  for (let i = path.length - 2; i >= 0; i--) {
    constraint = {
      required: [path[i]],
      properties: { [path[i]]: { type: 'object', ...constraint } },
    };
  }
  return constraint;
}

function isArrayIncludes(method) {
  const includes = Array.prototype.includes;
  if (method === includes) return true;
  if (typeof method !== 'function'
    || Function.prototype.toString.call(method) !== Function.prototype.toString.call(includes)) return false;
  // A different realm has its own native function. Other built-ins called
  // includes (String, TypedArray) do not compare a symbol on an array-like object.
  try {
    const entry = Symbol();
    return Reflect.apply(method, { 0: entry, length: 1 }, [entry]) === true;
  } catch {
    return false;
  }
}

function jsonSchemaMembershipValues(list) {
  // A proxy can change membership lookups without changing its descriptors.
  for (let owner = list; owner !== null; owner = Object.getPrototypeOf(owner)) {
    if (isProxy(owner)) return;
  }
  const descriptor = key => {
    for (let owner = list; owner !== null; owner = Object.getPrototypeOf(owner)) {
      const property = Object.getOwnPropertyDescriptor(owner, key);
      if (property) return property;
    }
  };
  // Array#includes visits indices, not the iterator. Don't infer results
  // from overridden membership or execute accessors during schema export.
  if (!isArrayIncludes(descriptor('includes')?.value)) return;
  const values = [];
  for (let i = 0; i < list.length; i++) {
    const entry = descriptor(i);
    if (!entry) continue;
    if (!Object.prototype.hasOwnProperty.call(entry, 'value')) return;
    values.push(entry.value);
  }
  return values;
}

function jsonSchemaRequiredIfMatch(source, condition) {
  const type = source.type ?? 'string';
  if (source.validate !== undefined || source.transform !== undefined || type === 'date' || type === 'array') return;
  const membership = Object.prototype.hasOwnProperty.call(condition, 'in') && condition.in !== undefined;
  const candidates = membership ? jsonSchemaMembershipValues(condition.in) : [condition.equals];
  if (!candidates) return;
  // JSON Schema compares structures; runtime object comparisons use identity.
  if (type === 'json' && candidates.some(value => value !== null && typeof value === 'object')) return;
  // Non-JSON primitives cannot match canonical values. Keep other list entries
  // as typed literals, not env spellings such as 'false' or '01'.
  const valueType = STRING_TYPES.has(type) ? 'string' : type === 'boolean' ? 'boolean' : 'number';
  const values = [...new Set(candidates.filter(value => isJsonPrimitive(value)
    && (type === 'json' || typeof value === valueType)))];
  if (values.length) return membership ? { enum: values } : { const: values[0] };
}

function addJsonSchemaRequiredIf(schema, result) {
  const { flat, groupOf } = flattenSchema(schema);
  const clauses = [];
  let grouped = false;
  for (const [key, rule] of Object.entries(flat)) {
    const condition = rule.requiredIf;
    // Runtime consults requiredIf only for a missing key with no default.
    if (!condition || rule.default !== undefined || !Object.prototype.hasOwnProperty.call(flat, condition.key)) continue;
    const match = jsonSchemaRequiredIfMatch(flat[condition.key], condition);
    if (!match) continue;
    // `properties` alone matches absent values. Require every step of the
    // source path, as well as the full target path when the condition matches.
    clauses.push({
      if: jsonSchemaRequiredPath(condition.key, groupOf, match),
      then: jsonSchemaRequiredPath(key, groupOf),
    });
    grouped = grouped || groupOf.has(key) || groupOf.has(condition.key);
  }
  if (clauses.length === 1 && !grouped) Object.assign(result, clauses[0]);
  else if (clauses.length) result.allOf = clauses;
}

function addJsonSchemaConflicts(schema, result) {
  const { flat, groupOf } = flattenSchema(schema);
  const seen = new Set();
  const clauses = [];
  for (const [key, rule] of Object.entries(flat)) {
    for (const other of normalizeConflictsWith(rule.conflictsWith)) {
      const pair = [key, other].sort();
      const id = JSON.stringify(pair);
      if (seen.has(id)) continue;
      seen.add(id);
      // Both complete paths must exist. Merely testing properties inside
      // an optional group would also match when the group is absent.
      const both = pair.some(name => groupOf.has(name))
        ? { allOf: pair.map(name => jsonSchemaRequiredPath(name, groupOf)) }
        : { required: pair };
      clauses.push({ not: both });
    }
  }
  if (clauses.length) result.allOf = [...(result.allOf || []), ...clauses];
}

function toJsonSchema(schema) {
  validateSchema(schema);
  const required = [];
  const properties = Object.fromEntries(Object.entries(schema).map(([key, rule]) =>
    [key, jsonSchemaForRule(key, rule, required)]));
  const result = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties };
  if (required.length) result.required = required;
  addJsonSchemaRequiredIf(schema, result);
  addJsonSchemaConflicts(schema, result);
  return result;
}

module.exports = { validateEnv, validateSchema, loadEnv, loadEnvAsync, EnvSaafError, parseEnvFile, scanCode, scanCodeLocations, scanDir, scanDirLocations, extractInlineEnvSchemas, scanDirInlineEnvSchemas, diffEnv, maskValue, maskSecrets, generateExample, toJsonSchema };
