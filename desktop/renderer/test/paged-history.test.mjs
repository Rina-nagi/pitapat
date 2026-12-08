import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyHeld, mergeLatest, prependPage, markFailed, markReading, trim, appendRow, PAGE_CAP_ROWS } from '../src/pagedHistory.js';

const row = id => ({ id, content: 'c' + id, ts: '2026-01-01T00:00:' + String(id).padStart(2, '0'), role: 'assistant', metadata: '{}' });
const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
const idOf = r => r.id;

test('mergeLatest 第一回：拿着的就是最近一页，older 记住', () => {
  const held = mergeLatest(emptyHeld(), rows(1, 200), 'T1', idOf);
  assert.equal(held.rows.length, 200);
  assert.equal(held.older, 'T1');
  assert.deepEqual(held.segments.map(s => s.firstId), [1]);
});

test('往前翻一页插头上，拼起来不重不漏', () => {
  let held = mergeLatest(emptyHeld(), rows(201, 400), 'T1', idOf);
  held = prependPage(held, { messages: rows(1, 200), older: 'T2' }, idOf);
  assert.deepEqual(held.rows.map(idOf), rows(1, 400).map(idOf));
  assert.equal(held.older, 'T2');
  assert.deepEqual(held.segments.map(s => [s.firstId, s.olderAfter]), [[1, 'T2'], [201, 'T1']]);
});

test('mergeLatest 刷新：往前翻出的页和滑出最近页的条都活下来，重叠按新页', () => {
  let held = mergeLatest(emptyHeld(), rows(201, 400), 'T1', idOf);
  held = prependPage(held, { messages: rows(1, 200), older: 'T2' }, idOf);
  // 来了一条新消息 ⇒ 最近页往前滑一行（201 滑出），新页 202..401
  held = mergeLatest(held, rows(202, 401), 'T3', idOf);
  assert.deepEqual(held.rows.map(idOf), rows(1, 401).map(idOf));   // 201 还活着、不重不漏
  assert.equal(held.older, 'T2');   // 拿着的比新页深 ⇒ 深记号留着（T3 指的页 1..201 已经拿着）；新段头仍记 T3（裁剪回退用）
  assert.deepEqual(held.segments.map(s => [s.firstId, s.olderAfter]), [[1, 'T2'], [201, 'T1'], [202, 'T3']]);   // 滑出最近页的 201 自己成段，段头记着当年读它的 T1（裁了能接回去）
});

test('mergeLatest 接不上（换会话/缺口）：整串换新的，旧行不糊上去', () => {
  let held = mergeLatest(emptyHeld(), rows(201, 400), 'T1', idOf);
  held = prependPage(held, { messages: rows(1, 200), older: 'T2' }, idOf);
  held = mergeLatest(held, rows(900, 950), 'T9', idOf);   // 全新一串，和拿着的接不上
  assert.deepEqual(held.rows.map(idOf), rows(900, 950).map(idOf));
  assert.equal(held.older, 'T9');
});

// C-002 一/二转正（预验 4155 的 trim-loop / grow）：往前读那一路不裁（刚拼上的就是最老那段，当场裁会同一页反复读）；
// 裁只在刷新那一路。假口子：before='B' 拿回 B 之前的 200 行，到头 older=null。
test('连读 10 页：每页 before 都不一样、直到 null；刷新裁回上限、older 跟着改，再往前翻接得上', () => {
  const fetchPage = before => { const b = Number(before); const lo = Math.max(b - 200, 1); return { messages: rows(lo, b - 1), older: lo > 1 ? String(lo) : null }; };
  let held = mergeLatest(emptyHeld(), rows(1801, 2000), '1801', idOf);
  const requested = [];
  while (held.older != null && requested.length < 10) {
    requested.push(held.older);
    held = prependPage(held, fetchPage(held.older), idOf);   // 读更早这一路：不裁
  }
  assert.equal(held.rows.length, 2000);   // 10 页都拼上了
  assert.equal(new Set(requested).size, requested.length);   // 每页 before 都不一样（rev1 反复读同一页 ⇒ 红）
  assert.equal(held.older, null);   // 一直读到头
  // 回到底下、刷新一次（最近页往前滑了 1 条）⇒ 裁回上限，older 跟着改
  held = mergeLatest(held, rows(1802, 2001), '1802', idOf, new Set([2001]));
  assert.ok(held.rows.length <= PAGE_CAP_ROWS, `裁回上限：${held.rows.length}`);
  assert.equal(held.older, String(held.rows[0].id));   // older 指着拿着的最老那条之前
  held = prependPage(held, fetchPage(held.older), idOf);   // 再往前翻接得上
  for (let i = 1; i < held.rows.length; i++) assert.equal(held.rows[i].id, held.rows[i - 1].id + 1);   // 没缺口
});

