import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const bundledStyles = async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/main.jsx', import.meta.url))], bundle: true, write: false, metafile: true, outdir: 'out', jsx: 'automatic', logLevel: 'silent',
    loader: { '.png': 'empty', '.svg': 'empty' }, external: ['/assets/*', '*.md?raw'],
  });
  const css = Object.entries(result.metafile.outputs).find(([name]) => name.endsWith('.css'))[1];
  return Object.keys(css.inputs).map(file => file.split('/').slice(-1)[0]);
};

test('desktop styles keep search and jump styles ahead of the device host batch and onboarding styles after the window styles', async () => {
  const styles = await bundledStyles(), at = name => { const index = styles.indexOf(name); assert.notEqual(index, -1, name); return index; };
  for (const early of ['search-highlight.css', 'conversation-search.css', 'jump-to-latest.css', 'older-edge.css', 'search-jump.css']) assert.ok(at(early) < at('context-menu.css'), early);
  for (const late of ['onboarding.css', 'driver.css', 'user-guides.css']) assert.ok(at(late) > at('side-windows.css'), late);
});
