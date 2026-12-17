// Checks that go beyond what the JSON Schema can express: pydantic model
// validators, cross-field consistency, and metadata-quality suggestions.
import { getSchema } from './versions.ts';
import type { Problem, Severity } from './validate.ts';
import {
  getValue,
  pathToString,
  rangeForPath,
  type ParsedDoc,
  type YamlPath,
} from './yamlDoc.ts';

export interface LintOptions {
  /** Top-level properties that should be filled in for good metadata. */
  recommendedFields: string[];
  /** Severity for "recommended field is empty". */
  recommendedSeverity: Severity | 'off';
  /** Warn about table fields / raster bands without descriptions. */
  describeFieldsAndBands: boolean;
}

export const DEFAULT_LINT_OPTIONS: LintOptions = {
  recommendedFields: ['title', 'description', 'keywords', 'license', 'contact', 'lineage'],
  recommendedSeverity: 'info',
  describeFieldsAndBands: true,
};

type Data = Record<string, any>;

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null || v === '') {
    return true;
  }
  if (Array.isArray(v)) {
    return v.length === 0;
  }
  if (typeof v === 'object') {
    return Object.values(v as object).every(isEmpty);
  }
  return false;
}

/** Locations of every table in the doc, for field-level checks. */
function tablePaths(data: Data): YamlPath[] {
  const out: YamlPath[] = [];
  const dm = data?.data_model;
  if (!dm || typeof dm !== 'object') {
    return out;
  }
  if (Array.isArray(dm.fields)) {
    out.push(['data_model']);
  }
  if (Array.isArray(dm.layers)) {
    dm.layers.forEach((layer: any, i: number) => {
      if (layer && Array.isArray(layer.table?.fields)) {
        out.push(['data_model', 'layers', i, 'table']);
      }
    });
  }
  return out;
}

// Numeric ranges of numpy dtypes, for checking that a nodata value can be
// represented by the band.  Floats are left out since nearly anything fits.
const INT_RANGES: Record<string, [number, number]> = {
  int8: [-128, 127],
  uint8: [0, 255],
  int16: [-32768, 32767],
  uint16: [0, 65535],
  int32: [-2147483648, 2147483647],
  uint32: [0, 4294967295],
  int64: [-(2 ** 63), 2 ** 63 - 1],
  uint64: [0, 2 ** 64 - 1],
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOI_RE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)?10\.\d{4,9}\/\S+$/i;
const URL_RE = /^(?:https?|ftp|s3|gs):\/\/\S+$/i;

