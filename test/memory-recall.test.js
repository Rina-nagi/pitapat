'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { boot, fs, normalizeAgent, os, path } = require('./routes-helpers.cjs');
const MemoryLibrary = require('../src/lib/memory-library');
const MemoryRecallLog = require('../src/lib/MemoryRecallLog');
const RetractService = require('../src/lib/retract-service');
const pick = require('../kit/core/memory/selectRecall');

const scope = { workspaceId: 'desk', partition: '' };
const LOG = '/api/workspaces/desk/memory/recall-log';
const OLD = '【记忆库翻出来的旧事，不是她刚说的话】';
const ASK = '北海道下雪了吗';

function entry(id, triggers, overrides) {
  return { id, triggers, aliases: [], status: 'current', createdAt: '2025-01-01', ...overrides };
}
function select(entries, message, overrides) {
  return pick({ entries, message, seen: new Set(), lastAt: null, now: Date.parse('2026-01-01'), ...overrides });
}

test('同范围只有 current、触发词和共享判定的长别名进入召回', () => {
  const entries = [entry(1, ['北海道'], { status: 'review' }),
    entry(2, [], { aliases: ['北海道', 'abcdefghijk'] }),
    entry(3, [], { aliases: ['北海道木屋旅行', 'abcdefghijkl'], antiTriggers: ['北海道'] })];
  assert.deepEqual(select(entries, ASK), { surfaced: [], blocked: [] });
  const { surfaced } = select(entries, '北海道木屋旅行 ABCDEFGHIJKL');
  assert.deepEqual(surfaced[0].hits, [
    { kind: 'long_alias', word: '北海道木屋旅行' }, { kind: 'long_alias', word: 'abcdefghijkl' },
  ]);
});

test('分不清：所有钥匙共用就全挡，有独用命中的那条能浮', () => {
  const a = entry(1, ['北海道']);
  const b = entry(2, ['北海道', '雪屋']);
  assert.deepEqual(select([a, b], ASK), { surfaced: [], blocked: [1, 2].map(entryId => ({
    entryId, reason: 'shared_word', word: '北海道',
  })) });
  const mixed = select([a, b], '北海道雪屋好吗');
  assert.equal(mixed.surfaced[0].entry.id, 2);
  assert.equal(mixed.blocked[0].reason, 'shared_word');
});

test('一句只浮一条：按命中数、独用触发词、最长触发词、有效日期、id', () => {
  const wins = (a, b) => {
    const result = select([a, b], '北海道雪屋雪地札幌木屋之旅热汤泉');
    assert.deepEqual(result.surfaced.map(hit => hit.entry.id), [a.id]);
    assert.deepEqual(result.blocked, [{ entryId: b.id, reason: 'per_turn_limit' }]);
  };
  wins(entry(1, ['雪屋', '雪地']), entry(2, ['北海道']));
  wins(entry(1, ['雪屋']), entry(2, [], { aliases: ['札幌木屋之旅'] }));
  wins(entry(1, ['北海道']), entry(2, ['雪屋']));
  wins(entry(1, ['雪屋'], { happenedAt: '2025-03-09' }),
    entry(2, ['雪地'], { happenedAt: '非日期', createdAt: '2025-02-09' }));
  wins(entry(2, ['雪屋']), entry(1, ['雪地']));
});

