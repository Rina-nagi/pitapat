'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { open } = require('../src/db');
const sessionIndex = require('../src/lib/session-index');
const perms = require('./permission-fixture');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');

const tempDirs = new Set();
test.after(() => {
  const failures = [];
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      let left = [];
      try { left = fs.readdirSync(dir); } catch { /* 已经没了 */ }
      failures.push(`删临时目录 ${dir} 时 ${error.code || error.message}；里面剩 [${left.join(',') || '空'}]`);
    }
  }
  tempDirs.clear();
  if (failures.length) throw new Error(failures.join('\n'));
});

function tmpWorkDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-'));
  tempDirs.add(dir);
  return dir;
}

function entry(over = {}) {
  return {
    localSessionId: 'local-1',
    sessionId: 'cli-1',
    title: null,
    startedAt: '2026-11-14T01:00:00.000Z',
    lastActiveAt: '2026-11-14T02:00:00.000Z',
    runner: 'pi',
    ...over,
  };
}

const ORDER_NAMES = { 'APP-1': '把标题行写进会话', 'APP-2': null };
const orderTitles = async ids => new Map(ids.map(id => [id, ORDER_NAMES[id] ?? null]));

function noDb() {
  return { prepare() { return { all: () => [] }; } };
}

async function sessionRows({ current, ...options }) {
  const page = await sessionIndex.listSessions({ ...options, current: null, currentLocalSessionId: current });
  return page.sessions;
}

test('titleNames reads the line under ## 标题 and splits names on /', () => {
  assert.deepEqual(
    sessionIndex.titleNames('```\n## 标题\n鼠标换窗 / APP-804 记单\n\n## 正在做\n干活\n```'),
    ['鼠标换窗', 'APP-804 记单']);
  assert.deepEqual(sessionIndex.titleNames('## 正在做\n没有标题节'), []);
  assert.deepEqual(sessionIndex.titleNames('## 标题\n\n## 正在做\n跳过空行找不到行'), []);
  assert.deepEqual(sessionIndex.titleNames(null), []);
});

test('listSessions composes model-written names, compact blocks, and dedupes', async (t) => {
  const workDir = tmpWorkDir(t);
  const handoff = path.join(workDir, 'handoff.md');
  fs.writeFileSync(handoff, '## 标题\n换窗交接一行\n\n## 正在做\n正文\n');
  const compactDir = path.join(workDir, '.mousecrew', 'compact', 'mouse');
  fs.mkdirSync(path.join(compactDir, 'retired'), { recursive: true });
  const live = path.join(compactDir, 'block-a.md');
  const retired = path.join(compactDir, 'retired', 'block-b.md');
  fs.writeFileSync(live, '## 标题\n压缩块甲 / 换窗交接一行\n\n## 手上的事·详情\n…\n');
  fs.writeFileSync(retired, '## 标题\n压缩块乙\n\n## 手上的事·详情\n…\n');
  fs.utimesSync(live, new Date('2026-11-14T01:10:00Z'), new Date('2026-11-14T01:10:00Z'));
  fs.utimesSync(retired, new Date('2026-11-14T01:50:00Z'), new Date('2026-11-14T01:50:00Z'));
  // 另一段会话期间的块不归这段
  const outside = path.join(compactDir, 'block-old.md');
  fs.writeFileSync(outside, '## 标题\n别的段的\n');
  fs.utimesSync(outside, new Date('2026-11-13T01:00:00Z'), new Date('2026-11-13T01:00:00Z'));

  const listed = [entry({ handoffFile: handoff })];
  const sessions = await sessionRows({
    listed, current: null,
    config: { id: 'mouse', workDir },
    orderTitles, db: noDb(),
  });
  assert.equal(sessions.length, 1);
  // 压缩块按时间先后（甲、乙），换窗那份最后；「换窗交接一行」在块甲和交接里都出现 → 去重。
  assert.equal(sessions[0].title, '压缩块甲 / 换窗交接一行 / 压缩块乙');
  assert.equal(sessions[0].handoff, 'written');
  assert.deepEqual(sessions[0].orders, []);
});

