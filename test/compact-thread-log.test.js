const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  threadsFile, threadEntryLines, pendingLines, collectPending, createCompactThreadLog,
  createProvider, handleRuntimeSignal,
} = require('../src/lib/compact-thread-log');
const { threadSection } = require('../src/lib/pi-handoff-content');
const { createSideThreads } = require('../src/lib/side-threads');
const { homeUrl } = require('./home-thread-url.cjs');

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ctl-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function cfg(overrides = {}) {
  return { runner: 'pi', compactKind: 'work', ...overrides };
}

function rig(t, overrides = {}) {
  const workDir = dir(t);
  const written = [];
  const warnings = [];
  const subject = createCompactThreadLog({
    workDir, id: 'mouse-a', cfg: cfg(overrides.cfg),
    say: (level, message) => { if (level === 'warn') warnings.push(message); },
    threadActor: 'mouse-a',
    openThreadRows: overrides.openThreadRows ?? (async () => [
      { name: '线甲', owner: '示例甲', goal: '甲的事', status: 'doing' },
      { name: '线乙', owner: '示例乙', goal: '乙的事', status: 'doing' },
    ]),
    writeLog: overrides.writeLog ?? (async (name, who, what) => { written.push({ name, who, what }); }),
    renderThreadSection: overrides.renderThreadSection ?? threadSection,
    ...overrides.subject,
  });
  return { workDir, subject, written, warnings };
}

function blockWith(lines) {
  return `## 标题\n甲\n\n## 正在做\n做甲\n\n## 手上的事·详情\ndetails\n\n## 归线\n${lines.join('\n')}\n`;
}

test('refresh writes the roster file atomically; missing rows delete it', async t => {
  const { workDir, subject } = rig(t);
  await subject.refresh();
  const file = threadsFile(workDir, 'mouse-a');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.names, ['线甲', '线乙']);
  assert.ok(saved.prompt.includes('线甲'), 'the rendered rows ride along');

  const noRows = createCompactThreadLog({
    workDir, id: 'mouse-a', cfg: cfg(),
    openThreadRows: async () => [], writeLog: async () => {},
    renderThreadSection: threadSection,
  });
  await noRows.refresh();
  assert.equal(fs.existsSync(file), false, 'an empty roster removes the file');
});

test('refresh skips companion windows', async t => {
  const { workDir, subject } = rig(t, { cfg: cfg({ compactKind: 'companion' }) });
  await subject.refresh();
  assert.equal(fs.existsSync(threadsFile(workDir, 'mouse-a')), false);
});

test('same-named threads stay listed but cannot match', async t => {
  const { subject } = rig(t, {
    openThreadRows: async () => [
      { name: '同线', owner: 'a', goal: 'g1', status: 'doing' },
      { name: '同线', owner: 'b', goal: 'g2', status: 'doing' },
      { name: '独线', owner: 'c', goal: 'g3', status: 'doing' },
    ],
  });
  await subject.refresh();
  const saved = JSON.parse(fs.readFileSync(subject.file, 'utf8'));
  assert.deepEqual(saved.names, ['独线'], 'a duplicated name is unmatchable');
  assert.ok(saved.prompt.includes('同线'), 'it still shows on the roster');
});

test('a roster of only same-named threads is still written with an empty match list', async t => {
  const { subject } = rig(t, {
    openThreadRows: async () => [
      { name: '同线', owner: 'a', goal: 'g1', status: 'doing' },
      { name: '同线', owner: 'b', goal: 'g2', status: 'doing' },
    ],
  });
  await subject.refresh();
  const saved = JSON.parse(fs.readFileSync(subject.file, 'utf8'));
  assert.deepEqual(saved.names, [], 'nothing is matchable');
  assert.ok(saved.prompt.includes('同线'), 'the visible roster still attaches');
});

