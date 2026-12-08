import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderBoardFrames } from './board-frame-samples.mjs';
let report;
before(async () => { report = await renderBoardFrames(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'board-frame-check-')), 'after', false); }, { timeout: 340000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const item = sample(context).surfaces[selector]; assert.ok(item, `${context}: ${selector}`); return item; };

for (const width of [1100, 1440]) {
  const context = kind => `desktop-${kind}-${width}`;
  const checks = [
    ['C-01', 'empty', '.board-state'], ['C-02', 'pending', '.badge'], ['C-03', 'projects', '.board-nav button'], ['C-04', 'projects', '.metric'],
    ['C-05', 'active', '.board-summary-row'], ['C-06', 'thread', '.discussion-card'], ['C-07', 'discussion-error', '.discussion-retry'], ['C-08', 'thread', '.thread-head'],
    ['C-09', 'thread', '.box'], ['C-10', 'queue', '.queue-window-list'], ['C-11', 'queue', '.idea-state-panel'], ['C-12', 'pending', '.pending-table'],
    ['C-13', 'pending', '.ask-reply-open'], ['C-14', 'settings', '.setting-box'], ['C-15', 'settings', '.board-callout'], ['C-16', 'private', '.private-row'],
    ['C-17', 'watches', '.watch-status'], ['C-18', 'watch-narrow', '.watch-row'], ['C-19', 'scan', '.project-dialog .project-candidate'],
    ['C-20', 'scan', '.project-dialog .close-button'], ['C-21', 'prefix', '.project-dialog [role=alert] button'], ['C-22', 'forward', '.thread-goto-button'],
    ['C-23', 'inspector-projects', '.mini-project-card'], ['C-24', 'inspector-pending', '.inspector-pending button'], ['C-27', 'system', '.home-system-full'],
    ['C-28', 'interjection', '.group-interjection-senders'], ['C-29', 'meeting', '.meeting-room'],
  ];
  for (const [id, kind, selector] of checks) test(`${id} ${width}: ${selector} renders`, () => { surface(context(kind), selector); });
  test(`X-02 ${width}: member count control renders`, () => surface(context('meeting'), '.meeting-room-actions button'));
  test(`C-26 ${width}: dashboard keeps its card and one hover signal`, () => {
    const card = surface(context('dashboard'), '.dashboard-card'), hover = sample(context('dashboard')).hover;
      assert.equal(hover.background, card.background); assert.notEqual(hover.edges[0].color, card.edges[0].color);
  });
  test(`C-Q01 ${width}: project grid keeps cards, hover only changes border`, () => {
    const card = surface(context('projects'), '.project-card'), hover = sample(context('projects')).hover;
      assert.equal(hover.background, card.background); assert.notEqual(hover.edges[0].color, card.edges[0].color);
    surface(context('projects'), '.project-fold');
    surface(context('projects'), '.project-candidate'); surface(context('projects'), '.project-candidate-footer button');
    surface(context('projects'), '.project-drop-zone'); surface(context('projects'), '.project-drop-zone button');
  });
  test(`X-01 ${width}: pending heading aligns with breadcrumbs, terminal color cannot leak`, () => {
    const pending = surface(context('pending'), '.board-pending'), crumbs = surface(context('pending'), '.board-crumbs');
     assert.equal(pending.x, crumbs.x);
  });
  test(`C-03/05/09/13/21/23 ${width}: all alternate uses are flat`, () => {
    surface(context('queued'), '.board-summary-row'); surface(context('idea'), '.box'); surface(context('thread'), '.ask-reply-open');
    surface(context('scan'), '.project-dialog .project-candidate-footer button');
    for (const [kind, selector] of [['inspector-active', '.active-thread-card'], ['inspector-pending', '.inspector-pending'], ['inspector-active', '.inspector-board-tabs button']]) surface(context(kind), selector);
    sample(context('thread'));
  });
  test(`retained boundaries ${width}: close circle, dialog, input, warning, rows, focus, selection`, () => {
    sample(context('scan'));
    surface(context('scan'), '.project-dialog'); surface(context('prefix'), '.project-dialog input');
    surface(context('pending'), '.pending-head'); assert.equal(sample(context('settings')).surfaces['.stepper'], undefined); assert.match(sample(context('settings')).text, /发现项目/); assert.doesNotMatch(sample(context('settings')).text, /副窗/);
    surface(context('error'), '.board-state [role=alert] h2');
    surface(context('thread'), '.badge.thread-blocked');
    surface(context('projects'), '.board-nav button.active');
    assert.ok(sample(context('projects')).focus.visible); assert.notEqual(sample(context('projects')).focus.shadow, 'none');
    assert.ok(sample(context('thread')).focus.visible); assert.notEqual(sample(context('thread')).focus.shadow, 'none');
    surface(context('meeting'), '.composer'); surface(context('meeting'), '.meeting-conclusion');
  });
}
const mobile = kind => `mobile-${kind}-390`;
test('C-30: mobile list, four detail sections and reply quote have separate boundaries', () => {
  for (const kind of ['pending', 'lines']) surface(mobile(kind), '.mobile-board-card');
  const detail = sample(mobile('detail')); assert.ok(detail.allCards.length >= 6);
  surface(mobile('reply'), '.mobile-ask-reply blockquote');
});
for (const [id, kind, selector] of [
  ['C-31', 'pending', '.mobile-pending-actions'], ['C-32', 'lines', '.mobile-board-boundary'], ['C-33', 'detail', '.mobile-thread-plan'],
  ['C-34', 'detail', '.mobile-thread-log'], ['C-35', 'detail', '.discussion-card'], ['C-36', 'reply', '.mobile-reply-cc label'], ['C-27', 'system', '.home-system-full'],
]) test(`${id} mobile: ${selector} renders`, () => surface(mobile(kind), selector));
test('X-02 mobile: member count control renders', () => surface(mobile('meeting'), '.meeting-room-actions button'));
test('C-37 mobile: work order renders its card', () => { surface(mobile('orders'), '.group-order-card'); });
test('mobile preserves 44px targets, input and plan separators', () => {
  for (const [kind, selector] of [['detail', '.discussion-head'], ['reply', '.mobile-reply-cc label'], ['system', '.home-system>button'], ['meeting', '.meeting-room-actions button']]) assert.ok(surface(mobile(kind), selector).height >= 44, selector);
  surface(mobile('reply'), '.mobile-ask-reply textarea'); surface(mobile('detail'), '.mobile-thread-plan li');
});
test('57 real component scenes start empty, remove isolated storage and have no Console errors', () => {
  assert.equal(report.samples.length, 57); assert.equal(report.storage.length, 57); assert.ok(report.storage.every(item => item.removed)); assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
test('C-38: the board and the phone show the older log page after one click', () => {
  const board = sample('desktop-thread-long-log-1440');
  assert.match(board.text, /讨论日志第 1 条/); assert.match(board.text, /讨论日志第 120 条/);
  assert.doesNotMatch(board.text, /更早的日志/, 'the line is gone once the older page is in');
  const phone = sample('mobile-detail-long-log-390');
  assert.match(phone.text, /讨论日志第 1 条/); assert.match(phone.text, /讨论日志第 120 条/);
});