test('a compaction written while the session is still open counts toward its title (B4)', async (t) => {
  const workDir = tmpWorkDir(t);
  const compactDir = path.join(workDir, '.mousecrew', 'compact', 'mouse');
  fs.mkdirSync(compactDir, { recursive: true });
  // 01:00 开段、01:10 消息结束、01:20 压缩——段还开着，块归这段。
  const block = path.join(compactDir, 'block-late.md');
  fs.writeFileSync(block, '## 标题\n开段后压的\n\n## 手上的事·详情\n…\n');
  fs.utimesSync(block, new Date('2026-11-14T01:20:00Z'), new Date('2026-11-14T01:20:00Z'));
  const open = entry({ lastActiveAt: '2026-11-14T01:10:00.000Z' });
  const sessions = await sessionRows({
    listed: [open], current: open.localSessionId,
    config: { id: 'mouse', workDir }, orderTitles, db: noDb(), q: null,
  });
  assert.equal(sessions[0].title, '开段后压的');
  // 下一段开了以后，同一时间段里新落的块归下一段。
  const next = entry({ localSessionId: 'later', sessionId: 'c-later',
    startedAt: '2026-11-14T01:30:00.000Z', lastActiveAt: '2026-11-14T01:40:00.000Z' });
  const after = await sessionRows({
    listed: [open, next], current: 'later',
    config: { id: 'mouse', workDir }, orderTitles, db: noDb(),
  });
  const closed = after.find(row => row.localSessionId === open.localSessionId);
  assert.equal(closed.title, '开段后压的');
});

test('title falls back through stored title, first order name, then the time range', async (t) => {
  const workDir = tmpWorkDir(t);
  const config = { id: 'mouse', workDir };
  const named = await sessionRows({
    listed: [entry({ title: '她说的一句人话' })],
    current: null, config, orderTitles, db: noDb(),
  });
  assert.equal(named[0].title, '她说的一句人话');

  const ordered = await sessionRows({
    listed: [entry({ orderIds: ['APP-2', 'APP-1'] })],
    current: null, config, orderTitles, db: noDb(),
  });
  assert.deepEqual(ordered[0].orders,
    [{ id: 'APP-2', title: null }, { id: 'APP-1', title: '把标题行写进会话' }]);
  // 单名不拼进标题；取不到名的第一单落单号
  assert.equal(ordered[0].title, 'APP-2');

  const bare = await sessionRows({
    listed: [entry({ localSessionId: 's', sessionId: 'c' })],
    current: null, config, orderTitles, db: noDb(),
  });
  assert.equal(bare[0].title, '2026-11-14 01:00 ～ 2026-11-14 02:00');
});

test('a session that only ever received deliveries says which kind', async (t) => {
  const workDir = tmpWorkDir(t);
  const store = open(path.join(workDir, 'crew.db'));
  t.after(() => store.close());
  const add = store.db.prepare('INSERT INTO messages (channel, role, content, ts, metadata) VALUES (?, ?, ?, ?, ?)');
  const tick = JSON.stringify({ type: 'delivery', delivery: 'lifetick', localSessionId: 'local-1' });
  add.run('dm-mouse', 'user', '心跳', 't1', tick);
  add.run('dm-mouse', 'user', '心跳', 't2', tick);
  add.run('dm-mouse', 'assistant', '回话', 't3', JSON.stringify({ localSessionId: 'local-1' }));
  add.run('dm-mouse', 'user', '心跳', 't4', JSON.stringify({ type: 'delivery', delivery: 'lifetick', localSessionId: 'local-2' }));
  add.run('dm-mouse', 'user', '人说的话', 't5', JSON.stringify({ localSessionId: 'local-2' }));
  add.run('dm-other', 'user', '人说的话', 't6', JSON.stringify({ localSessionId: 'local-1' }));
  const listed = [
    entry(),
    entry({ localSessionId: 'local-2', sessionId: 'cli-2',
      startedAt: '2026-11-14T03:00:00.000Z', lastActiveAt: '2026-11-14T04:00:00.000Z' }),
  ];
  let queries = 0;
  const counted = { prepare: (sql) => { queries += 1; return store.db.prepare(sql); } };
  const sessions = await sessionRows({
    listed, current: null, config: { id: 'mouse', workDir }, orderTitles, db: counted,
  });
  const titleOf = id => sessions.find(s => s.localSessionId === id).title;
  assert.equal(titleOf('local-1'), '2026-11-14 01:00 ～ 2026-11-14 02:00（只收过心跳）');
  assert.equal(titleOf('local-2'), '2026-11-14 03:00 ～ 2026-11-14 04:00');
  assert.equal(queries, 1, 'the listing should read the channel once, not once per session');
});