test('apply writes matched lines to their threads and marks the rest', async t => {
  const { workDir, subject, written } = rig(t);
  const block = path.join(workDir, 'block.md');
  const mtime = new Date('2026-01-01T00:00:00Z');
  fs.writeFileSync(block, blockWith([
    '线甲｜这一段把甲推了一步',
    '新：没影的事｜顺手起了个头',
    '不在这条线｜别的事',
  ]));
  fs.utimesSync(block, mtime, mtime);
  await subject.apply({ compactFile: block, threadNames: ['线甲', '线乙'] });
  assert.deepEqual(written, [
    { name: '线甲', who: 'mouse-a', what: '压缩归线：这一段把甲推了一步' },
  ]);
  const marked = fs.readFileSync(block, 'utf8');
  assert.ok(marked.includes('新：没影的事｜顺手起了个头 （待认领）'));
  assert.ok(marked.includes('不在这条线｜别的事 （待认领）'));
  assert.ok(!marked.includes('线甲｜这一段把甲推了一步 （待认领）'), 'matched lines stay clean');
  assert.equal(fs.statSync(block).mtimeMs, mtime.getTime(), 'marking keeps the block in its session');
});

test('apply with an empty match list leaves every line unclaimed and writes no thread', async t => {
  // C-002 点名那格：名单只有两条同名线 ⇒ names=[] 照样附，
  // 写「同线｜…」的那行不能任选一条，进待认领、一条线不写。
  const { workDir, subject, written } = rig(t, {
    openThreadRows: async () => [
      { name: '同线', owner: 'a', goal: 'g1', status: 'doing' },
      { name: '同线', owner: 'b', goal: 'g2', status: 'doing' },
    ],
  });
  await subject.refresh();
  const saved = JSON.parse(fs.readFileSync(subject.file, 'utf8'));
  const block = path.join(workDir, 'block.md');
  fs.writeFileSync(block, blockWith(['同线｜这一段把事推了一步']));
  await subject.apply({ compactFile: block, threadNames: saved.names });
  assert.deepEqual(saved.names, []);
  assert.deepEqual(written, [], 'nothing is written to either same-named thread');
  assert.ok(fs.readFileSync(block, 'utf8').includes('同线｜这一段把事推了一步 （待认领）'));
});

test('apply marks the 归线 line itself even when the details quote the same text', async t => {
  // B1：详情里照抄归线那行时，标待认领必须落在归线节的行上，
  // 不然换窗（collectPending 只扫归线节）一条都收不到。
  const { workDir, subject } = rig(t);
  const compactDir = path.join(workDir, '.mousecrew', 'compact', 'mouse-a');
  fs.mkdirSync(compactDir, { recursive: true });
  const block = path.join(compactDir, 'block.md');
  const content = `## 标题\n甲\n\n## 手上的事·详情\n引用：不存在线｜一步\n\n## 归线\n不存在线｜一步\n`;
  fs.writeFileSync(block, content);
  await subject.apply({ compactFile: block, threadNames: ['线甲', '线乙'] });
  const marked = fs.readFileSync(block, 'utf8');
  assert.ok(marked.includes('## 归线\n不存在线｜一步 （待认领）'), 'the section line got marked');
  assert.ok(marked.includes('引用：不存在线｜一步\n'), 'the detail quote stays untouched');
  assert.deepEqual(subject.collectPending({}).map(r => r.line), ['不存在线｜一步 （待认领）']);
});

test('apply marks 归线 lines in a CRLF block', async t => {
  // CRLF 的块解析和回写要用同一份行原文：raw 带 \r 比对才中，
  // 标记写回时 \r 保住，不然 pendingLines 也收不到。
  const { workDir, subject, written } = rig(t);
  const compactDir = path.join(workDir, '.mousecrew', 'compact', 'mouse-a');
  fs.mkdirSync(compactDir, { recursive: true });
  const block = path.join(compactDir, 'crlf.md');
  const original = '## 标题\r\n甲\r\n\r\n## 手上的事·详情\r\nd\r\n\r\n## 归线\r\n不存在线｜一步\r\n';
  fs.writeFileSync(block, original);
  await subject.apply({ compactFile: block, threadNames: ['线甲'] });
  assert.deepEqual(written, []);
  const marked = fs.readFileSync(block, 'utf8');
  const expected = original.replace('不存在线｜一步\r\n', '不存在线｜一步 （待认领）\r\n');
  assert.equal(marked, expected, 'only the 归线 line changed, every other line byte-identical');
  assert.deepEqual(subject.collectPending({}).map(r => r.line), ['不存在线｜一步 （待认领）']);
});

