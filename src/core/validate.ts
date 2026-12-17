// Schema validation of a parsed geometamaker document against one bundled
// version of the geometamaker data models.
import Ajv2020Module, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { getSchema, schemaKeys, schemaLabel } from './versions.ts';
import {
  getValue,
  pathToString,
  rangeForPath,
  type ParsedDoc,
  type Range,
  type YamlPath,
} from './yamlDoc.ts';

// ajv ships CJS with a ``default`` property; this works both when bundled by
// esbuild and when run directly by node for the tests.
const Ajv2020: typeof Ajv2020Module =
  (Ajv2020Module as any).default ?? Ajv2020Module;

export type Severity = 'error' | 'warning' | 'info' | 'hint';

export interface Problem {
  message: string;
  range: Range;
  severity: Severity;
  code: string;
  path: YamlPath;
  /** Free-form payload for quick fixes. */
  data?: Record<string, unknown>;
}

export type DocKind = { kind: 'resource'; type: string } | { kind: 'profile' };

const ajv = new Ajv2020({
  allErrors: true,
  // verbose puts the failing subschema on each error, which we use to
  // summarize anyOf failures.
  verbose: true,
  strict: false,
  // pydantic accepts NaN/inf for float fields and geometamaker writes ``.nan``
  // for nodata, so don't reject non-finite numbers.
  strictNumbers: false,
});

const compiled = new Map<string, ValidateFunction>();

function validatorFor(schemaKey: string, ref: string): ValidateFunction {
  const id = `gmm-${schemaKey}`;
  if (!ajv.getSchema(id)) {
    const s = getSchema(schemaKey);
    ajv.addSchema({ $id: id, $defs: s.$defs }, id);
  }
  const cacheKey = `${id}${ref}`;
  let fn = compiled.get(cacheKey);
  if (!fn) {
    fn = ajv.compile({ $ref: `${id}${ref}` });
    compiled.set(cacheKey, fn);
  }
  return fn;
}

function pointerToPath(pointer: string, data: unknown): YamlPath {
  if (!pointer) {
    return [];
  }
  const out: YamlPath = [];
  let cur: any = data;
  for (const raw of pointer.split('/').slice(1)) {
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      out.push(Number(seg));
      cur = cur[Number(seg)];
    } else {
      out.push(seg);
      cur = cur?.[seg];
    }
  }
  return out;
}

function jsonType(v: unknown): string {
  if (v === null) {
    return 'null';
  }
  if (Array.isArray(v)) {
    return 'array';
  }
  if (typeof v === 'number') {
    return Number.isInteger(v) ? 'integer' : 'number';
  }
  return typeof v;
}

/**
 * pydantic's default "lax" mode accepts some values that JSON Schema rejects:
 * numeric strings and whole floats for ints, numeric strings for floats, and
 * a handful of spellings for bools.  We report these as warnings instead of
 * errors so we don't claim a document is invalid when geometamaker loads it.
 * (Strings are strict in pydantic v2: a number is *not* accepted for str.)
 */
export function laxCoercible(expected: string, value: unknown): boolean {
  if (expected === 'integer') {
    if (typeof value === 'number') {
      return Number.isInteger(value);
    }
    return typeof value === 'string' && /^\s*[-+]?\d+(\.0*)?\s*$/.test(value);
  }
  if (expected === 'number') {
    return typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value));
  }
  if (expected === 'boolean') {
    if (typeof value === 'number') {
      return value === 0 || value === 1;
    }
    return typeof value === 'string' &&
      /^(0|1|true|false|yes|no|on|off|t|f|y|n)$/i.test(value.trim());
  }
  return false;
}

function describeBranch(schema: any): string {
  if (!schema) {
    return 'value';
  }
  if (schema.$ref) {
    return String(schema.$ref).split('/').pop() + ' object';
  }
  if (schema.type === 'null') {
    return 'null';
  }
  if (schema.type) {
    return String(schema.type);
  }
  return 'value';
}

function resolveRef(schema: any, defs: Record<string, any>): any {
  if (schema?.$ref) {
    return defs[String(schema.$ref).split('/').pop()!] ?? schema;
  }
  return schema;
}

function typeMatches(schema: any, value: unknown, defs: Record<string, any>): boolean {
  const s = resolveRef(schema, defs);
  if (!s || s.type === undefined) {
    // e.g. a nested anyOf; assume it could match
    return true;
  }
  const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
  const t = jsonType(value);
  return types.some((x) => x === t || (x === 'number' && t === 'integer'));
}

/**
 * Collapse ajv's ``anyOf`` noise.  For ``Optional[Model]`` ajv reports both a
 * type error for ``null`` and every error inside the model branch.  If the
 * value's type matches some branch, we drop the type errors from the
 * non-matching branches and keep the rest; otherwise we emit a single
 * "should be X or Y" message.
 *
 * We can't tie child errors to branches through ``schemaPath`` because ajv
 * reports errors inside a ``$ref`` relative to the referenced definition, so
 * this works from the branch schemas instead (available with ``verbose``).
 */