test('q matches title, order id and name, and the handoff body; case-insensitive', async (t) => {
  const workDir = tmpWorkDir(t);
  const handoff = path.join(workDir, 'handoff.md');
  fs.writeFileSync(handoff, '## 标题\n上一窗\n\n## 正在做\n藏着独门暗号的卡\n');
  const listed = [
    entry({ localSessionId: 'a', sessionId: 'ca', title: '甲会话', handoffFile: handoff }),
    entry({ localSessionId: 'b', sessionId: 'cb', title: '乙会话', orderIds: ['SAMPLE-1'] }),
  ];
  const base = { listed, current: null, config: { id: 'mouse', workDir }, db: noDb(),
    orderTitles: async ids => new Map(ids.map(id => [id, '把标题行写进会话'])) };
  assert.equal((await sessionRows({ ...base, q: '乙' })).length, 1);
  assert.equal((await sessionRows({ ...base, q: 'sample-1' }))[0].localSessionId, 'b');
  assert.equal((await sessionRows({ ...base, q: '标题行写进会话' }))[0].localSessionId, 'b');
  const bodyHit = await sessionRows({ ...base, q: '独门暗号' });
  assert.equal(bodyHit.length, 1);
  assert.equal(bodyHit[0].localSessionId, 'a');
  assert.equal((await sessionRows({ ...base, q: '哪里都没有的词' })).length, 0);
});

test('handoff status: open for the live session, written/none after it ends', async (t) => {
  const workDir = tmpWorkDir(t);
  const handoff = path.join(workDir, 'handoff.md');
  fs.writeFileSync(handoff, '## 标题\n甲\n\n## 正在做\n会传下去的那段\n\n## 手上的事·详情\n不会传的那段\n');
  const listed = [
    entry({ localSessionId: 'live', sessionId: 'lc' }),
    entry({ localSessionId: 'written', sessionId: 'wc', handoffFile: handoff }),
    entry({ localSessionId: 'gone', sessionId: 'gc' }),
    entry({ localSessionId: 'broken', sessionId: 'bc', handoffFile: path.join(workDir, 'missing.md') }),
  ];
  const sessions = await sessionRows({
    listed, current: 'live',
    config: { id: 'mouse', workDir }, orderTitles, db: noDb(),
  });
  assert.deepEqual(sessions.map(s => [s.localSessionId, s.handoff]), [
    ['broken', 'none'], ['gone', 'none'], ['live', 'open'], ['written', 'written'],
  ]);

  const text = sessionIndex.readHandoffText(fs, listed[1]);
  assert.equal(text.status, 'written');
  // 和换窗注入同一把刀：详情那节不进来
  assert.match(text.text, /会传下去的那段/);
  assert.doesNotMatch(text.text, /不会传的那段/);
});

// 老代码读新字：照改过的 mousecrew-compact-work skill 写出来的交接（四节
// 之前多一行 ## 标题），喂给 pi-handoff-content.validate——老校验只认
// 四节都在、顺序对，多出的节名放行。
test('the old handoff validator accepts the new ## 标题 section', () => {
  const { validate } = require('../src/lib/pi-handoff-content');
  const text = [
    '这是这一窗。', '',
    '## 标题', 'APP-804 会话索引', '',
    '## 正在做', '接着写', '',
    '## 不属于哪件事的话', '无', '',
    '## 手上还有', '无', '',
    '## 想到但没深入的', '无',
  ].join('\n');
  const { productsFor } = require('../src/lib/handoff-products');
  const accepted = validate({ stopReason: 'stop', content: [{ type: 'text', text }] }, productsFor('work')[0]);
  assert.ok(accepted.text, JSON.stringify(accepted));
});

