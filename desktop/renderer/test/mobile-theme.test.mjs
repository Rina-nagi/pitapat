import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { migratedStyles, checkStyles } from './theme-contract.mjs';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const theme = read('../src/theme.css');
const entry = read('../mobile/main.jsx');
const styles = migratedStyles.filter(entry => entry.mobileEntry);
const rule = (css, selector) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selectors]) => selectors.split(',').map(value => value.trim()).includes(selector)).map(([, , body]) => body).join(';');

test('desktop and mobile share one typography and color recipe without importing desktop layout', () => {
  assert.ok(read('../src/style.css').startsWith("@import './theme.css';"));
  assert.match(entry, /import '\.\.\/src\/theme\.css'/);
  assert.doesNotMatch(entry, /src\/style\.css/);
  assert.equal((theme.match(/@font-face/g) || []).length, 2);
  for (const name of ['Cormorant-Light.ttf', 'Allura-Regular.ttf']) assert.ok(theme.includes(`/assets/${name}`));
  assert.match(theme, /--functional-font:\s*var\(--ui\);/);
  assert.match(theme, /--script:\s*var\(--functional-font\);/);
  assert.match(theme, /--section-font:\s*var\(--functional-font\);/);
  assert.match(theme, /--name-font:Cormorant,serif/);
  assert.equal(styles.length, 9);
  assert.deepEqual(checkStyles(styles), []);
  const file = 'mobile/mobile-board.css';
  assert.ok(!migratedStyles.some(style => style.file === file));
  assert.ok(checkStyles(styles, name => read(`../${name}`) + (name === file ? '\n.probe{color:#123456}' : '')).some(issue => issue.startsWith(`${file}:`) && issue.includes('.probe color:#123456')));
  for (const style of styles) {
    const relative = posix.relative('mobile', style.file);
    assert.ok(entry.includes(`import '${relative.startsWith('.') ? '' : './'}${relative}'`));
    assert.doesNotMatch(read(`../${style.file}`), /@font-face|Cormorant|Homework|Allura|https?:/i);
  }
});

test('mobile chat focus removes the inner ring without removing button focus or the input frame border', () => {
  const css = read('../mobile/mobile-conversation.css'), shell = read('../mobile/mobile.css');
  for (const selector of ['.mobile-composer textarea:focus', '.mobile-composer textarea:focus-visible']) {
    assert.match(rule(css, selector), /outline:\s*none\s*;/); assert.match(rule(css, selector), /box-shadow:\s*none\s*;/);
  }

  assert.match(rule(css, '.mobile-input-frame:focus-within'), /border-color:\s*var\(--ink-accent\)/);
  assert.match(rule(shell, 'button:focus-visible'), /outline:\s*none/);
  assert.match(rule(shell, 'button:focus-visible'), /box-shadow:\s*var\(--focus-inset\)/);
});

test('mobile segment hit targets stay at least 44 while the selected pill is inset', () => {
  const css = read('../mobile/mobile.css'), button = rule(css, '.mobile-nav .ui-segmented > button.ui-button');
  for (const dimension of ['height', 'width']) assert.match(button, new RegExp(`min-${dimension}:\\s*var\\(--control-touch-size\\)`));
  assert.match(theme, /--control-touch-size:\s*44px;/);

});

test('mobile editable controls use at least 16px without shrinking transforms and touch focus is distinct from keyboard focus', () => {
  const shell = read('../mobile/mobile.css'), conversation = read('../mobile/mobile-conversation.css');
  assert.match(rule(read('../src/typography.css'), '.mobile-composer textarea'), /font:var\(--font-input\)\/var\(--line-input\) var\(--ui\)/);
  assert.ok(shell.includes(':root :is(.mobile-shell, .mobile-welcome) :is(input:not([type=checkbox]):not([type=radio]), textarea, select) { font-size: max(16px, 1em); }'));
  assert.doesNotMatch(conversation, /transform:\s*scale/);
  assert.ok(shell.includes(':root[data-mobile-input=pointer] :is(button, input, textarea, summary, a, select, [tabindex]):focus { outline: none; }'));
  assert.match(rule(shell, 'button:focus-visible'), /outline:\s*none/);
  assert.match(rule(shell, 'button:focus-visible'), /box-shadow:\s*var\(--focus-inset\)/);
});

test('mobile status selectors keep their flow and actions retain captions', () => {
  const controls = read('../mobile/mobile-controls.css'), icons = read('../src/icon-button.css');
  assert.doesNotMatch(rule(controls, '.mobile-model-controls .choice-trigger'), /border:/);
  assert.match(rule(controls, '.mobile-model-controls'), /display:\s*flex/);
  assert.match(rule(controls, '.mobile-model-controls .choice-selector'), /position:\s*static/);
  assert.match(rule(controls, '.mobile-model-controls .choice-trigger span'), /max-width:\s*none/);
  const popover = rule(controls, '.mobile-model-controls .choice-selector .choice-popover');
  assert.match(popover, /bottom:\s*auto/); assert.match(popover, /width:\s*auto/);

  assert.doesNotMatch(icons, /data-variant=bordered/);
  assert.doesNotMatch(read('../src/MobileIconButton.jsx'), /bordered/);
  assert.match(read('../src/useAgentControls.jsx'), /caption=\{caption\('新建'\)\}/);
});

test('mobile keeps safe-area bounds, readable input sizes and explicit touch targets', () => {
  const shell = read('../mobile/mobile.css');
  for (const edge of ['top', 'right', 'bottom', 'left']) assert.ok(shell.includes(`env(safe-area-inset-${edge})`));
  assert.match(shell, /min-height: var\(--control-touch-size\)/);
  assert.match(shell, /min-width: var\(--control-touch-size\)/);
  assert.match(theme, /--control-touch-size:\s*44px;/);

  assert.match(shell, /prefers-reduced-motion/);
  assert.match(rule(read('../src/dialog.css'), '.ui-dialog'), /max-height:calc\(100dvh - var\(--dialog-viewport-gap\)\)/);

});
