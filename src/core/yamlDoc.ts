// Thin wrapper over the ``yaml`` package that keeps source positions so we can
// map JSON-ish paths (``['data_model', 'bands', 0, 'nodata']``) back onto
// ranges in the text.
import {
  Document,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  type Node,
  type Pair,
} from 'yaml';

export type PathSeg = string | number;
export type YamlPath = PathSeg[];

export interface Range {
  start: number; // offset
  end: number; // offset
}

export interface ParsedDoc {
  text: string;
  doc: Document.Parsed;
  data: unknown;
  lineCounter: LineCounter;
  syntaxErrors: { message: string; range: Range }[];
}

export function parseYaml(text: string): ParsedDoc {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, {
    lineCounter,
    keepSourceTokens: true,
    // geometamaker uses PyYAML (YAML 1.1) which reads e.g. ``yes`` as a bool,
    // but it always writes quoted strings for those, so 1.2 core is close
    // enough and avoids surprising octal/sexagesimal parsing.
    version: '1.2',
    prettyErrors: false,
    uniqueKeys: true,
  });
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 1000 });
  } catch {
    data = undefined;
  }
  const syntaxErrors = doc.errors.map((e) => ({
    message: e.message.split('\n')[0],
    range: { start: e.pos[0], end: Math.max(e.pos[1], e.pos[0] + 1) },
  }));
  return { text, doc, data, lineCounter, syntaxErrors };
}

export function isGeometamakerData(data: unknown): data is Record<string, unknown> {
  // Same test geometamaker.utils.yaml_load uses.
  return (
    typeof data === 'object' &&
    data !== null &&
    !Array.isArray(data) &&
    ('geometamaker_version' in data || 'metadata_version' in data)
  );
}

function nodeRange(node: Node | null | undefined): Range | undefined {
  if (!node || !node.range) {
    return undefined;
  }
  return { start: node.range[0], end: node.range[1] };
}

function pairKeyRange(pair: Pair): Range | undefined {
  return nodeRange(pair.key as Node);
}

/** Find the Pair for ``key`` inside a map node. */
function findPair(map: unknown, key: string): Pair | undefined {
  if (!isMap(map)) {
    return undefined;
  }
  for (const item of map.items) {
    const k = isScalar(item.key) ? item.key.value : item.key;
    if (String(k) === key) {
      return item;
    }
  }
  return undefined;
}

export function getNode(pd: ParsedDoc, path: YamlPath): Node | undefined {
  let node: unknown = pd.doc.contents;
  for (const seg of path) {
    if (typeof seg === 'number') {
      if (!isSeq(node)) {
        return undefined;
      }
      node = node.items[seg];
    } else {
      const pair = findPair(node, seg);
      if (!pair) {
        return undefined;
      }
      node = pair.value;
    }
  }
  return (node as Node) ?? undefined;
}

/**
 * Best range for a diagnostic at ``path``.  For ``target: 'key'`` the range of
 * the mapping key is returned (good for "unexpected property"); otherwise the
 * value.  Falls back to the closest existing ancestor.
 */
export function rangeForPath(
  pd: ParsedDoc,
  path: YamlPath,
  target: 'key' | 'value' = 'value',
): Range {
  let node: unknown = pd.doc.contents;
  let best: Range | undefined = nodeRange(node as Node);
  let lastKeyRange: Range | undefined;
  for (let i = 0; i < path.length; i++) {
    const seg = path[i];
    const isLast = i === path.length - 1;
    if (typeof seg === 'number') {
      if (!isSeq(node) || !node.items[seg]) {
        return lastKeyRange ?? best ?? { start: 0, end: 1 };
      }
      node = node.items[seg];
      best = nodeRange(node as Node) ?? best;
      lastKeyRange = undefined;
    } else {
      const pair = findPair(node, seg);
      if (!pair) {
        return lastKeyRange ?? firstLine(pd, node) ?? best ?? { start: 0, end: 1 };
      }
      lastKeyRange = pairKeyRange(pair);
      if (isLast && target === 'key') {
        return lastKeyRange ?? best ?? { start: 0, end: 1 };
      }
      node = pair.value;
      const vr = nodeRange(node as Node);
      // An empty value (``key:``) has no useful range; use the key instead.
      best = vr && vr.end > vr.start ? vr : lastKeyRange ?? best;
    }
  }
  // Large collections make for unreadable squiggles; anchor on the key.
  if ((isMap(node) || isSeq(node)) && lastKeyRange) {
    return lastKeyRange;
  }
  return best ?? { start: 0, end: 1 };
}