// 同样：照改过的 mousecrew-compact skill 写出来的压缩块（## 标题 在最前），
// 走真入口 onBeforeCompact——校验只认「手上的事·详情」节和它之前非空。
test('the old compaction gate accepts a block carrying ## 标题', async (t) => {
  const SelfCompaction = require('../kit/core/self-compaction/SelfCompaction');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-index-sc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of [
    ['skill.md', '---\nname: x\ndescription: f\n---\nBODY'],
    ['reminder.md', 'REMINDER'],
    ['location.md', 'FULL {{file}} PREV {{previous}} S {{sessionFile}}'],
    ['fallback.md', 'FB {{full}}'],
    ['session.jsonl', '{}\n'],
  ]) fs.writeFileSync(path.join(root, name), body);
  const subject = new SelfCompaction({
    directory: path.join(root, 'compact'), skillPath: path.join(root, 'skill.md'),
    reminderPath: path.join(root, 'reminder.md'), locationPath: path.join(root, 'location.md'),
    fallbackPath: path.join(root, 'fallback.md'), openingHandoffFile: path.join(root, 'opening.md'),
    now: () => Date.now(),
  });
  const block = [
    '## 标题', 'APP-804 会话索引 / 原话库', '',
    '## 正在做', '接着干', '',
    '## 不属于哪件事的话', '无', '',
    '## 手上还有', '无', '',
    '## 手上的事·详情', '详情卡',
  ].join('\n');
  const result = await subject.onBeforeCompact({
    reason: 'threshold',
    preparation: { firstKeptEntryId: 'kept', tokensBefore: 20_000 },
    branchEntries: [],
    contextMessages: [{ role: 'system', content: 'SYS' }],
    model: { id: 'm', api: 'openai-codex-responses', contextWindow: 100_000, maxTokens: 100_000 },
    sessionId: 's', signal: new AbortController().signal,
    sessionFile: path.join(root, 'session.jsonl'),
    complete: async () => ({ content: [{ type: 'text', text: block }], usage: { totalTokens: 42 } }),
    systemPrompt: 'SYS', tools: [],
  });
  assert.ok(result?.compaction, JSON.stringify(result));
});

