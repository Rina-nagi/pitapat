'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openingMessage, collectAssignees, collectMessage, mineOrders, LOG_TAGS } = require('../src/lib/side-briefing');

const ctx = {
  name: '示例甲',
  sideName: '示例甲 · 壳子 · 5.4 副窗收尾',
  branch: '示例甲 · 壳子 · 5.4 副窗收尾',
  branchThread: { name: '示例甲 · 壳子 · 5.4 副窗收尾', status: 'building', goal: '分支', next: '', plan: [], log: [] },
  parentThread: { name: '壳子 · 5.4 副窗收尾', status: 'building', goal: '收尾', next: '', plan: [], log: [] },
  orders: [{ id: 'ORD-320', status: 'in_progress', title: 'J', assignee: 'sample-a' }],
  homeName: 'sample-a',
  groupReplyHint: 'sample-publish --name {name} --as {as}',
};

// A side holding a discussing thread has no main-thread block; the identity
// uses the neutral configured reply hint.
const BEFORE_DISCUSSING_OPENING = "你是「示例甲 · 壳子 · 5.7 灵感线」——「示例甲」拿着讨论中的线「壳子 · 5.7 灵感线」的副窗。这条线还在讨论，没有分支，你直接拿着它。\n【这条线】壳子 · 5.7 灵感线（discussing）\n- 目标：灵感\n- 定到哪了：先聊\n【这条线上的单子】\n- 这条线上还没有单子\n身份：\n- 你叫「示例甲 · 壳子 · 5.7 灵感线」\n- sample-publish --name sample-a --as 示例甲 · 壳子 · 5.7 灵感线\n- 接单、交单用这只鼠的名字（sample-a），服务器只认负责人本人\n规矩：\n- 聊完改「定到哪了」（thread_set，field=next）：接手的鼠先读那一格。日志照旧只往后加（thread_log）。\n- 定下方案、写好计划后用 thread_promote 升格（要带方案路径或功能地图，加计划）。讨论中的线开不了单。\n- 升格以后这个窗口还拿着这条线，下次被收起再接回时才长分支，不用你管。\n- 要这只鼠的主窗知道或裁的事用 `main_window_message`；别的副窗规矩先读说明书目录里「主窗、副窗各管什么」那份。\n- 干活时这四种当场记到你这条线「壳子 · 5.7 灵感线」上（thread_log），一行开头就是那几个字：\n  · 【意图改动】动了这条线定下的「要什么」（合同或拆单书里【要交的】【不做】【验收】的意思；照单上已有的裁定接着做、报进度都不算） ⇒ 改了什么 / 为什么 / 依据（人的原话还是你的推论）\n  · 【bug 修复】修了一个已经复现、或者碍着干活的 bug ⇒ 现象 / 病根 / 修在哪（单号或提交；没修就写没修、交给了谁）\n  · 【经验】学到的\n  · 【规矩】觉得以后该记住的规矩 ⇒ 规矩和为什么\n  收窗时 App 只读这条线上这样开头的，原文报给主窗；事情归别的线的，那条线上另记一笔，这条线上照样写这一行。\n接着上面三样往下做；⛔ 不另起一条线，也不等别的窗口再交代一遍。";

test('opening carries the rulings watermark and the no-close rule between identity and the closing line', () => {
  const text = openingMessage(ctx);
  const watermark = text.indexOf('处理到 C-00x');
  const noClose = text.indexOf('单合了也不结题');
  assert.ok(watermark > -1, 'opening must carry 「处理到 C-00x」');
  assert.ok(noClose > -1, 'opening must carry 「单合了也不结题」');
  assert.ok(watermark > text.indexOf('身份：'), 'the rules sit after the identity block');
  assert.ok(noClose < text.indexOf('接着你这条分支线和派给你的单往下做'), 'the rules sit before the closing line');
  assert.ok(text.includes('接单、交单用这只鼠的名字（sample-a）'));
  assert.ok(!text.includes('从主窗分叉'));
});