/**
 * The first line of a node.  Used when pointing at something that's missing
 * from a top-level mapping, where highlighting the whole document would be
 * unhelpful.
 */
function firstLine(pd: ParsedDoc, node: unknown): Range | undefined {
  const r = nodeRange(node as Node);
  if (!r) {
    return undefined;
  }
  const nl = pd.text.indexOf('\n', r.start);
  const end = nl < 0 || nl > r.end ? r.end : nl;
  return { start: r.start, end: Math.max(end, r.start + 1) };
}

export interface PathAtOffset {
  path: YamlPath;
  /** True if the offset is on a mapping key rather than a value. */
  onKey: boolean;
  node?: Node;
}

/** Find the deepest node containing ``offset`` and return its path. */
export function pathAtOffset(pd: ParsedDoc, offset: number): PathAtOffset | undefined {
  const contains = (n: unknown) => {
    const r = nodeRange(n as Node);
    return !!r && offset >= r.start && offset <= r.end;
  };
  const walk = (node: unknown, path: YamlPath): PathAtOffset | undefined => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const keyStr = String(isScalar(pair.key) ? pair.key.value : pair.key);
        if (contains(pair.key)) {
          return { path: [...path, keyStr], onKey: true, node: pair.value as Node };
        }
        if (pair.value && contains(pair.value)) {
          return walk(pair.value, [...path, keyStr]) ?? {
            path: [...path, keyStr],
            onKey: false,
            node: pair.value as Node,
          };
        }
      }
      return undefined;
    }
    if (isSeq(node)) {
      for (let i = 0; i < node.items.length; i++) {
        if (contains(node.items[i])) {
          return walk(node.items[i], [...path, i]) ?? {
            path: [...path, i],
            onKey: false,
            node: node.items[i] as Node,
          };
        }
      }
      return undefined;
    }
    if (isScalar(node) && contains(node)) {
      return { path, onKey: false, node };
    }
    return undefined;
  };
  return walk(pd.doc.contents, []);
}

export interface StringScalar {
  path: YamlPath;
  value: string;
  /** Offset of the first character of the scalar's *content*. */
  contentStart: number;
  /** Raw source of the scalar, including quotes / block indicators. */
  source: string;
  sourceStart: number;
  type: string;
}

/** Visit every string scalar value (not keys) in the document. */
export function* stringScalars(pd: ParsedDoc): Generator<StringScalar> {
  function* walk(node: unknown, path: YamlPath): Generator<StringScalar> {
    if (isMap(node)) {
      for (const pair of node.items) {
        const keyStr = String(isScalar(pair.key) ? pair.key.value : pair.key);
        yield* walk(pair.value, [...path, keyStr]);
      }
    } else if (isSeq(node)) {
      for (let i = 0; i < node.items.length; i++) {
        yield* walk(node.items[i], [...path, i]);
      }
    } else if (isScalar(node) && typeof node.value === 'string' && node.range) {
      const [start, end] = node.range;
      yield {
        path,
        value: node.value,
        contentStart: start,
        source: pd.text.slice(start, end),
        sourceStart: start,
        type: String(node.type),
      };
    }
  }
  yield* walk(pd.doc.contents, []);
}

export function pathToString(path: YamlPath): string {
  return path
    .map((s, i) => (typeof s === 'number' ? `[${s}]` : i === 0 ? s : `.${s}`))
    .join('');
}

export function getValue(data: unknown, path: YamlPath): unknown {
  let cur: any = data;
  for (const seg of path) {
    if (cur === null || cur === undefined) {
      return undefined;
    }
    cur = cur[seg as any];
  }
  return cur;
}

export { isMap, isSeq, isScalar, isPair };