// 端到端：会话列表接口多出来的三格 + ?q + 交接口子。
test('GET sessions returns title/orders/handoff, ?q filters, the handoff route cuts like the injection', async (t) => {
  const crew = [normalizeAgent({
    id: 'mouse', transport: 'local', runner: 'pi', workDir: '/tmp/session-index-agent',
  })];
  const { call, dir } = await boot(t, crew);
  const handoff = path.join(dir, 'handoff.md');
  fs.writeFileSync(handoff, '## 标题\n上一窗\n\n## 正在做\n正文里有独门暗号\n');
  const plainHandoff = path.join(dir, 'plain-handoff.md');
  fs.writeFileSync(plainHandoff, '## 正在做\n没有标题行的交接\n');
  const made = await call('POST', '/api/orders', {
    title: '按词搜得到我', assignee: 'mouse', actor: 'human',
  });
  const orderId = made.body?.data?.id || made.body?.id;
  assert.ok(orderId, JSON.stringify(made.body));
  fs.writeFileSync(path.join(dir, 'session_mouse.json'), JSON.stringify({
    sessionId: null,
    sessions: [
      { localSessionId: 'ended', sessionId: 'c-ended', title: null,
        startedAt: '2026-11-14T01:00:00Z', lastActiveAt: '2026-11-14T02:00:00Z',
        runner: 'pi', orderIds: [orderId], handoffFile: handoff },
      { localSessionId: 'plain', sessionId: 'c-plain', title: '第一句人话',
        startedAt: '2026-11-14T03:00:00Z', lastActiveAt: '2026-11-14T03:30:00Z', runner: 'pi',
        handoffFile: plainHandoff },
      { localSessionId: 'closed', sessionId: 'c-closed', title: null,
        startedAt: '2026-11-14T04:00:00Z', lastActiveAt: '2026-11-14T04:30:00Z', runner: 'pi' },
    ],
  }));
  const listed = await call('GET', '/api/agents/mouse/sessions');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  // 原接口字段照常回：桌面/手机的「当前」标记和入门向导换窗确认靠它（B2）
  assert.ok(Object.hasOwn(listed.body, 'currentLocalSessionId'));
  assert.ok(Object.hasOwn(listed.body, 'current'));
  const ended = listed.body.sessions.find(s => s.localSessionId === 'ended');
  const plain = listed.body.sessions.find(s => s.localSessionId === 'plain');
  assert.equal(ended.handoff, 'written');
  assert.deepEqual(ended.orders, [{ id: orderId, title: '按词搜得到我' }]);
  // 模型写的行（交接文件里的 ## 标题）最优先
  assert.equal(ended.title, '上一窗');
  // 没有标题行、有现 title ⇒ 现 title
  assert.equal(plain.title, '第一句人话');
  assert.equal(plain.handoff, 'written');

  // ?q：交接正文里的词命中结束那段；单名命中带单那段
  const byBody = await call('GET', '/api/agents/mouse/sessions?q=' + encodeURIComponent('独门暗号'));
  assert.deepEqual(byBody.body.sessions.map(s => s.localSessionId), ['ended']);
  const byOrder = await call('GET', '/api/agents/mouse/sessions?q=' + encodeURIComponent('搜得到我'));
  assert.deepEqual(byOrder.body.sessions.map(s => s.localSessionId), ['ended']);

  const read = await call('GET', '/api/agents/mouse/sessions/ended/handoff');
  assert.deepEqual(read.status, 200);
  assert.equal(read.body.status, 'written');
  assert.match(read.body.text, /独门暗号/);
  const missing = await call('GET', '/api/agents/mouse/sessions/closed/handoff');
  assert.deepEqual(missing.body, { status: 'none' });
});

test('readHandoffText never leaks a path in the none answers', async (t) => {
  const workDir = tmpWorkDir(t);
  const unreadable = path.join(workDir, 'locked.md');
  fs.writeFileSync(unreadable, '内容');
  const answer = perms.restricting(unreadable, 0o000, 0o600,
    () => sessionIndex.readHandoffText(fs, entry({ handoffFile: unreadable })));
  assert.equal(answer.status, 'none');
  assert.equal(answer.text, undefined);
  assert.doesNotMatch(JSON.stringify(answer), /locked\.md/);
  const gone = path.join(workDir, 'gone.md');
  fs.writeFileSync(gone, '内容');
  fs.unlinkSync(gone);
  const deleted = sessionIndex.readHandoffText(fs, entry({ handoffFile: gone }));
  assert.equal(deleted.status, 'none');
  assert.equal(deleted.text, undefined);
  assert.doesNotMatch(JSON.stringify(deleted), /gone\.md/);
});

test('listSessions asks for every order title in one call and maps them back per session', async (t) => {
  const workDir = tmpWorkDir(t);
  const ids = Array.from({ length: 12 }, (_, index) => `ORD-${index + 1}`);
  const asked = [];
  const titlesOf = async (list) => {
    asked.push(list);
    return new Map(list.map(id => [id, id === 'ORD-3' ? null : `单名 ${id}`]));
  };
  const listed = ids.map((_, index) => entry({
    localSessionId: `local-${index}`,
    sessionId: `cli-${index}`,
    startedAt: new Date(Date.UTC(2026, 10, 14, index)).toISOString(),
    lastActiveAt: new Date(Date.UTC(2026, 10, 14, index, 30)).toISOString(),
    orderIds: [ids[index], ids[(index + 1) % ids.length], ids[index]],
  }));
  const sessions = await sessionRows({
    listed, current: null, config: { id: 'mouse', workDir }, orderTitles: titlesOf, db: noDb(),
  });
  assert.equal(asked.length, 1);
  assert.deepEqual([...new Set(asked[0])].sort(), [...ids].sort());
  const titleOf = id => (id === 'ORD-3' ? null : `单名 ${id}`);
  for (const session of sessions) {
    const index = Number(session.localSessionId.slice('local-'.length));
    const expected = [ids[index], ids[(index + 1) % ids.length], ids[index]];
    assert.deepEqual(session.orders, expected.map(id => ({ id, title: titleOf(id) })));
  }
});