export function lintDoc(
  pd: ParsedDoc,
  schemaKey: string,
  opts: LintOptions = DEFAULT_LINT_OPTIONS,
  extra: { isProfileFile?: boolean } = {},
): Problem[] {
  const data = pd.data as Data;
  const out: Problem[] = [];
  const push = (
    path: YamlPath,
    message: string,
    severity: Severity,
    code: string,
    target: 'key' | 'value' = 'value',
    pdata?: Record<string, unknown>,
  ) => {
    out.push({ path, message, severity, code, range: rangeForPath(pd, path, target), data: pdata });
  };
  if (!data || typeof data !== 'object') {
    return out;
  }
  const defs = getSchema(schemaKey).$defs;

  // --- contact & license (shared by profiles and resources) ---
  const email = data.contact?.email;
  if (typeof email === 'string' && email && !EMAIL_RE.test(email)) {
    push(['contact', 'email'], `'${email}' does not look like an email address`, 'warning', 'bad-email');
  }
  const licPath = data.license?.path;
  if (typeof licPath === 'string' && licPath && !URL_RE.test(licPath)) {
    push(['license', 'path'], 'license.path should be a URL describing the license', 'info', 'bad-url');
  }

  if (extra.isProfileFile) {
    return out;
  }

  // --- pydantic model validators that JSON Schema can't express ---
  const crs = data.spatial?.crs;
  if (defs.CoordinateReferenceSystem && crs && typeof crs === 'object' && !Array.isArray(crs)) {
    if (!crs.epsg && !crs.wkt) {
      push(['spatial', 'crs'], 'One of epsg or wkt must have a valid value', 'error', 'crs-epsg-or-wkt', 'key');
    }
  }

  // --- spatial sanity ---
  const bb = data.spatial?.bounding_box;
  if (bb && typeof bb === 'object') {
    const { xmin, ymin, xmax, ymax } = bb;
    if ([xmin, xmax].every((v) => typeof v === 'number') && xmin > xmax) {
      push(['spatial', 'bounding_box'], `xmin (${xmin}) is greater than xmax (${xmax})`, 'warning', 'bbox-order', 'key', { swap: 'x' });
    }
    if ([ymin, ymax].every((v) => typeof v === 'number') && ymin > ymax) {
      push(['spatial', 'bounding_box'], `ymin (${ymin}) is greater than ymax (${ymax})`, 'warning', 'bbox-order', 'key', { swap: 'y' });
    }
    const units = String(
      (typeof crs === 'object' && crs?.units) || data.spatial?.crs_units || '',
    ).toLowerCase();
    const epsg = typeof crs === 'object' ? crs?.epsg : String(crs ?? '').split(':').pop();
    const geographic = units.startsWith('degree') || String(epsg) === '4326';
    if (geographic) {
      for (const [k, lim] of [['xmin', 180], ['xmax', 180], ['ymin', 90], ['ymax', 90]] as const) {
        if (typeof bb[k] === 'number' && Math.abs(bb[k]) > lim) {
          push(['spatial', 'bounding_box', k], `${k} = ${bb[k]} is outside ±${lim}, which is suspicious for a geographic CRS`, 'warning', 'bbox-range');
        }
      }
    }
  }

  // --- keywords ---
  if (Array.isArray(data.keywords)) {
    const exact = new Set<string>();
    const folded = new Map<string, string>();
    data.keywords.forEach((kw: any, i: number) => {
      // Keyword objects compare equal in pydantic only if every attribute
      // matches, so only plain strings (and identical objects) collapse.
      const name = typeof kw === 'string' ? kw : kw?.name;
      if (typeof name !== 'string') {
        return;
      }
      const ident = typeof kw === 'string' ? `s:${kw}` : `o:${JSON.stringify(kw)}`;
      if (exact.has(ident)) {
        push(['keywords', i], `Duplicate keyword '${name}' (keywords are a set, so geometamaker will drop this one)`, 'warning', 'duplicate-keyword');
      } else if (folded.has(name.trim().toLowerCase())) {
        push(['keywords', i], `Keyword '${name}' differs from '${folded.get(name.trim().toLowerCase())}' only in case or whitespace`, 'info', 'similar-keyword');
      }
      exact.add(ident);
      if (!folded.has(name.trim().toLowerCase())) {
        folded.set(name.trim().toLowerCase(), name);
      }
      if (typeof kw === 'object' && typeof kw?.url === 'string' && kw.url && !URL_RE.test(kw.url)) {
        push(['keywords', i, 'url'], 'Keyword url should be a URL', 'info', 'bad-url');
      }
    });
  }

  // --- identifiers & links ---
  if (typeof data.doi === 'string' && data.doi && !DOI_RE.test(data.doi.trim())) {
    push(['doi'], `'${data.doi}' does not look like a DOI (e.g. 10.5281/zenodo.1234567)`, 'warning', 'bad-doi');
  }
  if (typeof data.url === 'string' && data.url && !URL_RE.test(data.url)) {
    push(['url'], 'url should be a full URL (https://...)', 'info', 'bad-url');
  }

  // --- tables ---
  for (const tp of tablePaths(data)) {
    const table = getValue(data, tp) as Data;
    const fields: any[] = table.fields;
    const names = new Map<string, number>();
    fields.forEach((f, i) => {
      if (f && typeof f.name === 'string') {
        if (names.has(f.name)) {
          push([...tp, 'fields', i, 'name'], `Duplicate field name '${f.name}'`, 'warning', 'duplicate-field');
        }
        names.set(f.name, i);
      }
    });
    if (Array.isArray(table.primaryKey)) {
      table.primaryKey.forEach((k: unknown, i: number) => {
        if (typeof k === 'string' && !names.has(k)) {
          push([...tp, 'primaryKey', i], `primaryKey '${k}' is not one of the fields in this table`, 'warning', 'unknown-key-field');
        }
      });
    }
    if (opts.describeFieldsAndBands) {
      const undescribed = fields.filter((f) => f && !f.description && !f.title);
      if (undescribed.length) {
        push([...tp, 'fields'], `${undescribed.length} of ${fields.length} fields have no title or description: ${undescribed.slice(0, 5).map((f) => f.name).join(', ')}${undescribed.length > 5 ? ', ...' : ''}`, 'info', 'undescribed-fields', 'key');
      }
    }
  }

  // --- raster bands ---
  const bands = data.data_model?.bands;
  if (Array.isArray(bands)) {
    const undescribed: number[] = [];
    bands.forEach((b: any, i: number) => {
      if (!b || typeof b !== 'object') {
        return;
      }
      if (typeof b.index === 'number' && b.index !== i + 1) {
        push(['data_model', 'bands', i, 'index'], `Band index ${b.index} at position ${i + 1}; GDAL band indices start at 1 and are usually listed in order`, 'info', 'band-index');
      }
      const range = INT_RANGES[String(b.numpy_type)];
      if (range && typeof b.nodata === 'number') {
        if (!Number.isInteger(b.nodata)) {
          push(['data_model', 'bands', i, 'nodata'], `nodata ${b.nodata} is not an integer, but the band type is ${b.numpy_type}`, 'warning', 'nodata-type');
        } else if (b.nodata < range[0] || b.nodata > range[1]) {
          push(['data_model', 'bands', i, 'nodata'], `nodata ${b.nodata} is outside the range of ${b.numpy_type} [${range[0]}, ${range[1]}]`, 'warning', 'nodata-range');
        }
      }
      if (!b.description && !b.title) {
        undescribed.push(b.index ?? i + 1);
      }
    });
    if (opts.describeFieldsAndBands && undescribed.length) {
      push(['data_model', 'bands'], `Band(s) ${undescribed.join(', ')} have no title or description`, 'info', 'undescribed-bands', 'key');
    }
    const px = data.data_model?.pixel_size;
    if (Array.isArray(px) && px.some((v) => v === 0)) {
      push(['data_model', 'pixel_size'], 'pixel_size should not contain 0', 'warning', 'pixel-size');
    }
  }

  // --- recommended fields ---
  if (opts.recommendedSeverity !== 'off') {
    for (const key of opts.recommendedFields) {
      if (isEmpty(data[key])) {
        push([key], `Recommended: '${key}' is empty`, opts.recommendedSeverity, 'recommended', 'key', { key });
      }
    }
  }

  return out;
}

export interface Completeness {
  filled: number;
  total: number;
  missing: string[];
}

export function completeness(data: unknown, recommended: string[]): Completeness {
  const d = (data ?? {}) as Data;
  const missing = recommended.filter((k) => isEmpty(d[k]));
  return { filled: recommended.length - missing.length, total: recommended.length, missing };
}

export { pathToString };