async function fixture(t, overrides = {}, { realRunner = false, config = {}, second = {}, memory } = {}) {
  const workspaces = [{ id: 'desk', displayName: '这里', workDir: os.tmpdir(), ...(memory ? { memory } : {}) },
    { id: 'other', displayName: '别处', workDir: os.tmpdir() }];
  const agents = [
    { id: 'one', displayName: '窗一', transport: 'local', runner: 'claude', workspace: 'desk', compactKind: 'companion', ...overrides },
    { id: 'two', displayName: '窗二', transport: 'local', runner: 'claude', workspace: 'desk', compactKind: 'companion', ...second },
  ];
  const h = await boot(t, agents.map(cfg => normalizeAgent(cfg, workspaces)), config, { agents, workspaces });
  const rt = h.ctx.manager.runtime('one');
  const sent = [];
  let useInterjection = false;
  let commands = [];
  rt.readCommands = async () => ({ known: true, commands });
  const capture = (message, options, via) => {
    sent.push({ message, options, via });
    return Promise.resolve({ text: '', localSessionId: rt.ensureLocalSession() });
  };
  if (!realRunner) {
    t.mock.method(rt, 'send', (message, options) => capture(message, options, 'send'));
    t.mock.method(rt, 'interject', (message, options) => useInterjection ? capture(message, options, 'interject') : null);
  }
  const library = new MemoryLibrary({ store: h.ctx.store, archive: { exportFor: () => [] } });
  const seed = (items, target = scope) => library.write(target, items, { source: 'import' }).map(row => {
    assert.ok(row.id, JSON.stringify(row));
    return row.id;
  });
  const chat = async (message = ASK, extra) => {
    const response = await h.call('POST', '/api/agent/one/chat', { message, ...extra });
    assert.equal(response.status, 200, JSON.stringify(response));
    return sent.at(-1);
  };
  const rounds = async (suffix = '') => {
    const result = await h.call('GET', LOG + suffix);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.body.rounds;
  };
  return { ...h, rt, seed, chat, rounds, db: h.ctx.store.db, sent,
    interject: () => { useInterjection = true; }, commands: list => { commands = list; } };
}

function snow(overrides) {
  return { triggers: ['北海道'], content: '那年在木屋过冬，窗外是白桦林。', ...overrides };
}

test('工作区召回关着：条目和原话都不翻、召回记录不多一轮；再开照常', async (t) => {
  const h = await fixture(t, {}, { memory: { recall: false } });
  h.seed([snow()]);
  assert.equal((await h.chat()).message, ASK);
  assert.deepEqual(await h.rounds(), []);
  h.rt.cfg = { ...h.rt.cfg, memory: { library: true, recall: true } };
  assert.ok((await h.chat()).message.startsWith(OLD));
  assert.equal((await h.rounds()).length, 1);
});

test('工作窗口不召回', async (t) => {
  const h = await fixture(t, { compactKind: 'work' });
  h.seed([snow()]);
  assert.equal((await h.chat()).message, ASK);
  assert.deepEqual(await h.rounds(), []);
});

test('ACP 窗口也召回：翻出来的拼在她那句前面', async (t) => {
  const h = await fixture(t, { runner: 'acp', acp: { provider: 'kiro', command: 'not-spawned' } });
  h.seed([snow()]);
  assert.ok((await h.chat()).message.startsWith(OLD));
  assert.equal((await h.rounds()).length, 1);
});

test('命令不召回', async (t) => {
  const h = await fixture(t, { runner: 'pi', pi: { provider: 'fake', model: 'fake' } });
  h.seed([snow()]);
  h.commands([{ name: 'usage', execution: 'local' }]);
  const { status } = await h.call('POST', '/api/agent/one/command', { command: '/usage 北海道' });
  assert.equal(status, 200);
  assert.equal(h.sent.at(-1).message, '/usage 北海道');
  assert.deepEqual(await h.rounds(), []);
});

for (const [label, delivery] of [['群消息', 'group'], ['心跳', 'lifetick']]) {
  test(`${label}不召回`, async (t) => {
    const h = await fixture(t);
    h.seed([snow()]);
    assert.equal((await h.chat(ASK, { delivery })).message, ASK);
    assert.deepEqual(await h.rounds(), []);
  });
}

test('后台轮不召回', async (t) => {
  const h = await fixture(t);
  h.seed([snow()]);
  await h.ctx.manager.sendBackgroundMessage('one', ASK, { caller: 'order:nudge', showReply: false });
  assert.equal(h.sent.at(-1).message, ASK);
  assert.deepEqual(await h.rounds(), []);
});