// C-002 二转正（预验 4155 的 grow）：不往前翻、只来新消息 ⇒ 拿着的也不能一直涨（刷新并完就裁）
test('不往前翻也一直来新的：刷新 2000 次 ⇒ 拿着的不超上限（同一套规矩）', () => {
  let held = mergeLatest(emptyHeld(), rows(801, 1000), 'b801', idOf);
  for (let last = 1001; last <= 3000; last++) held = mergeLatest(held, rows(last - 199, last), `b${last - 199}`, idOf);
  assert.ok(held.rows.length <= PAGE_CAP_ROWS, `拿着的不超上限：${held.rows.length}`);
  assert.equal(held.rows.at(-1).id, 3000);   // 最新的在
  for (let i = 1; i < held.rows.length; i++) assert.equal(held.rows[i].id, held.rows[i - 1].id + 1);   // 没缺口
});

test('mergeLatest 不动 reading：在飞的读更早不被刷新冲掉，回来（成或败）才放（C-002）', () => {
  let held = mergeLatest(emptyHeld(), rows(201, 400), 'T1', idOf);
  held = markReading(held);
  held = mergeLatest(held, rows(202, 401), 'T3', idOf);
  assert.equal(held.reading, true);   // 刷新碰「正在读」⇒ 连触顶不会再发一次
  held = prependPage(held, { messages: rows(1, 200), older: 'T0' }, idOf);   // 在飞的那次落地才放
  assert.equal(held.reading, false);
});

test('trim：要保的段是最老那段且超上限 ⇒ 一行不裁（C-001 二，宁可超上限）', () => {
  const cap = PAGE_CAP_ROWS;
  let held = mergeLatest(emptyHeld(), rows(cap + 1, cap + 200), 'T1', idOf);   // 最近页 200 行
  held = prependPage(held, { messages: rows(1, cap), older: 'T2' }, idOf);     // 往前一页 1000 行 ⇒ 共 1200 超 cap
  assert.equal(held.rows.length, cap + 200);
  const trimmed = trim(held, idOf, new Set([42]));   // 要保的在最老那段（1..cap）
  assert.equal(trimmed.rows.length, cap + 200);   // 一行不裁
  assert.equal(trimmed.older, 'T2');
  const freed = trim(held, idOf, new Set([cap + 150]));   // 要保的在最近那段 ⇒ 最老那段裁掉、记号退 T1（= 重读被裁段）
  assert.equal(freed.rows.length, 200);
  assert.deepEqual(freed.rows.map(idOf), rows(cap + 1, cap + 200).map(idOf));
  assert.equal(freed.older, 'T1');
});

test('prependPage 空页（越过最早）：串不动，older 归零', () => {
  let held = mergeLatest(emptyHeld(), rows(1, 50), 'T1', idOf);
  held = prependPage(held, { messages: [], older: null }, idOf);
  assert.equal(held.rows.length, 50);
  assert.equal(held.older, null);
});

test('prependPage 去重：页尾和串头重叠不双份', () => {
  let held = mergeLatest(emptyHeld(), rows(101, 200), 'T1', idOf);
  held = prependPage(held, { messages: rows(50, 105), older: null }, idOf);   // 101-105 重叠
  assert.deepEqual(held.rows.map(idOf), rows(50, 200).map(idOf));
});