test('opening tells a branch side to log the four tags on its own line, inside the rules', () => {
  const text = openingMessage(ctx);
  const identity = text.indexOf('身份：');
  const closing = text.indexOf('接着你这条分支线和派给你的单往下做');
  const rule = text.indexOf(`记到你这条线「${ctx.branch}」上（thread_log），一行开头就是那几个字`);
  assert.ok(rule > identity && rule < closing, 'the tag rule names the branch line and thread_log, inside the rules');
  for (const tag of LOG_TAGS) {
    const at = text.indexOf(`· ${tag}`);
    assert.ok(at > identity && at < closing, `${tag} is spelled out inside the rules`);
  }
  assert.ok(text.includes('收窗时 App 只读这条线上这样开头的，原文报给主窗'));
});

test('a side holding a discussing thread gets the four tags on that thread', () => {
  const text = openingMessage({
    ...ctx,
    branch: '壳子 · 5.7 灵感线',
    branchThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '', plan: [], log: [] },
    parentThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '', plan: [], log: [] },
  });
  assert.ok(text.includes('记到你这条线「壳子 · 5.7 灵感线」上（thread_log）'), 'the held thread is the line to log on');
  for (const tag of LOG_TAGS) assert.ok(text.includes(`· ${tag}`), `${tag} is spelled out`);
});

test('collect asks for the missing tags on this line first, before the merge-back, next and handoff', () => {
  const text = collectMessage({
    sideName: '示例甲 · 线', branch: '示例甲 · 线', parentThread: '主线',
    handoff: true, handoffPath: '/tmp/handoff.md', orders: [], assignees: ['sample-a'],
  });
  const fill = text.indexOf(`1. 先把这一窗该记还没记的四种标注（${LOG_TAGS.join('')}）补到你这条线「示例甲 · 线」上`);
  assert.ok(fill > -1, 'step 1 names the four tags and this line');
  const order = [fill, ...['派给你的单', '记一行「下一步」', '写成一份交接'].map((s) => text.indexOf(s))];
  assert.ok(order.every((at, i) => at > -1 && (i === 0 || order[i - 1] < at)), 'steps read 补标注 → 合回 → 下一步 → 交接');
});

test('a side holding a discussing thread reads one block with the discussion rules', () => {
  const text = openingMessage({
    ...ctx,
    branch: '壳子 · 5.7 灵感线',
    branchThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '刚定到词表', plan: [], log: [] },
    parentThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '刚定到词表', plan: [], log: [] },
  });
  assert.ok(text.startsWith('你是「'), 'the opening keeps the identity sentence shape');
  assert.ok(text.includes('拿着讨论中的线「壳子 · 5.7 灵感线」的副窗'), 'the side holds the discussing thread');
  assert.ok(text.includes('thread_promote'), 'the promotion rule is named');
  assert.ok(text.includes('定到哪了'), 'next reads as the discussion watermark');
  for (const absent of ['分支线', '单合了也不结题', '【主线】']) {
    assert.ok(!text.includes(absent), `held-thread wording must not mention ${absent}`);
  }
});

test('a branch side reads the main thread next as the main owner\'s, and closes on its own branch and orders', () => {
  const text = openingMessage({
    ...ctx,
    branchThread: { ...ctx.branchThread, next: '接着改开场' },
    parentThread: { ...ctx.parentThread, next: '副窗照拆单书第 2～4 项写合同、派单', owner: 'architect' },
  });
  const lines = text.split('\n');
  assert.ok(lines.includes('- 下一步（主线负责人「architect」的，不是交给你的）：副窗照拆单书第 2～4 项写合同、派单'),
    'the main thread next names its owner and says it is not for this side');
  assert.ok(lines.includes('- 下一步：接着改开场'), 'the branch next keeps its plain label');
  assert.equal(lines.at(-1), '接着你这条分支线和派给你的单往下做；主线上还没开单的项归主线负责人，⛔ 替它开单；⛔ 不另起一条线，也不等别的窗口再交代一遍。');
  assert.ok(!text.includes('接着上面三样'), 'the closing no longer points at the main thread');
});