test('不够四字、无命中、别的工作区、待审：不查到旧事也不留记录', async (t) => {
  const h = await fixture(t);
  assert.equal((await h.chat()).message, ASK);
  h.seed([snow()]);
  h.seed([{ content: '滑雪后来到山脚的拉面馆', triggers: ['雪拉面'] }], { ...scope, workspaceId: 'other' });
  const [review] = h.seed([{ content: '桥上的灯泡刚刚换好。', triggers: ['旧灯泡'] }]);
  h.db.prepare("UPDATE memory_entries SET status = 'review' WHERE id = ?").run(review);
  assert.equal((await h.chat('旧灯泡换了吗')).message, '旧灯泡换了吗');
  assert.equal((await h.chat('北。海 道🎿')).message, '北。海 道🎿');
  assert.equal((await h.chat('雪拉面好吃吗')).message, '雪拉面好吃吗');
  assert.equal((await h.chat('去吃晚饭好吗')).message, '去吃晚饭好吗');
  assert.deepEqual(await h.rounds(), []);
});

test('北海道！去掉标点只有三字，命中钥匙也不召回、不记监控', async (t) => {
  const h = await fixture(t);
  h.seed([snow()]);
  assert.equal((await h.chat('北海道！')).message, '北海道！');
  assert.deepEqual(await h.rounds(), []);
});

test('插话和工作+陪伴走原私聊；监控只存元数据，原话只在消息表', async (t) => {
  const h = await fixture(t, { compactKind: 'work-companion' });
  const content = '🎿'.repeat(300) + '不可在前缀出现的内部尾巴';
  const ask = ASK + '🧤'.repeat(120);
  const [id] = h.seed([snow({ content, happenedAt: '2024-02-01', title: '木屋', focus: '旅行' })]);
  h.interject();
  h.ctx.telegram.emit('message', { agent: 'one', text: ask, updateId: 42 });
  const delivered = h.sent.at(-1);
  assert.equal(delivered.via, 'interject');
  assert.equal(delivered.options.caller, 'dm:telegram');
  assert.equal(delivered.message, `${OLD}\n· 2024-02-01｜木屋：${'🎿'.repeat(300)}\n\n${ask}`);
  const [row] = await h.rounds();
  assert.equal(row.mode, 'keys');
  assert.equal(row.windowName, '窗一');
  assert.equal(row.messageExcerpt, Array.from(ask).slice(0, 120).join(''));
  assert.deepEqual(row.surfaced, [{ entryId: id, title: '木屋', focus: '旅行', hits: [{ kind: 'trigger', word: '北海道' }] }]);
  assert.equal(h.db.prepare('SELECT content FROM messages WHERE id = ?').get(row.messageId).content, ask);
  for (const table of ['memory_recall_log', 'memory_recall_window_state']) {
    const persisted = JSON.stringify(h.db.prepare(`SELECT * FROM ${table}`).all());
    assert.ok(!persisted.includes(ASK) && !persisted.includes('🎿') && !persisted.includes('内部尾巴'));
  }
});

test('本段已浮优先于冷却；冷却挡不同的条目，提旧事照浮', async (t) => {
  const h = await fixture(t);
  const [, stove] = h.seed([snow(), { triggers: ['围炉'], content: '围着铁炉烤干手套、煮大麦茶。' }]);
  assert.ok((await h.chat()).message.startsWith(OLD));
  assert.equal((await h.chat()).message, ASK);
  assert.equal((await h.rounds())[0].blocked[0].reason, 'already_surfaced');
  assert.equal((await h.chat('要围炉烤火吗')).message, '要围炉烤火吗');
  assert.equal((await h.rounds())[0].blocked[0].reason, 'cooldown');
  const revisiting = '你还记得围炉吗';
  assert.ok((await h.chat(revisiting)).message.startsWith(OLD));
  const [latest] = await h.rounds();
  assert.equal(latest.messageExcerpt, revisiting);
  assert.deepEqual(latest.surfaced.map(hit => hit.entryId), [stove]);
  assert.deepEqual(latest.blocked, []);
});

