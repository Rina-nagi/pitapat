import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderTooltips } from './tooltip-samples.mjs';

const output = mkdtempSync(path.join(tmpdir(), 'tooltip-measurements-'));
let reports;
before(async () => { reports = await renderTooltips(fileURLToPath(new URL('../../..', import.meta.url)), output, false); }, { timeout: 240000 });
after(() => rmSync(output, { recursive: true, force: true }));
const report = sample => reports.find(item => item.sample === sample);
const brightness = color => color.match(/[\d.]+/g).slice(0, 3).reduce((sum, value) => sum + Number(value), 0);
const inside = (rect, width, height) => rect.left >= 0 && rect.top >= 0 && rect.right <= width && rect.bottom <= height;
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

const expected = {
  'workspace-settings': '工作区设置', 'new-window': '新建窗口', 'global-settings': '全局设置', 'sidebar-add': '新建工作区',
  todo: '待办', browser: '打开浏览器和文件', terminal: '切换到终端', telegram: '配对手机（Telegram）',
  'window-settings': '窗口设置', 'session-menu': '会话：新会话、会话记录', inspector: '展开右侧栏',
};

test('pointing at sidebar and header buttons shows the shared tip on the next frame, light on dark text, beside the button, and hides it on leave', () => {
  const { hovers, width, height } = report('hover');
  assert.deepEqual(hovers.map(item => item.name), ['side-window', ...Object.keys(expected)]);
  for (const { name, anchor, tip, closedAfterLeave } of hovers) {
    assert.ok(tip, `${name} shows a tip`);
    assert.equal(tip.text, expected[name] ?? anchor.label, name);
    assert.equal(anchor.title, null, `${name} has no native title`);
    assert.ok(inside(tip.rect, width, height), `${name} tip stays in the window`);
    assert.equal(overlaps(tip.rect, anchor.rect), false, `${name} tip does not cover its button`);
    assert.ok(brightness(tip.background) > brightness(tip.ink), `${name} tip is light with dark text`);
    assert.equal(closedAfterLeave, true, `${name} tip hides on leave`);
  }
});

test('tips near the window edge are pulled back inside a narrow window', () => {
  const { hovers, width, height } = report('edge');
  for (const { name, tip } of hovers) assert.ok(tip && inside(tip.rect, width, height), name);
});

test('keyboard focus shows the same tip and Escape hides it', () => {
  const { keyboard } = report('edge');
  assert.deepEqual(keyboard.map(item => item.name), ['side-window', 'global-settings']);
  for (const { name, focused, tip, closedAfterEscape } of keyboard) {
    assert.equal(focused, true, name);
    assert.equal(tip?.text, { 'side-window': '样张鼠 · 壳子 · 读接口不整份读：例外要卡严的样张线\nNeeds approval · 1', 'global-settings': '全局设置' }[name], name);
    assert.equal(closedAfterEscape, true, name);
  }
});

test('keyboard focus on a side window row shows its full name and its status in one tip without covering the name or the status dot', () => {
  const { keyboard, width, height } = report('edge');
  const { tip, status } = keyboard.find(item => item.name === 'side-window');
  assert.equal(status.open, 1);
  assert.equal(tip.text, `样张鼠 · 壳子 · 读接口不整份读：例外要卡严的样张线\n${status.description}`);
  assert.match(status.description, /Needs approval/);
  assert.ok(inside(tip.rect, width, height));
  assert.equal(overlaps(tip.rect, status.anchor), false);
  assert.equal(overlaps(tip.rect, status.dot), false);
});

test('the footer new-session button is a bare icon named 新会话, fits the footer and opens the shared confirm dialog', () => {
  const item = report('footer');
  assert.equal(item.buttonText, '');
  assert.equal(item.buttonLabel, '新会话');
  assert.equal(item.buttonTitle, null);
  assert.equal(item.overflow, false);
  assert.ok(item.button.right <= item.footer.right && item.button.bottom <= item.footer.bottom && item.button.top >= item.footer.top);
  for (const rect of item.usage) assert.equal(overlaps(rect, item.button), false);
  assert.match(item.dialog, /开新会话？/);
});

test('no sample logged a console error or raised an alert', () => {
  for (const item of reports) assert.deepEqual(item.alerts, [], item.sample);
});