const largeLedger = (length, overrides = () => ({})) => Array.from({ length }, (_, i) => entry({
  localSessionId: `local-${String(i).padStart(4, '0')}`, sessionId: `cli-${i}`,
  startedAt: new Date(Date.UTC(2026, 10, 14, 0, i)).toISOString(), ...overrides(i),
}));

async function pageOf(listed, options = {}) {
  return sessionIndex.listSessions({ listed, config: { id: 'mouse' }, orderTitles, ...options });
}

test('1000 sessions: first page only reads 50 titles, visits compact directories and handoffs once, and preserves off-page bounds', async t => {
  const workDir = tmpWorkDir(t);
  const compact = path.join(workDir, '.mousecrew', 'compact', 'mouse');
  const retired = path.join(compact, 'retired');
  fs.mkdirSync(retired, { recursive: true });
  const listed = largeLedger(1000, i => ({ orderIds: [`ORD-${i}`], handoffFile: path.join(workDir, `handoff-${i}.md`) }));
  for (const item of listed) fs.writeFileSync(item.handoffFile, '## 标题\n交接名字\n');
  for (const [name, relativeMinute, dir] of [['kept', 49.5, compact], ['boundary', 50, compact], ['offpage', 50.5, retired]]) {
    const file = path.join(dir, `${name}.md`), at = new Date(Date.UTC(2026, 10, 14) + relativeMinute * 60_000);
    fs.writeFileSync(file, `## 标题\n${name}\n`); fs.utimesSync(file, at, at);
  }
  const reads = [], dirs = [], asked = [], dbArgs = [];
  const fsImpl = { ...fs, readdirSync(dir, ...args) { dirs.push(dir); return fs.readdirSync(dir, ...args); },
    readFileSync(file, ...args) { reads.push(file); return fs.readFileSync(file, ...args); } };
  const store = open(path.join(workDir, 'crew.db'));
  t.after(() => store.close());
  const page = await pageOf(listed, { config: { id: 'mouse', workDir }, fsImpl,
    orderTitles: async ids => { asked.push(ids); return orderTitles(ids); },
    db: { prepare(sql) { const query = store.db.prepare(sql); return { all(...args) { dbArgs.push(args); return query.all(...args); } }; } },
  });
  assert.equal(page.total, 1000);
  assert.equal(page.sessions.length, 50);
  assert.ok(page.nextCursor);
  assert.deepEqual(asked, [listed.slice(0, 50).flatMap(row => row.orderIds)]);
  assert.deepEqual(dbArgs, [['dm-mouse', JSON.stringify(listed.slice(0, 50).map(row => row.localSessionId))]]);
  assert.deepEqual(dirs, [compact, retired]);
  assert.deepEqual(reads.filter(file => file.includes('handoff-')), listed.slice(0, 50).map(row => row.handoffFile));
  assert.deepEqual(reads.filter(file => !file.includes('handoff-')), [path.join(compact, 'kept.md')]);
  assert.equal(page.sessions.at(-1).title, 'kept / 交接名字');
});