test('同一窗段 A 浮过，段 B 再浮时只保留段 B 的行为记录', async (t) => {
  const h = await fixture(t);
  const [a, b] = h.seed([snow(), { triggers: ['围炉'], content: '围着火炉烤橘子。' }]);
  assert.ok((await h.chat()).message.startsWith(OLD));
  const state = h.db.prepare('SELECT local_session_id, entry_id FROM memory_recall_window_state WHERE window_id = ?');
  const oldSession = h.rt.localSessionId;
  assert.ok(oldSession);
  assert.deepEqual(state.all('one').map(row => [row.local_session_id, row.entry_id]), [[oldSession, a]]);
  h.rt.newSession();
  assert.ok((await h.chat('你还记得围炉吗')).message.startsWith(OLD));
  assert.ok(h.rt.localSessionId && h.rt.localSessionId !== oldSession);
  assert.deepEqual(state.all('one').map(row => [row.local_session_id, row.entry_id]), [[h.rt.localSessionId, b]]);
  assert.deepEqual((await h.rounds()).map(row => row.surfaced[0].entryId), [b, a]);
});

test('陪伴 exec 无会话也正常浮现并记账；冷却仍挡，提旧事不误判本段已浮', async (t) => {
  const h = await fixture(t, { runner: 'exec',
    exec: { command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'] } }, { realRunner: true });
  const [id] = h.seed([snow()]);
  const replies = h.db.prepare("SELECT content FROM messages WHERE channel = 'dm-one' AND role = 'assistant' ORDER BY id");
  async function echo(message, count) {
    await h.chat(message);
    const stop = Date.now() + 8_000;
    while (Date.now() < stop) {
      const row = replies.all()[count - 1];
      if (row) return row.content;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`exec did not echo prompt ${count}`);
  }
  assert.equal(await echo(ASK, 1), `${OLD}\n· ${snow().content}\n\n${ASK}`);
  assert.equal(await echo(ASK, 2), ASK);
  const past = '还记得北海道那次下雪吗';
  assert.equal(await echo(past, 3), `${OLD}\n· ${snow().content}\n\n${past}`);
  assert.equal(h.rt.localSessionId, null);
  const rounds = await h.rounds();
  assert.equal(rounds.length, 3);
  assert.deepEqual(rounds.map(row => row.messageExcerpt), [past, ASK, ASK]);
  assert.deepEqual(rounds.map(row => row.surfaced.map(hit => hit.entryId)), [[id], [], [id]]);
  assert.equal(rounds[1].blocked[0].reason, 'cooldown');
  assert.deepEqual(h.db.prepare('SELECT local_session_id FROM memory_recall_log ORDER BY id').all()
    .map(row => row.local_session_id), [null, null, null]);
});

test('旧事三栏含换行，投递仍是恰好两行，库里的原字段不变', async (t) => {
  const h = await fixture(t);
  const details = { happenedAt: '冬天\r\n下旬', title: '老木屋\u2028窗边',
    content: '山里的雪\n\n盖住白桦树\r第二天化了' };
  h.seed([snow(details)]);
  assert.equal((await h.chat()).message, `${OLD}\n· 冬天 下旬｜老木屋 窗边：山里的雪 盖住白桦树 第二天化了\n\n${ASK}`);
  const { body } = await h.call('GET', '/api/workspaces/desk/memory');
  const stored = body.entries[0];
  for (const [key, value] of Object.entries(details)) assert.equal(stored[key], value);
});

for (const [field, detail, line] of [
  ['没有日期', { title: '木屋' }, `木屋：${snow().content}`],
  ['没有标题', { happenedAt: '2024-02-01' }, `2024-02-01｜${snow().content}`],
]) {
  test(`${field}的旧事不留对应分隔符`, async (t) => {
    const h = await fixture(t);
    h.seed([snow(detail)]);
    assert.equal((await h.chat()).message, `${OLD}\n· ${line}\n\n${ASK}`);
  });
}

test('记忆库读失败只报固定诊断，照常递话', async (t) => {
  const h = await fixture(t);
  const log = t.mock.method(h.ctx.logbook, 'append', () => {});
  t.mock.method(MemoryLibrary.prototype, 'list', () => { throw new Error(`${ASK} 禁止记录的正文`); });
  assert.equal((await h.chat()).message, ASK);
  const warnings = log.mock.calls.map(call => call.arguments[0]).filter(line => line.kind === 'memory-recall');
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /北海道|禁止记录的正文/);
});

test('记行为状态失败回退原话，且事务不留下监控假记录', async (t) => {
  const h = await fixture(t);
  h.seed([snow()]);
  await h.rounds();
  h.db.exec(`CREATE TRIGGER refuse_state BEFORE INSERT ON memory_recall_window_state
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  assert.equal((await h.chat()).message, ASK);
  assert.deepEqual(await h.rounds(), []);
  h.db.exec('DROP TRIGGER refuse_state');
  assert.ok((await h.chat()).message.startsWith(OLD));
});

test('另一窗裁掉旧监控行，本段已浮仍不浮；监控限量及倒序', async (t) => {
  const h = await fixture(t);
  const [id] = h.seed([snow()]);
  await h.chat();
  const [first] = await h.rounds();
  const monitor = new MemoryRecallLog(h.ctx.store);
  for (let n = 0; n < 1000; n++) {
    monitor.record({ scope, windowId: 'two', localSessionId: 'two-session', messageId: n + 100,
      messageAt: first.at, at: first.at,
      surfaced: [], blocked: [{ entryId: id, reason: 'cooldown' }] });
  }
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM memory_recall_log').get().n, 1000);
  assert.equal(h.db.prepare('SELECT id FROM memory_recall_log WHERE id = ?').get(first.id), undefined);
  assert.equal((await h.rounds()).length, 50);
  const recent = await h.rounds('?limit=1000');
  assert.equal(recent.length, 200);
  assert.ok(recent[0].id > recent.at(-1).id);
  assert.equal((await h.chat()).message, ASK);
  assert.equal(h.db.prepare("SELECT blocked FROM memory_recall_log WHERE window_id = 'one'").get().blocked,
    JSON.stringify([{ entryId: id, reason: 'already_surfaced' }]));
});

test('旧监控表升级只加可空原话频道：旧行不回填，仍按原执行窗频道读', (t) => {
  const store = require('../src/db').open(':memory:');
  t.after(() => store.close());
  const db = store.db;
  db.exec(`CREATE TABLE memory_recall_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
    partition TEXT NOT NULL, workspace_id TEXT NOT NULL, window_id TEXT NOT NULL,
    local_session_id TEXT, message_id INTEGER NOT NULL, message_at TEXT NOT NULL,
    mode TEXT NOT NULL, error_code TEXT, surfaced TEXT NOT NULL, blocked TEXT NOT NULL,
    raw TEXT NOT NULL DEFAULT '[]')`);
  const at = '2026-01-01T00:00:00.000Z';
  const messageId = Number(store.msg.insert.run('dm-one', 'user', ASK, at, '{}').lastInsertRowid);
  db.prepare(`INSERT INTO memory_recall_log
    (at, partition, workspace_id, window_id, message_id, message_at, mode, surfaced, blocked)
    VALUES (?, ?, ?, ?, ?, ?, 'keys', '[]', '[]')`).run(at, scope.partition, scope.workspaceId, 'one', messageId, at);
  const before = db.prepare('SELECT * FROM memory_recall_log').get();
  const monitor = new MemoryRecallLog(store);
  const after = db.prepare('SELECT * FROM memory_recall_log').get();
  assert.equal(after.message_channel, null);
  for (const [key, value] of Object.entries(before)) assert.equal(after[key], value);
  assert.equal(db.prepare('PRAGMA table_info(memory_recall_log)').all()
    .find(column => column.name === 'message_channel').notnull, 0);
  assert.equal(monitor.list(scope, 1)[0].message, ASK);
  db.prepare('UPDATE messages SET channel = ? WHERE id = ?').run('dm-two', messageId);
  assert.equal(monitor.list(scope, 1)[0].message, null);
  db.prepare('UPDATE messages SET channel = ? WHERE id = ?').run('dm-one', messageId);
  assert.equal(new MemoryRecallLog(store).list(scope, 1)[0].message, ASK);
});

test('监控没有原行（或行号被复用）、条目已删均回 null', async (t) => {
  const h = await fixture(t);
  const [id] = h.seed([snow({ title: '木屋', focus: '旅行' })]);
  await h.chat();
  const [{ messageId }] = await h.rounds();
  const at = h.db.prepare('SELECT ts FROM messages WHERE id = ?').get(messageId).ts;
  h.ctx.conversationArchive.repository.deleteMessages('one', [messageId]);
  assert.equal((await h.rounds())[0].messageExcerpt, null);
  const reuse = h.db.prepare('INSERT OR REPLACE INTO messages (id, channel, role, content, ts) VALUES (?, ?, ?, ?, ?)');
  for (const [channel, role, ts] of [['dm-two', 'user', at], ['dm-one', 'assistant', at], ['dm-one', 'user', '2099-01-01']]) {
    reuse.run(messageId, channel, role, '不该显示的新行', ts);
    assert.equal((await h.rounds())[0].messageExcerpt, null);
  }
  assert.equal((await h.call('DELETE', `/api/workspaces/desk/memory/${id}`)).status, 200);
  const [row] = await h.rounds();
  assert.equal(row.surfaced[0].title, null);
  assert.equal(row.surfaced[0].focus, null);
});

function memberFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-member-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fake-memory-home' }), { mode: 0o600 });
  return fixture(t, { homeIdentity: { id: 'home-desk', name: '家里测试窗', aliases: [] } }, {
    config: { homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1', tokenFile } },
  });
}

test('家连不上时成员监控与记忆读口同回503，不再叫她回家那台看', async (t) => {
  const h = await memberFixture(t);
  const read = await h.call('GET', LOG);
  assert.equal(read.status, 503);
  assert.deepEqual(read.body, { code: 'home_unreachable', error: '家里的记忆库这次没连上，请等家连通后再试。' });
  assert.deepEqual(await h.call('GET', '/api/workspaces/desk/memory'), read);
});

test('监控拒绝含远端窗的工作区，和记忆读口回法相同', async (t) => {
  const h = await fixture(t, {}, { second: { transport: 'remote' } });
  const read = await h.call('GET', LOG);
  assert.equal(read.status, 409);
  assert.equal(read.body.code, 'not_local');
  assert.deepEqual(await h.call('GET', '/api/workspaces/desk/memory'), read);
});

test('成员机重新生成旧本地回合进入真私聊投递，仍不召回、不记监控', async (t) => {
  const h = await memberFixture(t);
  h.seed([snow()]);
  // 只替代已成功撤回的结果，重新发送走实际 HTTP 路由和投递。
  t.mock.method(RetractService.prototype, 'retract', async (_id, _messageId, operation, onRemoved) => {
    assert.equal(operation, 'regenerate');
    const result = { text: ASK, attachments: [], rounds: 1, manifest: { messageIds: [1] } };
    await onRemoved(result);
    return result;
  });
  const reply = await h.call('POST', '/api/agent/one/rounds/regenerate', { messageId: 1 });
  assert.equal(reply.status, 200, JSON.stringify(reply));
  assert.equal(h.sent.at(-1).message, ASK);
  assert.deepEqual(new MemoryRecallLog(h.ctx.store).list(scope, 1), []);
});

test('监控口沿原权限：窗口令牌、设备钥匙拒绝，未知工作区 404', async (t) => {
  const h = await fixture(t);
  const issued = await h.call('POST', '/api/device-keys', { name: 'fixture', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  assert.ok(issued.body.key);
  assert.equal((await h.call('GET', LOG, undefined, { token: h.ctx.scopedTokens.create('one') })).status, 403);
  assert.equal((await h.call('GET', LOG, undefined, { token: issued.body.key })).status, 403);
  assert.equal((await h.call('GET', LOG.replace('/desk/', '/missing/'))).status, 404);
});