test('a main thread without an owner still reads as not for this side, with no empty name', () => {
  const text = openingMessage({ ...ctx, parentThread: { name: '壳子 · 5.4 副窗收尾', next: '收尾' } });
  assert.ok(text.split('\n').includes('- 下一步（主线负责人的，不是交给你的）：收尾'));
  assert.ok(!text.includes('「」'));
});

test('a side holding a discussing thread gets the same opening text as before', () => {
  const text = openingMessage({
    name: '示例甲', sideName: '示例甲 · 壳子 · 5.7 灵感线', branch: '壳子 · 5.7 灵感线',
    branchThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '先聊', plan: [], log: [] },
    parentThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '先聊', plan: [], log: [], owner: 'sample-a' },
    orders: [], homeName: 'sample-a', groupReplyHint: ctx.groupReplyHint,
  });
  assert.equal(text, BEFORE_DISCUSSING_OPENING);
});

test('collect on a held thread names the line, not a branch line', () => {
  const text = collectMessage({
    sideName: '鼠 · 线', branch: '线', parentThread: '线',
    handoff: false, handoffPath: '/tmp/nope', orders: [], assignees: ['m'],
  });
  assert.ok(text.includes('在这条线「线」上改 next'), 'the next-step rule names the thread');
  assert.ok(!text.includes('你的分支线'), 'no branch line is invented');
});

test('collect lists the main thread and this mouse\'s orders, then merge → next → handoff', () => {
  const orders = [
    { id: 'ORD-320', status: 'in_progress', title: 'J', assignee: 'sample-a' },
    { id: 'ORD-318', status: 'closed', title: '别窗的单', assignee: 'other-window' },
    { id: 'ORD-9', status: 'closed', title: '没派的', assignee: null },
  ];
  const text = collectMessage({
    sideName: '示例甲 · 壳子 · 5.4 副窗收尾', branch: '示例甲 · 壳子 · 5.4 副窗收尾',
    handoff: false, handoffPath: '/tmp/nope', parentThread: '壳子 · 5.4 副窗收尾',
    orders, assignees: ['sample-a', '示例甲'],
  });
  assert.ok(text.includes('这个副窗要被收起来了（单合了，或者闲满一小时）'));
  assert.ok(!text.includes('你闲满一小时'));
  assert.ok(text.includes('这条主线「壳子 · 5.4 副窗收尾」上派给你的单'), 'names the main thread');
  assert.ok(text.includes('ORD-320 · in_progress · J'), 'lists the order assigned to this mouse');
  assert.ok(!text.includes('ORD-318'), 'an order assigned to someone else stays out');
  assert.ok(!text.includes('ORD-9'), 'an unassigned order stays out');
  assert.ok(text.includes('已经合了的'), 'step 1 tells it to merge back onto the main thread');
  const order = ['派给你的单', '记一行「下一步」', '不写交接'].map((s) => text.indexOf(s));
  assert.ok(order[0] < order[1] && order[1] < order[2], 'steps read 合回 → 下一步 → 交接');
});

test('collect compares the order assignee through the roster mouse id relation', () => {
  const sameMouse = (left, right) => ['seat', 'mouse-a', 'recent'].includes(left)
    && ['seat', 'mouse-a', 'recent'].includes(right);
  const assignees = collectAssignees({
    workspace: 'seat', workspaceIdentity: { id: 'mouse-a', name: '梅鼠', aliases: ['梅'] },
  });
  assert.deepEqual(assignees, ['seat', 'mouse-a']);
  const text = collectMessage({
    sideName: '梅鼠 · 线', branch: '梅鼠 · 线', handoff: false, handoffPath: '/tmp/nope',
    parentThread: '主线', orders: [{ id: 'ORD-1', status: 'in_progress', title: '窗口负责人', assignee: 'recent' }],
    assignees, sameMouse,
  });
  assert.ok(text.includes('ORD-1 · in_progress · 窗口负责人'));
});