test('a locked older database serves the same first session page and seeks by both keys after reopening', async t => {
  const dbPath = path.join(tmpWorkDir(t), 'crew.db');
  const listed = largeLedger(150);
  const old = open(dbPath);
  try {
    old.db.exec('DROP INDEX IF EXISTS idx_messages_session; BEGIN');
    const add = old.db.prepare("INSERT INTO messages (channel, role, content, metadata) VALUES (?, ?, '', ?)");
    for (const { localSessionId } of listed) {
      const delivery = JSON.stringify({ localSessionId, type: 'delivery', delivery: 'lifetick' });
      for (let i = 0; i < 10; i++) add.run('dm-mouse', 'user', delivery);
    }
    const another = JSON.stringify({ localSessionId: listed[0].localSessionId });
    add.run('dm-other', 'user', another);
    add.run('dm-mouse', 'assistant', another);
    add.run('dm-mouse', 'user', '{');
    old.db.exec('COMMIT');
  } finally { old.close(); }

  const readPage = async () => {
    const store = open(dbPath);
    try {
      const plans = [], messageRows = [];
      const db = { prepare(sql) { return { all(...args) {
        plans.push(...store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail));
        const rows = store.db.prepare(sql).all(...args);
        messageRows.push(...rows);
        return rows;
      } }; } };
      const page = await pageOf(listed, { db });
      const expected = listed.slice(0, 50).map(row => row.localSessionId);
      assert.deepEqual(page.sessions.map(row => row.localSessionId), expected);
      assert.ok(page.sessions.every(row => row.title.endsWith('（只收过心跳）')));
      assert.equal(messageRows.length, 500);
      assert.deepEqual([...new Set(messageRows.map(row => row.localSessionId))].sort(), expected);
      return { page, plan: plans.join('\n') };
    } finally { store.close(); }
  };
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const lock = new DatabaseSync(dbPath);
  let whileLocked;
  try {
    lock.exec('BEGIN IMMEDIATE');
    whileLocked = await readPage();
    assert.doesNotMatch(whileLocked.plan, /idx_messages_session/);
  } finally { lock.close(); }

  const reopened = await readPage();
  assert.deepEqual(reopened.page, whileLocked.page);
  assert.match(reopened.plan, /SEARCH messages USING INDEX idx_messages_session \(channel=\? AND <expr>=\?\)/);
  assert.equal(stderr.mock.callCount(), 1);
  assert.match(stderr.mock.calls[0].arguments[0], /^会话记录索引[^\n]*下次开库重试。\n$/);
});

test('search stops after scanning 200 misses, continues a sparse search and stops again at 50 hits', async () => {
  const listed = largeLedger(260, i => ({ title: i < 200 ? '不匹配' : 'Needle', orderIds: [`ORD-${i}`] }));
  const asked = [];
  const fetch = async (cursor) => pageOf(listed, { q: 'needle', cursor, orderTitles: async ids => { asked.push(...ids); return orderTitles(ids); } });
  const first = await fetch();
  assert.deepEqual(first.sessions, []);
  assert.ok(first.nextCursor);
  assert.deepEqual(asked.splice(0), listed.slice(0, 200).flatMap(row => row.orderIds));
  const second = await fetch(first.nextCursor);
  assert.deepEqual(second.sessions.map(row => row.localSessionId), listed.slice(200, 250).map(row => row.localSessionId));
  assert.deepEqual(asked.splice(0), listed.slice(200, 250).flatMap(row => row.orderIds));
  const third = await fetch(second.nextCursor);
  assert.deepEqual(third.sessions.map(row => row.localSessionId), listed.slice(250).map(row => row.localSessionId));
  assert.equal(third.nextCursor, null);
});

function searchReads(t, listed, hits) {
  const store = open(path.join(tmpWorkDir(t), 'crew.db'));
  t.after(() => store.close());
  const sessionReads = [], titleReads = [];
  const db = { prepare(sql) { const query = store.db.prepare(sql); return { all(channel, ids) {
    sessionReads.push(JSON.parse(ids));
    return query.all(channel, ids);
  } }; } };
  const orderTitles = async ids => {
    titleReads.push(ids);
    return new Map(ids.map(id => [id, hits(Number(id.slice(4))) ? 'needle' : 'miss']));
  };
  return {
    fetch: cursor => pageOf(listed, { q: 'needle', cursor, db, orderTitles }),
    assertBatches(...batches) {
      assert.equal(sessionReads.length, batches.length, 'SQLite reads');
      assert.equal(titleReads.length, batches.length, 'order title reads');
      assert.deepEqual(sessionReads.splice(0), batches.map(rows => rows.map(row => row.localSessionId)));
      assert.deepEqual(titleReads.splice(0), batches.map(rows => rows.flatMap(row => row.orderIds)));
    },
  };
}

