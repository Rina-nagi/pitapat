import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderPanelFrames } from './panel-frame-samples.mjs';
let report;
before(async () => { report = await renderPanelFrames(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'panel-frame-check-')), 'after', false); }, { timeout: 540000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const value = sample(context).surfaces[selector]; assert.ok(value?.visible, `${context} ${selector} visible`); return value; };
test('D-01 mobile-html-390: explanation is plain text above the retained sandbox', () => {
  const context = 'mobile-html-390';
  surface(context, '.side-panel-html-banner'); surface(context, '.side-panel-html-frame');
  assert.equal(sample(context).sandbox, 'allow-scripts'); assert.match(sample(context).iframeText, /合成预览页面/); assert.match(sample(context).text, /不能联网、不能碰 App/);
});
for (const context of ['desktop-html-1100', 'desktop-html-1440']) {
  test(`D-01 ${context}: read-only and sandbox explanation sit in the header info, the page fills below the header`, () => {
    const item = sample(context), frame = surface(context, '.side-panel-html-frame'), content = surface(context, '.side-panel-content'), header = surface(context, '.side-panel-file-toolbar');
    assert.equal(item.surfaces['.side-panel-html-banner'], undefined);
    assert.match(item.info, /只读文件，不能在这里改。/); assert.match(item.info, /不能联网、不能碰 App/);
    assert.equal(item.sandbox, 'allow-scripts'); assert.match(item.iframeText, /合成预览页面/);
    assert.ok(Math.abs(frame.x - content.x) < 0.5 && Math.abs(frame.x + frame.width - content.x - content.width) < 0.5, `${context}: frame spans the panel`);
    assert.ok(Math.abs(frame.y - header.y - header.height) < 0.5, `${context}: frame starts at the header line`);
  });
}
test('desktop-fonts-browser-1100: switching from a file to the browser keeps the content top edge and the panel width', () => {
  const { file, browser } = sample('desktop-fonts-browser-1100').pane;
  assert.ok(Math.abs(file.top - browser.top) < 0.5, `content top ${file.top} → ${browser.top}`);
  assert.equal(file.width, browser.width);
});
test('desktop-fonts-file-1100: the header info text keeps the auxiliary size when shown', () => {
  const points = sample('desktop-fonts-file-1100').fontMeasurements.points['.ui-tooltip:popover-open'];
  assert.equal(points?.length, 1); assert.match(points[0].text, /只读文件/); assert.ok(points[0].fontSize >= points[0].aux);
});
for (const width of [1100, 1440]) {
  for (const kind of ['html', 'task', 'browser']) test(`D-12 ${width} ${kind}: selected tab uses fill alone, divider remains`, () => {
    const context = `desktop-${kind}-${width}`, item = sample(context), selected = item.tabs.filter(tab => tab.active), plain = item.tabs.filter(tab => !tab.active);
    assert.equal(selected.length, 1); assert.ok(plain.length > 0);

    assert.notEqual(selected[0].background, plain[0].background);
    surface(context, '.side-panel-tabs'); assert.ok(surface(context, '.side-panel').height > 200);
    if (kind === 'task') { assert.ok(selected[0].task); surface(context, '.background-task-detail'); }
  });
  for (const kind of ['html', 'task', 'browser']) test(`docked ${width} ${kind}: the window header stops before the browser card and the tab row shares the header line`, () => {
    const context = `desktop-${kind}-${width}`, header = surface(context, '.conversation-header'), panel = surface(context, '.side-panel'), tabs = surface(context, '.side-panel-tabs');
    assert.ok(header.x + header.width <= panel.x, `${context}: header right ${header.x + header.width} passes panel left ${panel.x}`);
    assert.ok(tabs.y < header.y + header.height, `${context}: tab row top ${tabs.y} is below the header line ${header.y + header.height}`);
  });
  for (const kind of ['focus', 'board-focus']) {
    const context = `desktop-${kind}-${width}`;
    test(`B-01 ${context}: waiting row has no top line or button card at rest`, () => {
      surface(context, '.background-task-waiting'); surface(context, '.background-task-toggle');

    });
    const focusTargets = ['.background-task-toggle', ...(kind === 'focus' ? ['.turn-process-summary:has(.process-current-thought)'] : []), 'button.background-task-action-heading', '.background-task-list button'];
    for (const selector of focusTargets) test(`X-04 ${context} ${selector}: real Tab reaches a visible internal focus line`, () => {
      const value = sample(context).focus[selector]; assert.ok(value.focus); assert.equal(value.outline, 'none'); assert.notEqual(value.shadow, 'none'); assert.match(value.shadow, /inset/); assert.ok(value.height > 10);
    });
  }
  for (const kind of ['html', 'task', 'browser', 'focus', 'board-focus']) test(`B-10 ${width} ${kind}: no old top tabs, existing header and side panel remain`, () => {
    const context = `desktop-${kind}-${width}`; assert.equal(sample(context).oldTabs, 0); assert.ok(surface(context, '.conversation-header').height > 0); assert.ok(surface(context, '.side-panel-tabs').height > 0); assert.doesNotMatch(sample(context).text, /主对话\s*$/);
  });
}
for (const context of ['desktop-html-1100', 'desktop-html-1440', 'mobile-thought-390']) test(`B-02 ${context}: thought has no outer line, live output retains its single semantic line`, () => {
  surface(context, '.thought-row'); surface(context, '.thought-row .activity-live-output');
});
for (const system of ['mac', 'other']) test(`full ${system} keeps native controls clear without changing the panel rectangle`, () => {
  const context = `desktop-full-${system}-1100`, item = sample(context), chrome = item.nativeChrome, macos = system === 'mac';
  surface(context, '.side-panel');
  assert.match(item.iframeText, /合成预览页面/);

  assert.equal(chrome.navigatorPlatform, macos ? 'MacIntel' : 'Linux x86_64');
  assert.equal(chrome.macos, macos); assert.equal(chrome.inset, macos ? 80 : 0);
  assert.equal(chrome.bar.region, macos ? 'drag' : 'none');
  assert.ok(chrome.title.x >= chrome.inset); assert.equal(chrome.title.region, macos ? 'no-drag' : 'none');
  assert.equal(chrome.dragHit, true);
  assert.deepEqual(chrome.controls.map(n => n.label), ['停回右边', '还原', '弹出', '收起']);
  for (const control of chrome.controls) {
    assert.equal(control.hit, true); assert.equal(control.region, macos ? 'no-drag' : 'none');
    assert.ok(control.x >= chrome.title.x + chrome.title.width && control.x + control.width <= 1100);
    assert.ok(control.y >= 0 && control.width > 0 && control.height > 0);
  }
});
for (const [context, selector] of [
  ['desktop-fonts-inspector-1100', '.order-meta code'],
  ['desktop-fonts-usage-1100', '.usage-asof'],
  ['desktop-fonts-browser-1100', '.side-panel-browser-tab .side-panel-tab-title'],
  ['desktop-fonts-file-1100', '.side-panel-file-toolbar>strong'],
  ['desktop-fonts-file-1100', '.side-panel-file-path'],
  ['desktop-fonts-todo-1100', '.todo-panel-heading>span'],
  ['mobile-fonts-todo-390', '.todo-panel-heading>span'],
  ['mobile-fonts-members-390', '.mobile-member-state'],
]) test(`${context}: real auxiliary text respects its theme minimum and fits without overlapping siblings`, () => {
  const points = sample(context).fontMeasurements.points[selector];
  assert.ok(points?.length, `${context}: missing real auxiliary node ${selector}`);
  for (const point of points) {
    assert.ok(point.fontSize >= point.aux, `${context}: auxiliary text below theme role`);
    assert.ok(point.inside, `${context}: text escapes container`);
    assert.equal(point.overlap, false, `${context}: text overlaps sibling`);
  }
});

test('all original and font scenes start empty and remove their storage, with no Console errors', () => {
  assert.equal(report.samples.filter(item => !item.context.includes('-fonts-')).length, 16); assert.equal(report.samples.length, report.storage.length); assert.ok(report.storage.every(item => item.removed)); assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
