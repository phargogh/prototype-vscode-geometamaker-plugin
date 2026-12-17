// Figure out where the cursor is, structurally, while the user is typing.
// The document is usually incomplete at that moment, so rather than parsing
// it as-is we splice a marker in at the cursor (as a key or as a value) and
// look for the marker in the parsed result.
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type { YamlPath } from './yamlDoc.ts';

const MARK = '__gmm_cursor__';

export interface CompletionContext {
  mode: 'key' | 'value';
  /** Path of the containing object (key mode) or of the value (value mode). */
  path: YamlPath;
  /** Text already typed for the current token. */
  prefix: string;
  /** Keys already present in the containing object (key mode). */
  existingKeys: string[];
}

function findMarker(node: unknown, path: YamlPath): { path: YamlPath; onKey: boolean; siblings: string[] } | undefined {
  if (isMap(node)) {
    const keys = node.items.map((p) => String(isScalar(p.key) ? p.key.value : p.key));
    for (const pair of node.items) {
      const k = String(isScalar(pair.key) ? pair.key.value : pair.key);
      if (k.includes(MARK)) {
        return { path, onKey: true, siblings: keys.filter((x) => x !== k) };
      }
      const r = findMarker(pair.value, [...path, k]);
      if (r) {
        return r;
      }
    }
  } else if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i++) {
      const r = findMarker(node.items[i], [...path, i]);
      if (r) {
        return r;
      }
    }
  } else if (isScalar(node) && typeof node.value === 'string' && node.value.includes(MARK)) {
    return { path, onKey: false, siblings: [] };
  }
  return undefined;
}

export function completionContext(text: string, line: number, character: number): CompletionContext | undefined {
  const lines = text.split(/\r?\n/);
  const current = lines[line] ?? '';
  const before = current.slice(0, character);

  // Comments: no completion.
  if (/^\s*#/.test(before)) {
    return undefined;
  }

  const valueMatch = /^(\s*(?:-\s+)?)([^\s:#][^:#]*?):\s+(.*)$/.exec(before);
  let mode: 'key' | 'value';
  let prefix: string;
  let replaced: string;
  if (valueMatch) {
    mode = 'value';
    prefix = valueMatch[3].replace(/^['"]/, '');
    replaced = `${valueMatch[1]}${valueMatch[2]}: ${MARK}`;
  } else {
    const keyMatch = /^(\s*(?:-\s+)*)([\w-]*)$/.exec(before);
    if (!keyMatch) {
      // e.g. a list item value ``- foo`` where the item is a scalar
      const itemMatch = /^(\s*-\s+)(.*)$/.exec(before);
      if (!itemMatch) {
        return undefined;
      }
      mode = 'value';
      prefix = itemMatch[2];
      replaced = `${itemMatch[1]}${MARK}`;
    } else {
      mode = 'key';
      prefix = keyMatch[2];
      replaced = `${keyMatch[1]}${prefix}${MARK}: x`;
    }
  }

  const patched = [...lines.slice(0, line), replaced, ...lines.slice(line + 1)].join('\n');
  const doc = parseDocument(patched, { version: '1.2' });
  let found = findMarker(doc.contents, []);

  if (!found && mode === 'key') {
    // ``- `` followed by a marker key may parse as a scalar item if the
    // line was otherwise empty; treat it as a value position.
    return undefined;
  }
  if (!found) {
    return undefined;
  }
  if (found.onKey) {
    return { mode: 'key', path: found.path, prefix, existingKeys: found.siblings };
  }
  return { mode: 'value', path: found.path, prefix, existingKeys: [] };
}