test('身份不是数的也行（家里群 homeMessageId 是字符串）', () => {
  const hrow = n => ({ homeMessageId: 'h' + n, content: 'x' });
  const hIdOf = r => r.homeMessageId;
  let held = mergeLatest(emptyHeld(), [hrow(3), hrow(4)], 'T1', hIdOf);
  held = prependPage(held, { messages: [hrow(1), hrow(2)], older: null }, hIdOf);
  assert.deepEqual(held.rows.map(hIdOf), ['h1', 'h2', 'h3', 'h4']);
  held = mergeLatest(held, [hrow(4), hrow(5)], 'T4', hIdOf);
  assert.deepEqual(held.rows.map(hIdOf), ['h1', 'h2', 'h3', 'h4', 'h5']);
  assert.equal(held.older, null);   // 往前翻到过底（null）⇒ 刷新不把记号复活
});

test('markReading/markFailed 状态机：一条不动', () => {
  let held = mergeLatest(emptyHeld(), rows(1, 50), 'T1', idOf);
  held = markReading(held);
  assert.deepEqual([held.reading, held.failed], [true, false]);
  held = markFailed(held);
  assert.deepEqual([held.reading, held.failed], [false, true]);
  assert.equal(held.rows.length, 50);
});

test('trim 整段裁最老的，older 退回新段头那回带回来的记号；保护段不裁', () => {
  let held = emptyHeld();
  // 造 6 段 ×200 行 = 1200 行 > cap 1000
  held = mergeLatest(held, rows(1001, 1200), 'TL', idOf);
  for (let p = 0; p < 5; p++) held = prependPage(held, { messages: rows(1001 - (p + 1) * 200, 1000 - p * 200), older: 'T' + p }, idOf);
  assert.equal(held.rows.length, 1200);
  held = trim(held, idOf);
  assert.equal(held.rows.length, 1000);          // 裁掉最老一段（1-200）
  assert.equal(held.segments[0].firstId, 201);
  assert.equal(held.older, held.segments[0].olderAfter);   // 重读 1-200 那页的记号
  // 保护：记着的那条在最老段里 ⇒ 不裁
  held = emptyHeld();
  held = mergeLatest(held, rows(1001, 1200), 'TL', idOf);
  for (let p = 0; p < 5; p++) held = prependPage(held, { messages: rows(1001 - (p + 1) * 200, 1000 - p * 200), older: 'T' + p }, idOf);
  held = trim(held, idOf, new Set([50]));
  assert.equal(held.rows.length, 1200);
});

test('mergeLatest 变异锚点：整串换掉（不留旧行）就是今天的行为，本函数不许这样', () => {
  let held = mergeLatest(emptyHeld(), rows(201, 400), 'T1', idOf);
  held = prependPage(held, { messages: rows(1, 200), older: 'T2' }, idOf);
  held = mergeLatest(held, rows(201, 400), 'T1b', idOf);
  assert.equal(held.rows.length, 400);   // 要是整串换掉这里只剩 200 ⇒ 红
});

test('appendRow：新行挂尾巴、同身份原位换、没 id 的行按 fallback 认', () => {
  let held = emptyHeld();
  held = appendRow(held, row(1), idOf);
  held = appendRow(held, row(2), idOf);
  assert.deepEqual(held.rows.map(r => r.id), [1, 2]);
  held = appendRow(held, { id: 1, content: '改' }, idOf);
  assert.deepEqual(held.rows.map(r => r.content), ['改', 'c2']);
  held = appendRow(held, { uuid: 'x' }, idOf, r => r.uuid ?? null);
  held = appendRow(held, { uuid: 'x' }, idOf, r => r.uuid ?? null);
  assert.equal(held.rows.length, 3);   // fallback 认 uuid：重放不重复
});

