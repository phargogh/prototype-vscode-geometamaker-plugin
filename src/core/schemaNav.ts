// Walk the bundled JSON Schemas by document path.  Used for completion and
// hover documentation.
import { getSchema, schemaKeys, schemaLabel, latestSchemaKey } from './versions.ts';
import type { YamlPath } from './yamlDoc.ts';

export interface PropInfo {
  name: string;
  schema: any;
  required: boolean;
  description?: string;
  typeLabel: string;
  default?: unknown;
}

function deref(schema: any, defs: Record<string, any>): any {
  let s = schema;
  let guard = 0;
  while (s && s.$ref && guard++ < 20) {
    const name = String(s.$ref).split('/').pop()!;
    // keep sibling keywords (pydantic puts ``description`` next to ``$ref``)
    const { $ref, ...rest } = s;
    s = { ...defs[name], ...rest, _refName: name };
  }
  return s;
}

/** All non-null alternatives of a schema, dereferenced. */
function alternatives(schema: any, defs: Record<string, any>): any[] {
  const s = deref(schema, defs);
  if (!s) {
    return [];
  }
  const alts = s.anyOf ?? s.oneOf;
  if (Array.isArray(alts)) {
    return alts.flatMap((a: any) => alternatives(a, defs)).filter((a) => a.type !== 'null');
  }
  return [s];
}

export function rootSchema(schemaKey: string, docType: string | undefined, isProfile: boolean): any {
  const s = getSchema(schemaKey);
  const ref = isProfile ? s.profile : docType ? s.resources[docType] : undefined;
  if (!ref) {
    return undefined;
  }
  return deref({ $ref: ref }, s.$defs);
}

/**
 * Resolve the schema(s) describing the value at ``path``.  Returns several
 * when the location is ambiguous (e.g. ``keywords`` items may be a string or
 * a Keyword object).
 */
export function schemasAt(
  schemaKey: string,
  docType: string | undefined,
  isProfile: boolean,
  path: YamlPath,
): any[] {
  const defs = getSchema(schemaKey).$defs;
  let current = [rootSchema(schemaKey, docType, isProfile)].filter(Boolean);
  for (const seg of path) {
    const next: any[] = [];
    for (const sch of current) {
      for (const alt of alternatives(sch, defs)) {
        if (typeof seg === 'number' || seg === '*') {
          const idx = typeof seg === 'number' ? seg : 0;
          if (Array.isArray(alt.prefixItems) && alt.prefixItems[idx]) {
            next.push(deref(alt.prefixItems[idx], defs));
          } else if (alt.items) {
            next.push(deref(alt.items, defs));
          }
        } else if (alt.properties?.[seg]) {
          next.push(deref(alt.properties[seg], defs));
        }
      }
    }
    current = next;
    if (!current.length) {
      break;
    }
  }
  return current;
}

export function typeLabel(schema: any, defs: Record<string, any>): string {
  const s = deref(schema, defs);
  if (!s) {
    return 'any';
  }
  const alts = s.anyOf ?? s.oneOf;
  if (Array.isArray(alts)) {
    return alts.map((a: any) => typeLabel(a, defs)).join(' | ');
  }
  if (s._refName) {
    return s._refName;
  }
  if (s.enum) {
    return s.enum.map((e: unknown) => JSON.stringify(e)).join(' | ');
  }
  if (s.const !== undefined) {
    return JSON.stringify(s.const);
  }
  if (s.type === 'array') {
    if (s.prefixItems) {
      return `[${s.prefixItems.map((p: any) => typeLabel(p, defs)).join(', ')}]`;
    }
    return `list[${s.items ? typeLabel(s.items, defs) : 'any'}]`;
  }
  if (s.type === 'object' && !s.properties) {
    return 'dict';
  }
  return s.type ?? 'any';
}

/** Properties allowed in an object at ``path``. */
export function propertiesAt(
  schemaKey: string,
  docType: string | undefined,
  isProfile: boolean,
  path: YamlPath,
): PropInfo[] {
  const defs = getSchema(schemaKey).$defs;
  const out = new Map<string, PropInfo>();
  for (const sch of schemasAt(schemaKey, docType, isProfile, path)) {
    for (const alt of alternatives(sch, defs)) {
      if (!alt.properties) {
        continue;
      }
      const required = new Set<string>(alt.required ?? []);
      for (const [name, p] of Object.entries<any>(alt.properties)) {
        if (out.has(name)) {
          continue;
        }
        const d = deref(p, defs);
        out.set(name, {
          name,
          schema: d,
          required: required.has(name),
          description: p.description ?? d?.description,
          typeLabel: typeLabel(p, defs),
          default: p.default,
        });
      }
    }
  }
  return [...out.values()];
}

/** Literal values allowed at ``path`` (enums, consts, booleans). */
export function enumValuesAt(
  schemaKey: string,
  docType: string | undefined,
  isProfile: boolean,
  path: YamlPath,
): unknown[] {
  const defs = getSchema(schemaKey).$defs;
  const vals: unknown[] = [];
  for (const sch of schemasAt(schemaKey, docType, isProfile, path)) {
    for (const alt of alternatives(sch, defs)) {
      if (Array.isArray(alt.enum)) {
        vals.push(...alt.enum);
      } else if (alt.const !== undefined) {
        vals.push(alt.const);
      } else if (alt.type === 'boolean') {
        vals.push(true, false);
      }
    }
  }
  return [...new Set(vals)];
}

export interface FieldDoc {
  name: string;
  typeLabel: string;
  description?: string;
  required: boolean;
  default?: unknown;
  /** Schema labels where this property exists, oldest first. */
  availableIn: string[];
  /** Schema labels where it doesn't. */
  missingIn: string[];
}

/**
 * Documentation for the property at ``path`` (last segment must be a key).
 * If the selected version has no docstring (0.1.x predates them), borrow the
 * description from the newest version that has one.
 */
export function fieldDoc(
  schemaKey: string,
  docType: string | undefined,
  isProfile: boolean,
  path: YamlPath,
): FieldDoc | undefined {
  const last = path[path.length - 1];
  if (typeof last !== 'string') {
    return undefined;
  }
  const parent = path.slice(0, -1);
  const lookup = (key: string) =>
    propertiesAt(key, docType, isProfile, parent).find((p) => p.name === last);

  const here = lookup(schemaKey);
  const availableIn: string[] = [];
  const missingIn: string[] = [];
  let description = here?.description;
  for (const key of schemaKeys()) {
    const p = lookup(key);
    (p ? availableIn : missingIn).push(schemaLabel(key));
  }
  if (!description) {
    for (const key of [...schemaKeys()].reverse()) {
      const p = lookup(key);
      if (p?.description) {
        description = p.description;
        break;
      }
    }
  }
  const base = here ?? lookup(latestSchemaKey());
  if (!base) {
    return undefined;
  }
  return {
    name: last,
    typeLabel: base.typeLabel,
    description,
    required: here?.required ?? false,
    default: base.default,
    availableIn,
    missingIn,
  };
}
