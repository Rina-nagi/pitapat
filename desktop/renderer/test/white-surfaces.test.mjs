import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('file icons explicitly use light weights without changing refresh semantics', () => {
  const grid = read('src/FileGrid.jsx') + read('src/FileThumbnail.jsx'), browser = read('src/FileBrowser.jsx'), tab = read('src/FileTabContent.jsx');
  assert.doesNotMatch(grid, /weight="(?:fill|duotone)"/);
  for (const tag of ['FileImageIcon', 'Glyph', 'LockSimpleIcon', 'PlusIcon']) assert.match(grid, new RegExp(`<${tag}\\b[^>]*weight="light"`));
  assert.equal((browser.match(/<(?:CaretLeftIcon|CaretRightIcon|ArrowClockwiseIcon)\b[^>]*weight="light"/g) || []).length, 4);
  assert.match(tab, /<Tooltip text="重新读取"><IconButton aria-label="重新读取文件" onClick=\{onRefresh\}><Icon name="forge" size=\{14\} \/>/);
});
test('disabled controls keep their theme roles', () => {

  assert.match(read('src/field.css'), /:disabled\{background:var\(--surface-subtle\)/);
  assert.match(read('src/composer.css'), /\.composer-send:disabled, button\.ui-icon-button\.composer-send:disabled\{background:var\(--surface-send-disabled\)/);
});
test('mobile installation metadata parses and opts into safe-area coverage', () => {
  JSON.parse(read('mobile/manifest.webmanifest'));

  assert.match(read('mobile/index.html'), /viewport-fit=cover/);
});