test('a done thread filtered from the rendered roster cannot match', async t => {
  // B2：names 只能从实际附上的名单里来；渲染滤掉的已完线 ⛔ 照样写。
  const { workDir, subject, written } = rig(t, {
    openThreadRows: async () => [
      { name: '已完线', owner: 'a', goal: 'done', status: 'done' },
      { name: '独线', owner: 'c', goal: 'open', status: 'doing' },
    ],
  });
  await subject.refresh();
  const saved = JSON.parse(fs.readFileSync(subject.file, 'utf8'));
  assert.deepEqual(saved.names, ['独线'], 'the filtered done thread is not matchable');
  const block = path.join(workDir, 'block.md');
  fs.writeFileSync(block, blockWith(['已完线｜一步', '独线｜一步']));
  await subject.apply({ compactFile: block, threadNames: saved.names });
  assert.deepEqual(written.map(w => w.name), ['独线']);
  assert.ok(fs.readFileSync(block, 'utf8').includes('已完线｜一步 （待认领）'));
});

test('apply to an unreadable block leaves a receipt and never throws', async t => {
  // B3：块读不到不能静默——压缩照常，后台留一行不带正文的回执。
  const { subject, warnings } = rig(t);
  await subject.apply({ compactFile: path.join(dir(t), 'gone.md'), threadNames: ['线甲'] });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('块读不到'));
});

test('apply without a roster marks every line and writes nothing', async t => {
  const { workDir, subject, written } = rig(t);
  const block = path.join(workDir, 'block.md');
  fs.writeFileSync(block, blockWith(['线甲｜一步']));
  await subject.apply({ compactFile: block, threadNames: null });
  assert.deepEqual(written, []);
  assert.ok(fs.readFileSync(block, 'utf8').includes('（待认领）'));
});

test('a writeLog failure marks the line pending and never throws', async t => {
  const { workDir, subject, warnings } = rig(t, {
    writeLog: async () => { const e = new Error('gone'); e.code = 'thread_unavailable'; throw e; },
  });
  const block = path.join(workDir, 'block.md');
  fs.writeFileSync(block, blockWith(['线甲｜一步']));
  await subject.apply({ compactFile: block, threadNames: ['线甲'] });
  assert.ok(fs.readFileSync(block, 'utf8').includes('（待认领）'));
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('一步'), 'the log carries no block content');
});

test('collectPending gathers marked lines from this session’s blocks only', async t => {
  const { workDir } = rig(t);
  const compactDir = path.join(workDir, '.mousecrew', 'compact', 'mouse-a');
  fs.mkdirSync(compactDir, { recursive: true });
  const old = path.join(compactDir, 'old.md');
  const current = path.join(compactDir, 'new.md');
  fs.writeFileSync(old, blockWith(['旧线｜旧待认领 （待认领）']));
  fs.writeFileSync(current, blockWith(['新线｜新的待认领 （待认领）', '线甲｜已归']));
  fs.utimesSync(old, new Date('2026-01-01'), new Date('2026-01-01'));
  fs.utimesSync(current, new Date('2026-06-01'), new Date('2026-06-01'));
  const rows = collectPending(fs, workDir, 'mouse-a', { sinceMs: Date.parse('2026-03-01') });
  assert.deepEqual(rows.map(r => r.line), ['新线｜新的待认领 （待认领）']);
});

test('entry parsing skips already-marked lines and reads 新：names', () => {
  const entries = threadEntryLines(blockWith([
    '线甲｜一步', '新：乙｜开头', '丙｜三步 （待认领）',
  ]));
  assert.deepEqual(entries.map(e => e.name), ['线甲', '新：乙']);
  assert.deepEqual(pendingLines(blockWith(['丙｜三步 （待认领）'])), ['丙｜三步 （待认领）']);
});

