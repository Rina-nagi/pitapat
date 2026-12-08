import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveTerminalOptions } from '../src/terminalTheme.js';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const LITERAL_COLOR = /#[0-9a-f]{3,8}\b/i;
const LITERAL_METRIC = /(?:fontSize|lineHeight)\s*:\s*[\d.]/;
const findLiteral = source => LITERAL_COLOR.test(source) || LITERAL_METRIC.test(source);

const themeValues = () => {
  const values = {};
  // 同名变量桌面 :root 在前、手机覆写在后；xterm 只在桌面，取第一份。
  for (const match of read('src/theme.css').matchAll(/(--[\w-]+):\s*([^;]+);/g)) if (!(match[1] in values)) values[match[1]] = match[2].trim();
  return values;
};

test('terminal view sources carry no literal colors or font metrics of their own', () => {
  for (const file of ['src/terminalView.js', 'src/terminalTheme.js']) assert.ok(!findLiteral(read(file)), `${file} carries a literal color or font metric`);
});

test('the literal guard fires on a written-back font size or hex color', () => {
  assert.ok(findLiteral(read('src/terminalView.js') + '\nconst fallback = { fontSize: 13 };'));
  assert.ok(findLiteral(read('src/terminalTheme.js') + '\nconst fallback = { red: \'#b04d5b\' };'));
  assert.ok(findLiteral(read('src/terminalTheme.js') + '\nconst fallback = { lineHeight: 1.5 };'));
});

test('resolveTerminalOptions reads every terminal value from the real theme.css', () => {
  const values = themeValues();
  const options = resolveTerminalOptions(name => values[name], 16);

  assert.equal(options.fontFamily, values['--mono']);
  assert.ok(!('lineHeight' in options), 'xterm keeps its own natural line height (C-001)');
  assert.equal(options.theme.background, values['--canvas']);
  assert.equal(options.theme.cursorAccent, values['--canvas']);
  assert.equal(options.theme.red, values['--term-red']);
  assert.equal(options.theme.brightCyan, values['--term-bright-cyan']);
  assert.equal(Object.keys(options.theme).length, 21);
});

test('a missing terminal variable fails loudly and names what is missing', () => {
  const values = themeValues();
  delete values['--term-bright-cyan'];
  assert.throws(() => resolveTerminalOptions(name => values[name], 16), /--term-bright-cyan/);
  delete values['--term-fg'];
  assert.throws(() => resolveTerminalOptions(name => values[name], 16), /--term-fg/);
  const noFont = themeValues();
  delete noFont['--font-code'];
  assert.throws(() => resolveTerminalOptions(name => noFont[name], 16), /--font-code/);
});