function simplifyErrors(
  errors: ErrorObject[],
  data: unknown,
  defs: Record<string, any>,
): ErrorObject[] {
  const drop = new Set<ErrorObject>();
  const extra: ErrorObject[] = [];
  for (const err of errors) {
    if (err.keyword !== 'anyOf' && err.keyword !== 'oneOf') {
      continue;
    }
    drop.add(err);
    const branches: any[] = Array.isArray((err as any).schema) ? (err as any).schema : [];
    const value = getValue(data, pointerToPath(err.instancePath, data));
    const matching = branches.filter((b) => typeMatches(b, value, defs));
    // Type errors at this exact location come from non-matching branches.
    // Errors from enum/const branches at this location are likewise noise
    // once we've decided which branch applies.
    for (const e of errors) {
      if (e !== err && e.instancePath === err.instancePath &&
          (e.keyword === 'type' || e.keyword === 'const' || e.keyword === 'enum')) {
        drop.add(e);
      }
    }
    if (matching.length === 0) {
      extra.push({
        ...err,
        keyword: 'type',
        message: `should be ${branches.map(describeBranch).join(' or ')}, got ${jsonType(value)}`,
      });
    }
  }
  return [...errors.filter((e) => !drop.has(e)), ...extra];
}

function messageFor(err: ErrorObject, data: unknown): {
  message: string;
  path: YamlPath;
  target: 'key' | 'value';
  code: string;
} {
  const path = pointerToPath(err.instancePath, data);
  switch (err.keyword) {
    case 'additionalProperties': {
      const prop = (err.params as any).additionalProperty as string;
      return {
        message: `Extra property '${prop}' is not permitted`,
        path: [...path, prop],
        target: 'key',
        code: 'extra-property',
      };
    }
    case 'required': {
      const prop = (err.params as any).missingProperty as string;
      const where = path.length ? pathToString(path) : 'document';
      return {
        message: `Missing required property '${prop}' in ${where}`,
        path,
        target: 'key',
        code: 'missing-property',
      };
    }
    case 'type': {
      const value = getValue(data, path);
      const expected = String((err.params as any).type ?? '');
      if (laxCoercible(expected, value)) {
        return {
          message: `'${pathToString(path)}' should be ${expected}, got ${jsonType(value)} ${JSON.stringify(value)}; geometamaker will coerce it, but it's better to fix`,
          path,
          target: 'value',
          code: 'type-coercible',
        };
      }
      const msg =
        err.message?.startsWith('should be')
          ? err.message
          : `should be ${(err.params as any).type}, got ${jsonType(value)}`;
      return { message: `'${pathToString(path)}' ${msg}`, path, target: 'value', code: 'type' };
    }
    case 'enum':
    case 'const': {
      const allowed =
        (err.params as any).allowedValues ?? [(err.params as any).allowedValue];
      return {
        message: `'${pathToString(path)}' should be one of: ${allowed
          .map((a: unknown) => JSON.stringify(a))
          .join(', ')}`,
        path,
        target: 'value',
        code: 'enum',
      };
    }
    default:
      return {
        message: `'${pathToString(path)}' ${err.message ?? 'is invalid'}`,
        path,
        target: 'value',
        code: err.keyword,
      };
  }
}

export function docKind(data: Record<string, unknown>, isProfileFile: boolean): DocKind | undefined {
  if (isProfileFile) {
    return { kind: 'profile' };
  }
  if (typeof data.type === 'string') {
    return { kind: 'resource', type: data.type };
  }
  return undefined;
}

export function validateDoc(
  pd: ParsedDoc,
  schemaKey: string,
  opts: { isProfileFile?: boolean } = {},
): Problem[] {
  const data = pd.data as Record<string, unknown>;
  const schema = getSchema(schemaKey);
  const label = schemaLabel(schemaKey);
  const problems: Problem[] = [];

  let ref: string | undefined;
  if (opts.isProfileFile) {
    ref = schema.profile;
  } else {
    const type = data?.type;
    if (typeof type !== 'string' || !type) {
      problems.push({
        message:
          `Missing 'type'; geometamaker needs it to choose a model ` +
          `(one of: ${Object.keys(schema.resources).join(', ')})`,
        range: rangeForPath(pd, ['type'], 'key'),
        severity: 'error',
        code: 'missing-type',
        path: ['type'],
      });
      return problems;
    }
    ref = schema.resources[type];
    if (!ref) {
      problems.push({
        message:
          `Unknown resource type '${type}' for geometamaker ${label} ` +
          `(expected one of: ${Object.keys(schema.resources).join(', ')})`,
        range: rangeForPath(pd, ['type']),
        severity: 'error',
        code: 'unknown-type',
        path: ['type'],
      });
      return problems;
    }
  }

  const validate = validatorFor(schemaKey, ref);
  validate(data);
  const errors = simplifyErrors(validate.errors ?? [], data, schema.$defs);
  const seen = new Set<string>();
  for (const err of errors) {
    const { message, path, target, code } = messageFor(err, data);
    const key = `${code}|${pathToString(path)}|${message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    problems.push({
      message: `${message} (geometamaker ${label})`,
      range: rangeForPath(pd, path, target),
      severity: code === 'type-coercible' ? 'warning' : 'error',
      code,
      path,
    });
  }
  return problems;
}

export interface CompatibilityRow {
  schemaKey: string;
  label: string;
  errorCount: number;
  firstErrors: string[];
}

/** Validate against every bundled schema. */
export function compatibility(
  pd: ParsedDoc,
  opts: { isProfileFile?: boolean } = {},
): CompatibilityRow[] {
  return schemaKeys().map((key) => {
    const problems = validateDoc(pd, key, opts);
    return {
      schemaKey: key,
      label: schemaLabel(key),
      errorCount: problems.length,
      firstErrors: problems.slice(0, 3).map((p) => p.message),
    };
  });
}
