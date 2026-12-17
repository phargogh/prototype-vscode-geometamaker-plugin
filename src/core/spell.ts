// Spellchecking for the free-text parts of a metadata document.  Only values
// of prose-like keys are checked (title, description, lineage...), not
// identifiers, paths, field names or GDAL metadata.
import nspellModule from 'nspell';
import { stringScalars, type ParsedDoc, type YamlPath } from './yamlDoc.ts';

const nspell: any = (nspellModule as any).default ?? nspellModule;

export const DEFAULT_SPELLCHECK_KEYS = [
  'title',
  'description',
  'purpose',
  'lineage',
  'citation',
  'position_name',
  'keywords',
  'placenames',
  'aliases',
];

export interface Misspelling {
  word: string;
  start: number; // offset in the document
  end: number;
  path: YamlPath;
}

export interface SpellChecker {
  correct(word: string): boolean;
  suggest(word: string): string[];
  add(word: string): void;
}

export function createSpellChecker(
  aff: string | Uint8Array,
  dic: string | Uint8Array,
  extraWords: Iterable<string> = [],
): SpellChecker {
  const sp = nspell(aff, dic);
  for (const w of extraWords) {
    const t = w.trim();
    if (t && !t.startsWith('#')) {
      sp.add(t);
    }
  }
  return {
    correct: (w) => sp.correct(w),
    suggest: (w) => sp.suggest(w),
    add: (w) => {
      sp.add(w);
    },
  };
}

/** Load a plain word list (one word per line, ``#`` comments). */
export function parseWordList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/**
 * Decide whether a string scalar at ``path`` is prose we should check.  A
 * value is checked if its own key is in ``keys``, or if it's an item of a
 * list whose key is in ``keys`` (``keywords: [..]``), or the ``name`` of a
 * keyword object.  Values under ``gdal_metadata`` and raster attribute table
 * rows are never checked since those come from the data, not the author.
 */
export function shouldCheck(path: YamlPath, keys: Set<string>): boolean {
  if (path.some((p) => p === 'gdal_metadata' || p === 'rows' || p === 'raster_attribute_table')) {
    return false;
  }
  const last = path[path.length - 1];
  if (typeof last === 'string') {
    if (keys.has(last)) {
      return true;
    }
    // keywords: [{name: ...}]
    if (last === 'name' && path.length >= 3 && path[path.length - 3] === 'keywords') {
      return keys.has('keywords');
    }
    return false;
  }
  // list item: look at the key owning the list
  const owner = path[path.length - 2];
  return typeof owner === 'string' && keys.has(owner);
}

// Spans we never spellcheck inside prose.
const SKIP_SPANS: RegExp[] = [
  /\b(?:https?|ftp|s3|gs|file):\/\/\S+/gi, // URLs
  /\bwww\.\S+/gi,
  /[^\s@]+@[^\s@]+\.[^\s@]+/g, // emails
  /\b10\.\d{4,9}\/\S+/g, // DOIs
  /`[^`]*`/g, // inline code
  /\S*[\\/]\S*/g, // paths like data/foo.tif or C:\data
  /\bEPSG:\d+\b/gi,
];

const WORD_RE = /[\p{L}][\p{L}\p{M}'’]*[\p{L}\p{M}]|[\p{L}]/gu;

function shouldSkipWord(word: string, minLength: number): boolean {
  if (word.length < minLength) {
    return true;
  }
  // ALLCAPS acronyms (DEM, NDVI, GDAL)
  if (word.length <= 8 && word === word.toUpperCase()) {
    return true;
  }
  // camelCase / PascalCase identifiers (missingValues, GeoTIFF)
  if (/[a-z][A-Z]/.test(word)) {
    return true;
  }
  return false;
}

/** Find misspelled words in a piece of prose, offsets relative to ``text``. */
export function checkText(
  text: string,
  checker: SpellChecker,
  opts: { minLength?: number; ignore?: Set<string> } = {},
): { word: string; start: number; end: number }[] {
  const minLength = opts.minLength ?? 3;
  const masked = SKIP_SPANS.reduce(
    (acc, re) => acc.replace(re, (m) => ' '.repeat(m.length)),
    text,
  );
  const out: { word: string; start: number; end: number }[] = [];
  for (const m of masked.matchAll(WORD_RE)) {
    // Words glued to digits or underscores are identifiers (field_12, b1).
    const before = masked[m.index! - 1] ?? ' ';
    const after = masked[m.index! + m[0].length] ?? ' ';
    if (/[\d_]/.test(before) || /[\d_]/.test(after)) {
      continue;
    }
    let word = m[0].replace(/’/g, "'");
    // trailing possessive / quote
    word = word.replace(/'+$/, '');
    if (shouldSkipWord(word, minLength)) {
      continue;
    }
    if (opts.ignore?.has(word.toLowerCase())) {
      continue;
    }
    if (checker.correct(word)) {
      continue;
    }
    // Allow the possessive of a correct word (nspell's en dictionary
    // doesn't always include it).
    if (/'s$/i.test(word) && checker.correct(word.slice(0, -2))) {
      continue;
    }
    out.push({ word, start: m.index!, end: m.index! + word.length });
  }
  return out;
}

/**
 * Map an offset within a scalar's parsed value to an offset in the source.
 * For plain and quoted single-line scalars the value is a contiguous slice of
 * the source, so we can find it directly.  For block and folded scalars we
 * search for each word in the source, starting after the previous hit.
 */
function locateInSource(source: string, word: string, fromIdx: number): number {
  // Match whole words only so that "ther" doesn't hit the start of "there".
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\p{L}\\p{M}])${escaped}(?![\\p{L}\\p{M}])`, 'gu');
  re.lastIndex = fromIdx;
  const m = re.exec(source);
  if (m) {
    return m.index;
  }
  // A multi-line plain/quoted scalar may have folded the word's line break,
  // but words themselves never span lines, so a miss means escaping changed
  // the text (e.g. "\u00e9").  Give up on locating this one.
  return -1;
}

export function spellcheckDoc(
  pd: ParsedDoc,
  checker: SpellChecker,
  opts: { keys?: string[]; ignore?: Set<string>; minLength?: number } = {},
): Misspelling[] {
  const keys = new Set(opts.keys ?? DEFAULT_SPELLCHECK_KEYS);
  const out: Misspelling[] = [];
  for (const sc of stringScalars(pd)) {
    if (!shouldCheck(sc.path, keys)) {
      continue;
    }
    const hits = checkText(sc.value, checker, opts);
    let cursor = 0;
    for (const h of hits) {
      const idx = locateInSource(sc.source, h.word, cursor);
      if (idx < 0) {
        continue;
      }
      cursor = idx + h.word.length;
      out.push({
        word: h.word,
        start: sc.sourceStart + idx,
        end: sc.sourceStart + idx + h.word.length,
        path: sc.path,
      });
    }
  }
  return out;
}