test('49 hits followed by misses search 200 sessions in four batches', async t => {
  const listed = largeLedger(220, i => ({ orderIds: [`ORD-${i}`] }));
  const search = searchReads(t, listed, i => i < 49 || i === 200);
  const first = await search.fetch();
  assert.deepEqual(first.sessions.map(row => row.localSessionId), listed.slice(0, 49).map(row => row.localSessionId));
  search.assertBatches(listed.slice(0, 50), listed.slice(50, 100), listed.slice(100, 150), listed.slice(150, 200));
  assert.ok(first.nextCursor);
  const second = await search.fetch(first.nextCursor);
  assert.deepEqual(second.sessions.map(row => row.localSessionId), [listed[200].localSessionId]);
  search.assertBatches(listed.slice(200));
  assert.equal(second.nextCursor, null);
});

test('a hit at session 51 stops search after two batches and the next page starts at session 52', async t => {
  const listed = largeLedger(150, i => ({ orderIds: [`ORD-${i}`] }));
  const search = searchReads(t, listed, i => i > 0);
  const first = await search.fetch();
  assert.deepEqual(first.sessions.map(row => row.localSessionId), listed.slice(1, 51).map(row => row.localSessionId));
  search.assertBatches(listed.slice(0, 50), listed.slice(50, 100));
  assert.ok(first.nextCursor);
  const second = await search.fetch(first.nextCursor);
  assert.deepEqual(second.sessions.map(row => row.localSessionId), listed.slice(51, 101).map(row => row.localSessionId));
  search.assertBatches(listed.slice(51, 101));
});

test('GET sessions pages across tied timestamps and rejects invalid or out-of-scope cursors even if the anchor changes', async t => {
  const { call, dir } = await boot(t, ['mouse', 'other'].map(id => normalizeAgent({ id, transport: 'local', runner: 'pi', workDir: path.join(os.tmpdir(), `session-page-${id}`) })));
  const sessions = largeLedger(120, i => ({ title: `会话 ${i}` }));
  const current = sessions.at(-1);
  const save = () => fs.writeFileSync(path.join(dir, 'session_mouse.json'), JSON.stringify({
    sessions, sessionId: current.sessionId, localSessionId: current.localSessionId,
  }));
  save();
  const url = '/api/agents/mouse/sessions';
  const first = await call('GET', url);
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 120);
  assert.equal(first.body.current, current.sessionId);
  assert.equal(first.body.currentTitle, current.title);
  assert.equal(first.body.sessions.length, 50);
  const query = `?cursor=${encodeURIComponent(first.body.nextCursor)}`;
  const second = await call('GET', url + query);
  assert.equal(second.status, 200);
  const third = await call('GET', url + '?cursor=' + encodeURIComponent(second.body.nextCursor));
  assert.equal(third.status, 200);
  assert.equal(third.body.nextCursor, null);
  const all = [...first.body.sessions, ...second.body.sessions, ...third.body.sessions];
  assert.deepEqual(all.map(row => row.localSessionId), sessions.map(row => row.localSessionId));
  for (const bad of [url + '?cursor=', url + '?cursor=!', url + query + '&q=不同', '/api/agents/other/sessions' + query]) {
    const reply = await call('GET', bad);
    assert.equal(reply.status, 400);
    assert.equal(reply.body.code, 'invalid_cursor');
  }
  const moved = [...sessions];
  moved[49] = { ...moved[49], lastActiveAt: '2026-11-22T23:00:00Z' };
  const afterMove = await pageOf(moved, { cursor: first.body.nextCursor });
  assert.deepEqual(afterMove.sessions.map(row => row.localSessionId), second.body.sessions.map(row => row.localSessionId));
});