test('collect past the wash third keeps the handoff path as the last step', () => {
  const text = collectMessage({
    sideName: 's', branch: 'b', handoff: true, handoffPath: '/tmp/handoff.md',
    parentThread: '主线', orders: [], assignees: [],
  });
  assert.ok(text.includes('（没有）'), 'no orders reads （没有）');
  assert.ok(text.includes('4. 你的上下文已经过了换窗线约三分之一'));
  assert.ok(text.includes('/tmp/handoff.md'));
  assert.ok(text.indexOf('记一行「下一步」') < text.indexOf('写成一份交接'));
});

test('mineOrders is the same filter the collect message uses', () => {
  const sameMouse = (a, b) => a === b;
  const orders = [
    { id: 'ORD-1', assignee: 'ws' },
    { id: 'ORD-2', assignee: 'home-id' },
    { id: 'ORD-3', assignee: 'stranger' },
    { id: 'ORD-4', assignee: null },
  ];
  const same = (a, b) => ['ws', 'home-id'].includes(a) && ['ws', 'home-id'].includes(b) ? a === b : false;
  const mine = mineOrders(orders, ['ws', 'home-id'], same);
  assert.deepEqual(mine.map((order) => order.id), ['ORD-1', 'ORD-2']);
  assert.deepEqual(mineOrders(null, ['ws'], same), []);
  assert.deepEqual(mineOrders(orders, [], same), []);
});

test('LOG_TAGS holds the four annotation tags the collect report reads', () => {
  assert.deepEqual(LOG_TAGS, ['【意图改动】', '【bug 修复】', '【经验】', '【规矩】']);
});

test('a failed order read says so and still collects', () => {
  const text = collectMessage({
    sideName: 's', branch: 'b', handoff: false, handoffPath: '/tmp/nope',
    parentThread: '主线', orders: null, assignees: ['me'],
  });
  assert.ok(text.includes('这条主线上的单这会儿读不到，用 order_list 自己看一眼再照下面做'));
  assert.ok(text.includes('已经合了的'), 'the merge-back instruction still follows');
});

test('a mousecrew home tells the side its reply returns to the home group by itself', () => {
  const text = openingMessage({ ...ctx, homeKind: 'mousecrew' });
  assert.ok(text.includes('- 家里的群叫醒你的那一轮，你最后的回复会自动以你的名字回到家里的群，不用另外发'));
  assert.ok(!text.includes('sample-publish'));
});

test('an external home uses configured identity hints, omitting them when absent or without a home identity', () => {
  const external = openingMessage({ ...ctx, homeKind: 'external',
    groupReplyHint: 'sample-publish --name {name} --as {as} {name} {as} {other} $&' });
  assert.ok(external.includes('- sample-publish --name sample-a --as 示例甲 · 壳子 · 5.4 副窗收尾 sample-a 示例甲 · 壳子 · 5.4 副窗收尾 {other} $&'));
  const plain = openingMessage({ ...ctx, homeKind: 'external', groupReplyHint: undefined });
  assert.ok(!plain.includes('sample-publish'));
  const none = openingMessage({ ...ctx, homeName: null, homeKind: null });
  assert.ok(!none.includes('sample-publish'));
  assert.ok(!none.includes('家里的群叫醒你的那一轮'));
});

test('both side openings point at main_window_message and the window chapter', () => {
  const pointing = '- 要这只鼠的主窗知道或裁的事用 `main_window_message`；别的副窗规矩先读说明书目录里「主窗、副窗各管什么」那份。';
  const branchSide = openingMessage(ctx);
  const heldThread = openingMessage({
    ...ctx,
    branch: '壳子 · 5.7 灵感线',
    branchThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '先聊', plan: [], log: [] },
    parentThread: { name: '壳子 · 5.7 灵感线', status: 'discussing', goal: '灵感', next: '先聊', plan: [], log: [] },
  });
  for (const text of [branchSide, heldThread]) {
    assert.ok(text.split('\n').includes(pointing), '副窗开场里面就是这一行');
  }
});
