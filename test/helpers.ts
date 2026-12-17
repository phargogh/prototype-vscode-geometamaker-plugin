import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpellChecker, parseWordList } from '../src/core/spell.ts';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

let checker: ReturnType<typeof createSpellChecker> | undefined;
export function spellChecker() {
  checker ??= createSpellChecker(
    readFileSync(join(ROOT, 'node_modules/dictionary-en/index.aff')),
    readFileSync(join(ROOT, 'node_modules/dictionary-en/index.dic')),
    parseWordList(read('dictionaries/geospatial.txt')),
  );
  return checker;
}