// B3/R3-B1 的底座：只剩一段还超上限（直播一行一行追加上来的）⇒ 从最老那头按行裁。
// 记号不透明，本文件裁完不动 older——家里群那头的「裁完 older 跟着新串头改」在 homeGroupState（C-004 一），
// 由 home-group-state 的真实入口测试守；单聊/工单群这段路够不着（刷新每次只并一页添一段）。
test('trim 只剩一段还超上限 ⇒ 按行从最老那头裁，older 不动（记号不透明，铸不出新头的），要保的行在哪停在哪', () => {
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));
  const idOf = r => r.id;
  let held = mergeLatest(emptyHeld(), rows(1, 200), 'b1', idOf);   // 一段 1..200
  for (const one of rows(201, 1300)) held = trim(appendRow(held, one, idOf), idOf);   // 直播一条条来
  assert.ok(held.rows.length <= PAGE_CAP_ROWS, `裁回上限：${held.rows.length}`);
  assert.equal(held.rows.at(-1).id, 1300, '最新的在');
  assert.equal(held.rows[0].id, 301);
  assert.equal(held.older, 'b1', 'older 不动（不透明记号铸不出新的；家里群由 homeGroupState 改，C-004 一）');
  for (let i = 1; i < held.rows.length; i++) assert.equal(held.rows[i].id, held.rows[i - 1].id + 1, '没缺口');
  // 要保的行在最老那头 ⇒ 裁到它前面就停
  let kept = mergeLatest(emptyHeld(), rows(1, 200), 'b1', idOf);
  for (const one of rows(201, 1300)) kept = trim(appendRow(kept, one, idOf), idOf, new Set([kept.rows[0].id]));
  assert.ok(kept.rows.length > PAGE_CAP_ROWS || kept.rows[0].id === 1, '要保的最老一行在就一行不裁');
});

// C-004 五：一段都没有（空快照起 / 老家桥的行没 id，没记过段）⇒ 同一套按行裁，照样封顶
test('trim 一段都没有还超上限 ⇒ 也按行从最老那头裁（C-004 五：空快照起、没 id 的行照样封顶）', () => {
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));
  const idOf = r => r.id;
  let held = { ...emptyHeld(), rows: rows(1, 1300), older: null, segments: [] };   // 空快照起直播追加成的样子
  held = trim(held, idOf);
  assert.equal(held.rows.length, PAGE_CAP_ROWS, '裁回上限');
  assert.equal(held.rows[0].id, 301);
  assert.equal(held.rows.at(-1).id, 1300, '最新的在');
  assert.equal(held.older, null, '记号本来就 null：不动（家里群由 homeGroupState 改）');
  assert.deepEqual(held.segments, [], '没记过段 ⇒ 不造段');
  for (let i = 1; i < held.rows.length; i++) assert.equal(held.rows[i].id, held.rows[i - 1].id + 1, '没缺口');
  // 要保的挡住 ⇒ 一行不裁
  let kept = trim({ ...emptyHeld(), rows: rows(1, 1300), older: null, segments: [] }, idOf, new Set([1]));
  assert.equal(kept.rows.length, 1300, '要保的最老一行在 ⇒ 宁可超上限');
});

// B2 的底座：整串换（接不上/清空/老回包没 id）⇒ epoch 涨一代；重叠并上 ⇒ 不涨
test('mergeLatest 整串换代 ⇒ epoch 涨；重叠并上 ⇒ epoch 不动', () => {
  const idOf = r => r.id;
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));
  const first = mergeLatest(emptyHeld(), rows(1, 200), 'b1', idOf);
  assert.equal(first.epoch, 1, '空串接第一页算一代');
  const overlap = mergeLatest(first, rows(151, 350), 'b151', idOf);
  assert.equal(overlap.epoch, 1, '重叠并上不换代');
  const disjoint = mergeLatest(overlap, rows(1001, 1200), 'b1001', idOf);
  assert.equal(disjoint.epoch, 2, '接不上 ⇒ 整串换代');
  const noId = mergeLatest(disjoint, [{ content: 'x' }], 'b?', idOf);
  assert.equal(noId.epoch, 3, '老回包没 id ⇒ 整串替换也换代');
  const cleared = mergeLatest(noId, [], 'b?', idOf);
  assert.equal(cleared.epoch, 4, '清空也换代');
});
