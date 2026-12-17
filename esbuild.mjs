// Bundles the extension into dist/extension.js and copies the Hunspell
// dictionary next to it.  The dictionary lives in node_modules (the
// dictionary-en package) so it isn't duplicated in the repo.
import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';

const watch = process.argv.includes('--watch');

mkdirSync('dist/dictionaries', { recursive: true });
copyFileSync('node_modules/dictionary-en/index.aff', 'dist/dictionaries/en_US.aff');
copyFileSync('node_modules/dictionary-en/index.dic', 'dist/dictionaries/en_US.dic');
copyFileSync('node_modules/dictionary-en/license', 'dist/dictionaries/en_US.LICENSE');

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  logLevel: 'info',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
