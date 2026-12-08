import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cssRules } from './theme-contract.mjs';

const theme = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
const luminance = hex => {
  const digits = hex.length === 3 ? [...hex].map(char => char + char).join('') : hex;
  const channels = digits.match(/../g).map(value => parseInt(value, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
};
function contrasts(css) {
  const declarations = cssRules(css).flatMap(rule => rule.declarations);
  const inks = declarations.filter(({ property }) => /^--(?:ink(?:-.*)?|.*-ink)$/.test(property) && !property.startsWith('--shadow-'));
  assert.ok(inks.length && ['--ink', '--ink-soft', '--ink-muted'].every(name => inks.some(({ property }) => property === name)), 'theme.css 扫法读坏：文字色为空或缺少基础文字色');
  const color = ({ property, value }) => {
    const hex = value.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/!\s*important\s*$/i, '').trim().match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
    assert.ok(hex, `theme.css ${property} 不是 hex：需要不透明的三位或六位 hex`);
    return luminance(hex[1]);
  };
  const surfaces = ['canvas', 'surface'].map(name => {
    const matches = declarations.filter(({ property }) => property === `--${name}`);
    assert.equal(matches.length, 1, `theme.css --${name} must have one opaque color`);
    return { name, value: color(matches[0]) };
  });
  return inks.flatMap(declaration => {
    const value = color(declaration);
    return surfaces.map(surface => ({ ink: declaration.property.slice(2), surface: surface.name, ratio: (Math.max(value, surface.value) + .05) / (Math.min(value, surface.value) + .05) }));
  });
}

test('every theme text color declaration contrasts at least 4.5:1 against canvas and card', () => {
  for (const pair of contrasts(theme)) {
    assert.ok(pair.ratio >= 4.5, `${pair.ink}/${pair.surface}: ${pair.ratio.toFixed(2)} < 4.5`);
    console.log(`contrast ${pair.ink}/${pair.surface}: ${pair.ratio.toFixed(2)}:1`);
  }
});

test('theme text contrast scans nested declarations and rejects unreadable input without treating comments or shadows as text', () => {
  const nested = theme + '\n/* --ink-comment: var(--ink); */\n@media (min-width: 1px) { .sample { --ink-sample: #222 /* opaque */ !important; --sample-ink: #222; --ink-muted: #222; --shadow-sample-ink: #00000033; content: "--ink-string: var(--ink);"; } }';
  const pairs = contrasts(nested);
  for (const ink of ['ink-sample', 'sample-ink']) {
    assert.deepEqual(pairs.filter(pair => pair.ink === ink).map(pair => pair.surface), ['canvas', 'surface']);
  }
  assert.equal(pairs.filter(pair => pair.ink === 'ink-muted').length, 4);
  assert.ok(pairs.every(pair => pair.ratio >= 4.5));
  assert.ok(pairs.every(pair => !['ink-comment', 'ink-string', 'shadow-sample-ink'].includes(pair.ink)));
  for (const name of ['ink-sample', 'sample-ink']) {
    const failures = contrasts(theme + `\n@supports (display: grid) { .sample { --${name}: #bbbbbb; } }`).filter(pair => pair.ratio < 4.5);
    assert.deepEqual(failures.map(pair => [pair.ink, pair.surface]), [[name, 'canvas'], [name, 'surface']]);
  }
  for (const value of ['var(--ink)', '#abc8', '#11223344', 'rgb(0 0 0)']) {
    assert.throws(() => contrasts(theme.replace(/--ink-hint:\s*#[0-9a-f]+;/i, `--ink-hint: ${value};`)), /--ink-hint 不是 hex/);
  }
  assert.throws(() => contrasts(':root { --canvas: #fff; --surface: #fff; }'), /扫法读坏/);
  for (const name of ['ink', 'ink-soft', 'ink-muted']) {
    assert.throws(() => contrasts(theme.replace(new RegExp(`--${name}:\\s*#[0-9a-f]+;`, 'i'), '')), /扫法读坏/);
  }
  for (const name of ['canvas', 'surface']) {
    assert.throws(() => contrasts(theme.replace(new RegExp(`--${name}:\\s*#[0-9a-f]+;`, 'i'), '')), new RegExp(`--${name} must have one opaque color`));
  }
});

test('theme text contrast decodes CSS declaration names and preserves custom property case', async t => {
  for (const [property, ink] of [
    [String.raw`--\69 nk-sample`, 'ink-sample'],
    [String.raw`--\000069nk-sample`, 'ink-sample'],
    [String.raw`--\ink-sample`, 'ink-sample'],
    [String.raw`--sample-\69 nk`, 'sample-ink'],
    ['--ink-Sample', 'ink-Sample'],
  ]) await t.test(property, () => {
    const failures = contrasts(theme + `\n.sample { ${property}: #bbb; }`).filter(pair => pair.ratio < 4.5);
    assert.deepEqual(failures.map(({ ink, surface, ratio }) => [ink, surface, ratio.toFixed(2)]), [[ink, 'canvas', '1.92'], [ink, 'surface', '1.92']]);
  });
  for (const [name, escaped] of [['canvas', String.raw`--\63 anvas`], ['surface', String.raw`--\73 urface`]]) await t.test(name, () => {
    const capitalized = name[0].toUpperCase() + name.slice(1);
    assert.throws(() => contrasts(theme.replace(`--${name}:`, `--${capitalized}:`)), new RegExp(`--${name} must have one opaque color`));
    assert.deepEqual(contrasts(theme.replace(`--${name}:`, `${escaped}:`)), contrasts(theme));
  });
  for (const name of ['ink', 'ink-soft', 'ink-muted']) await t.test(name, () => {
    assert.throws(() => contrasts(theme.replace(`--${name}:`, `--I${name.slice(1)}:`)), /扫法读坏/);
  });
  await t.test('distinct capitalized properties and escaped shadows stay outside the text contract', () => {
    assert.deepEqual(contrasts(theme + String.raw` .sample { --Canvas: #bbb; --Ink-sample: var(--ink); --shadow-sample-\69 nk: #00000033; }`), contrasts(theme));
  });
  await t.test('escaped and plain declarations with the same name are both checked', () => {
    const failures = contrasts(theme + String.raw` .sample { --\69 nk-sample: #bbb; --ink-sample: #bbb; }`).filter(pair => pair.ratio < 4.5);
    assert.deepEqual(failures.map(({ ink, surface }) => [ink, surface]), [['ink-sample', 'canvas'], ['ink-sample', 'surface'], ['ink-sample', 'canvas'], ['ink-sample', 'surface']]);
  });
});

test('lavender surfaces share one tint and keep dark foreground legible', () => {

  for (const token of ['surface-code', 'surface-tabs', 'rose', 'surface-send-disabled']) assert.match(theme, new RegExp(`--${token}:\\s*var\\(--surface-tint\\);`));
  assert.match(theme, /--on-accent:\s*var\(--ink\);/);
  const tint = luminance(theme.match(/--accent-tint:\s*#([0-9a-f]+);/)[1]);
  const ink = luminance(theme.match(/--ink:\s*#([0-9a-f]+);/)[1]);
  assert.ok((tint + .05) / (ink + .05) >= 4.5, 'solid lavender button foreground contrast');
});

test('shared danger, helper and warning surfaces keep text contrast at least 4.5:1', () => {
  for (const [foreground, background] of [['danger-ink', 'danger-surface'], ['ink-muted', 'surface-subtle'], ['warning-ink', 'surface']]) {
    const colors = [foreground, background].map(token => luminance(theme.match(new RegExp(`--${token}:\\s*#([0-9a-f]+);`))[1]));
    const ratio = (Math.max(...colors) + .05) / (Math.min(...colors) + .05);
    assert.ok(ratio >= 4.5, `${foreground}/${background}: ${ratio.toFixed(2)} < 4.5`);
    console.log(`contrast ${foreground}/${background}: ${ratio.toFixed(2)}:1`);
  }
});

test('mutating auxiliary text to #aaa fails the same contrast threshold', () => {
  const pairs = contrasts(theme.replace(/--ink-muted:\s*#[0-9a-f]+;/i, '--ink-muted: #aaa;'));
  const failures = pairs.filter(pair => pair.ratio < 4.5);
  assert.equal(failures.length, 2);
  for (const pair of failures) {
    assert.equal(pair.ink, 'ink-muted');
    console.log(`mutation rejected: ${pair.ink}/${pair.surface}: ${pair.ratio.toFixed(2)} < 4.5`);
  }
});

test('sidebar empty, model, collected, approval and expiry text bind to readable theme colors', () => {
  for (const [file, selector, token, surface] of [
    ['sidebar-create.css', '.empty-workspace', 'ink-muted', 'surface'],
    ['status-message.css', '.ui-state-empty', 'ink-muted', 'surface'],
    ['side-windows.css', '.window-row.is-collected .window-status', 'ink-muted', 'surface'],
    ['approval.css', '.window-approval-badge', 'warning-ink', 'warning-surface'],
    ['login-expiry.css', '.login-expiry-banner', 'warning-ink', 'warning-surface'],
    ['login-expiry.css', '.login-expiry-banner small', 'warning-ink', 'warning-surface'],
  ]) {
    const rules = cssRules(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'));
    const body = rules.filter(rule => rule.selectors.includes(selector)).map(rule => rule.body).join(';');
    assert.match(body, new RegExp(`(?:^|;)color:var\\(--${token}\\)(?:;|$)`), `${file} ${selector} theme binding`);
    const colors = [token, surface, 'surface'].map(name => luminance(theme.match(new RegExp(`--${name}:\\s*#([0-9a-f]+);`))[1]));
    for (const background of colors.slice(1)) {
      const ratio = (Math.max(colors[0], background) + .05) / (Math.min(colors[0], background) + .05);
      assert.ok(ratio >= 4.5, `${selector}: ${ratio.toFixed(2)} < 4.5`);
    }
  }
});

const terminalInks = ['term-fg', 'term-dim', 'term-faint', 'term-pink', 'term-red', 'term-green', 'term-yellow', 'term-blue',
  'term-black', 'term-magenta', 'term-cyan', 'term-white',
  'term-bright-black', 'term-bright-red', 'term-bright-green', 'term-bright-yellow', 'term-bright-blue', 'term-bright-magenta', 'term-bright-cyan', 'term-bright-white'];
function terminalContrasts(css) {
  const canvas = [...css.matchAll(/--canvas:\s*#([0-9a-f]{6})\s*;/gi)];
  assert.equal(canvas.length, 1, 'theme.css --canvas must have one opaque color');
  const surface = luminance(canvas[0][1]);
  return terminalInks.map(name => {
    const matches = [...css.matchAll(new RegExp(`--${name}:\\s*#([0-9a-f]{6})\\s*;`, 'gi'))];
    assert.equal(matches.length, 1, `theme.css --${name} unreadable: expected exactly one opaque terminal color`);
    const ink = luminance(matches[0][1]);
    return { name, ratio: (Math.max(ink, surface) + .05) / (Math.min(ink, surface) + .05) };
  });
}

test('terminal board and ANSI text colors read at least 4.5:1 on the shared white canvas', () => {
  for (const pair of terminalContrasts(theme)) {
    assert.ok(pair.ratio >= 4.5, `${pair.name}: ${pair.ratio.toFixed(2)} < 4.5`);
    console.log(`contrast ${pair.name}/canvas: ${pair.ratio.toFixed(2)}:1`);
  }
});

// 看板里有两处字不在纯白底上：用户气泡（--surface-selected = --accent-tint 45% 叠 --surface）上的粉色行首记号。
// 底要用 theme 真实值算出来，不许孤立地只验 token 对 canvas。
function mixedSurfaceSelected(css) {
  const rule = css.match(/--surface-selected:\s*color-mix\(in srgb, var\(--accent-tint\)\s+(\d+)%, var\(--surface\)\);/);
  assert.ok(rule, 'theme.css --surface-selected unreadable');
  const tint = css.match(/--accent-tint:\s*#([0-9a-f]{6});/)[1], surface = css.match(/--surface:\s*#([0-9a-f]{6});/)[1];
  const percent = Number(rule[1]) / 100;
  const mixed = tint.match(/../g).map((value, index) => Math.round(parseInt(value, 16) * percent + parseInt(surface.match(/../g)[index], 16) * (1 - percent)));
  return mixed.map(value => value.toString(16).padStart(2, '0')).join('');
}

test('the pink user-prompt mark reads at least 4.5:1 on its real bubble background', () => {
  const pink = luminance(theme.match(/--term-pink:\s*#([0-9a-f]{6});/)[1]);
  const bubble = luminance(mixedSurfaceSelected(theme));
  const ratio = (Math.max(pink, bubble) + .05) / (Math.min(pink, bubble) + .05);
  assert.ok(ratio >= 4.5, `term-pink/surface-selected: ${ratio.toFixed(2)} < 4.5`);
  console.log(`contrast term-pink/surface-selected(#${mixedSurfaceSelected(theme)}): ${ratio.toFixed(2)}:1`);
});

// 358 留下的顺带项：粉色行首记号的对比度不光验 token 对，
// 还要从真组件采集的 computed 值验——气泡底万一改挂别的变量，这里会红。
const parseChannels = value => {
  const parts = value.match(/[\d.]+/g).map(Number);
  return value.startsWith('color(') ? parts.map((v, i) => i < 3 ? v * 255 : v) : parts; // color(srgb …) 是 0–1 小数
};
const lumOf = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);

test('the pink mark keeps 4.5:1 on the real rendered user-bubble background', { timeout: 300000 }, () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const out = mkdtempSync(path.join(tmpdir(), 'bubble-contrast-'));
  const home = mkdtempSync(path.join(tmpdir(), 'bubble-contrast-home-'));
  let scene;
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./theme-samples-terminal.mjs', import.meta.url)), repo, out, 'after'], {
      encoding: 'utf8', timeout: 240000,
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8' },
    });
    scene = /Scene retained: (\S+)/.exec(result.stdout || '')?.[1];
    assert.equal(result.status, 0, `sample pipeline failed: ${(result.stderr || '').slice(-1200)}`);
    const report = JSON.parse(readFileSync(path.join(out, 'after-computed.json'), 'utf8'));
    assert.deepEqual(report.errors, []);
    for (const tag of ['desktop-1440', 'desktop-1100-inspector', 'mobile-390']) {
      const bubble = report.computed[tag]?.['.board-user'], mark = report.computed[tag]?.['.board-user .board-mark'];
      assert.ok(bubble && mark, `${tag}: user bubble missing from the real rendered board`);
      const bg = parseChannels(bubble.background), fg = parseChannels(mark.color);
      assert.ok(!bg[3] || bg[3] === 1, `${tag}: bubble background went translucent again: ${bubble.background}`);
      const ratio = (Math.max(lumOf(bg), lumOf(fg)) + .05) / (Math.min(lumOf(bg), lumOf(fg)) + .05);
      assert.ok(ratio >= 4.5, `${tag}: pink mark on real bubble ${ratio.toFixed(2)} < 4.5`);
      console.log(`real bubble contrast ${tag}: ${ratio.toFixed(2)}:1 (${mark.color} on ${bubble.background})`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (scene) rmSync(scene, { recursive: true, force: true });
  }
});

test('mutating terminal dim back to #8a7c87 fails the terminal contrast gate', () => {
  const failures = terminalContrasts(theme.replace(/--term-dim:\s*#[0-9a-f]+;/i, '--term-dim: #8a7c87;')).filter(pair => pair.ratio < 4.5);
  assert.deepEqual(failures.map(pair => pair.name), ['term-dim']);
  console.log(`mutation rejected: term-dim ${failures[0].ratio.toFixed(2)} < 4.5`);
});