// 家桥只记未完成线一页发了几趟；回话由测试手里的闸放行。
function countingHome() {
  const home = { gets: 0, gates: [] };
  home.bridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('mousecrew'),
    requestData(method, route) {
      const url = homeUrl(route);
      assert.equal(method, 'get');
      assert.equal(url.pathname, '/api/threads');
      assert.equal(url.searchParams.get('limit'), '200');
      assert.equal(url.searchParams.get('status'), 'discussing,building');
      home.gets += 1;
      return new Promise((resolve, reject) => home.gates.push({ resolve, reject }));
    },
  };
  home.answer = () => home.gates.shift().resolve({ threads: [
    { name: '线甲', owner: 'owner-a', goal: '甲的事', status: 'building' },
    { name: '线乙', owner: 'owner-b', goal: '乙的事', status: 'building' },
  ], nextCursor: null });
  home.fail = (message) => home.gates.shift().reject(new Error(message));
  return home;
}

const FIVE_MINUTES = 5 * 60 * 1000;

function providerRig(t) {
  const home = countingHome();
  const logs = [];
  const provide = createProvider({
    sides: { threads: createSideThreads({ store: null, homeBridge: home.bridge, createThread: () => {} }) },
    manager: null, logbook: { append: (entry) => logs.push(entry) },
  });
  const workDir = dir(t);
  const windows = Array.from({ length: 10 }, (_, i) => provide(cfg({ workDir, id: `w${i}` })));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { home, logs, windows, settle };
}

test('ten windows sending and ending turns back to back read home\'s thread list once', async t => {
  const { home, windows, settle } = providerRig(t);
  const sends = windows.map(window => window.refresh());
  await settle();
  assert.equal(home.gets, 1, 'ten concurrent sends share the one trip in flight');
  home.answer();
  await Promise.all(sends);
  for (const window of windows) {
    window.refresh();
    handleRuntimeSignal(window, { type: 'turn:end' });
  }
  await settle();
  assert.equal(home.gets, 1, 'later sends and turn ends inside the TTL reuse the shared rows');
  await settle();
  for (const window of windows) {
    assert.deepEqual(JSON.parse(fs.readFileSync(window.file, 'utf8')).names, ['线甲', '线乙']);
  }
});

test('the shared list is read again five minutes after it landed, never while a read is in flight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { home, windows, settle } = providerRig(t);
  const first = windows[0].refresh();
  await settle();
  t.mock.timers.setTime(2 * FIVE_MINUTES);
  const second = windows[1].refresh();
  await settle();
  assert.equal(home.gets, 1, 'past five minutes but still in flight: no second trip');
  home.answer();
  await Promise.all([first, second]);
  t.mock.timers.setTime(3 * FIVE_MINUTES - 1);
  const reuse = windows[2].refresh();
  await settle();
  assert.equal(home.gets, 1, 'one millisecond short of five minutes since it landed');
  await reuse;
  t.mock.timers.setTime(3 * FIVE_MINUTES);
  const third = windows[3].refresh();
  await settle();
  assert.equal(home.gets, 2, 'five minutes since it landed: one new trip');
  home.answer();
  await third;
});

test('a failed read is shared too: every window drops its roster, no refetch for five minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { home, logs, windows, settle } = providerRig(t);
  const prior = windows[0].refresh();
  await settle();
  home.answer();
  await prior;
  t.mock.timers.setTime(FIVE_MINUTES);
  const failing = windows.slice(0, 3).map(window => window.refresh());
  await settle();
  assert.equal(home.gets, 2, 'three windows ride the one failing trip');
  home.fail('timeout');
  await Promise.all(failing);
  for (const window of windows.slice(0, 3)) {
    assert.equal(fs.existsSync(window.file), false, 'a failed read leaves no roster behind');
  }
  t.mock.timers.setTime(2 * FIVE_MINUTES - 1);
  const reuse = windows[4].refresh();
  await settle();
  assert.equal(home.gets, 2, 'the failure stands for five minutes instead of refetching on every send');
  await reuse;
  const warned = logs.filter(entry => entry.level === 'warn').map(entry => entry.text);
  assert.deepEqual(warned, Array(4).fill('压缩名单没写成：timeout'));
  t.mock.timers.setTime(2 * FIVE_MINUTES);
  const retry = windows[5].refresh();
  await settle();
  assert.equal(home.gets, 3, 'five minutes after the failure landed: one new trip');
  home.answer();
  await retry;
});
