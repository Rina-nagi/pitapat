import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const deferred = () => Promise.withResolvers();
// A thrown error with a status is the backend's answer; without one it is the network failing.
const answer = async read => { try { return Response.json(await read()); } catch (error) { if (error.status) return Response.json({ error: error.message, code: error.code }, { status: error.status }); throw error; } };

function backend() {
  let status = { one: { state: 'idle' }, two: { state: 'idle' } }, todo = { sessionId: 's1', items: [] }, todoReply, todoError, settingsError, sessionReply, statusReply, seat = { displayName: 'Example' };
  const reply = ({ route, options }) => {
    if (route.endsWith('/todo')) { const held = todoReply; todoReply = null; return answer(() => held ? held.promise : todoError ? Promise.reject(todoError) : structuredClone(todo)); }
    if (route.includes('/session/')) { const held = sessionReply; sessionReply = null; return answer(() => held ? held.promise : { ok: true }); }
    if (route.endsWith('/sessions')) return Response.json({ sessions: [] });
    if (route === '/api/agents/status') { const held = statusReply; statusReply = null; return answer(() => held ? held.promise : structuredClone(status)); }
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (route.endsWith('/seat')) return Response.json(structuredClone(seat));
    if (route.endsWith('/settings')) return answer(() => { if (settingsError) throw settingsError; return JSON.parse(options.body); });
    if (route.endsWith('/history')) return Response.json({ messages: [] });
    if (route.endsWith('/rounds')) return Response.json({ rounds: [] });
    if (route.endsWith('/background-tasks')) return Response.json({ sessionId: null, updatedAt: null, tasks: [] });
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
  };
  return { reply,
    setTodo(value) { todo = value; },
    setStatus(value) { status = value; },
    setSeat(value) { seat = value; },
    holdTodo() { todoReply = deferred(); return todoReply; },
    failTodo(value) { todoError = value; },
    failSettings(value) { settingsError = value; },
    holdSession() { sessionReply = deferred(); return sessionReply; },
    holdStatus() { statusReply = deferred(); return statusReply; },
  };
}
// The real hook on the real device client; the room feed connects on mount. A later connect is a drop and a reconnect.
async function harness(t, { active = 'one', before } = {}) {
  const fake = backend(); before?.(fake);
  const h = await crewHarness(t, { active, reply: fake.reply });
  return Object.assign(h, fake, {
    todoReads: () => h.requests.filter(request => request.route.endsWith('/todo')),
    async reopen() { await h.drop(); await h.reconnect({ reset: true }); },
    resolve: (held, value) => h.run(() => held.resolve(value)),
    reject: (held, error) => h.run(() => held.reject(error)),
  });
}

const listed = { one: { state: 'idle' }, two: { state: 'idle' } };
const list = (sessionId = 's1', title = 'Read requirements') => ({ sessionId, items: [{ title, status: 'in_progress' }], updatedAt: 100, turnsSinceUpdate: 0, lastReminderAt: null });
test('todo backfills only the active window and reconnect restores reminders', async t => {
  const h = await harness(t, { before: fake => fake.setTodo({ ...list(), turnsSinceUpdate: 12, lastReminderAt: 120 }) });
  assert.equal(h.crew().rooms.one.todo.items[0].title, 'Read requirements'); assert.equal(h.crew().rooms.one.todo.reminded, true);
  assert.equal(h.requests.some(request => request.route === '/api/agent/two/todo'), false);
  await h.drop(); h.setTodo({ ...list('s2', 'New work'), turnsSinceUpdate: 12, lastReminderAt: 130 }); await h.reconnect({ reset: true }); assert.equal(h.crew().rooms.one.todo.sessionId, 's2'); assert.equal(h.crew().rooms.one.todo.reminded, true);
  const group = await harness(t, { active: null }); assert.equal(group.crew().projectsReady, true); assert.equal(group.todoReads().length, 0);
});
test('live todo and reminder win over a delayed GET without another fetch', async t => {
  let held;
  const h = await harness(t, { before: fake => { held = fake.holdTodo(); } }); assert.equal(h.todoReads().length, 1, 'the first todo read is in flight');
  await h.event({ type: 'todo', ...list(), reminded: true, turnsSinceUpdate: 10 }); const count = h.todoReads().length;
  await h.resolve(held, list('old', 'Old work')); assert.equal(h.crew().rooms.one.todo.sessionId, 's1'); assert.equal(h.crew().rooms.one.todo.turnsSinceUpdate, 10); assert.equal(h.crew().rooms.one.todo.reminded, true);
  assert.equal(h.todoReads().length, count);
  await h.event({ type: 'todo', ...list(), reminded: false }); assert.equal(h.crew().rooms.one.todo.reminded, false);
});
test('session and seat events clear immediately and old reads cannot restore old tasks', async t => {
  const h = await harness(t, { before: fake => fake.setTodo(list()) }); const held = h.holdTodo(); await h.reopen();
  h.setTodo({ ...list('s2'), items: [] }); const fresh = h.holdTodo(); await h.event({ type: 'session', sessionId: 's2' }); assert.equal(h.crew().rooms.one.todo, null);
  await h.resolve(held, list()); assert.equal(h.crew().rooms.one.todo, null); await h.resolve(fresh, { ...list('s2'), items: [] }); assert.equal(h.crew().rooms.one.todo.items.length, 0);
  await h.event({ type: 'todo', ...list('s2') }); const stale = h.holdTodo(); await h.reopen(); const seat = h.holdTodo(); await h.event({ type: 'seat' }); assert.equal(h.crew().rooms.one.todo, null); await h.resolve(stale, list('s2')); assert.equal(h.crew().rooms.one.todo, null); await h.resolve(seat, { ...list('s3'), items: [] }); assert.equal(h.crew().rooms.one.todo.sessionId, 's3');
});
test('successful session action clears without SSE and does not erase a newer event', async t => {
  const h = await harness(t, { before: fake => fake.setTodo(list()) }); const held = h.holdTodo(); await h.call(crew => crew.changeSession('one')); assert.equal(h.crew().rooms.one.todo, null); await h.resolve(held, { ...list('s2'), items: [] });
  const post = h.holdSession(); let changing; await h.run(() => { changing = h.crew().changeSession('one'); }); await h.event({ type: 'todo', ...list('s3', 'Fresh work') }); const read = h.holdTodo(); await h.run(async () => { post.resolve({ ok: true }); await changing; }); assert.equal(h.crew().rooms.one.todo.items[0].title, 'Fresh work'); await h.resolve(read, list('s3', 'Fresh work'));
});
test('unavailable todo does not break chat, failed reconnect marks cached list, disposal ignores reads', async t => {
  const h = await harness(t, { before: fake => fake.failTodo(Error('Unavailable')) }); assert.equal(h.todoReads().length, 1, 'the failing todo read was made'); assert.equal(h.crew().notice, '');
  h.failTodo(null); h.setTodo(list()); await h.reopen(); h.failTodo(Error('Offline')); await h.reopen(); assert.equal(h.crew().rooms.one.todo.unavailable, true);
  h.failTodo(null); const held = h.holdTodo(); await h.reopen(); h.setTodo(list('s5')); await h.replaceClient(); assert.equal(h.crew().rooms.one.todo.sessionId, 's5');
  await h.resolve(held, list('s9')); assert.equal(h.crew().rooms.one.todo.sessionId, 's5');
  // The watched window is read live from the new client's store; a write from the old client only shows once it is no longer watched.
  await h.activate('two'); assert.equal(h.crew().rooms.one.todo.sessionId, 's5');
});

test('unrelated settings cannot discard a todo read, but server restart invalidates it', async t => {
  let read;
  const h = await harness(t, { before: fake => { read = fake.holdTodo(); } }); await h.event({ type: 'settings', permissions: 'ask' }); await h.resolve(read, list()); assert.equal(h.crew().rooms.one.todo.items.length, 1);
  const old = h.holdTodo(); await h.reopen(); await h.roster({ state: 'connecting' }); await h.resolve(old, list('stale')); assert.equal(h.crew().rooms.one.todo.sessionId, 's1'); assert.equal(h.crew().rooms.one.disconnected, true);
  h.setTodo({ ...list('fresh'), items: [] }); await h.roster({ state: 'ready' }); assert.equal(h.crew().rooms.one.todo.items.length, 0);
});

test('session events and successful session POSTs backfill persisted message boundaries', async t => {
  const h = await harness(t);
  const reads = () => h.requests.filter(request => request.route === '/api/agent/one/history' && request.url.search === '?limit=200').length;
  let before = reads(); await h.event({ type: 'session', reason: 'new', localSessionId: 'local-2', sessionNumber: 2 });
  assert.ok(reads() > before, 'SSE must backfill the persisted separator');
  before = reads(); await h.call(crew => crew.changeSession('one'));
  assert.ok(reads() > before, 'successful POST must recover the boundary even if its SSE was missed');
});


test('life settings read defaults and preserve new fields in PATCH/SSE updates', async t => {
  const h = await harness(t);
  assert.equal(h.crew().agents.one.compactKind, 'work');
  assert.equal(h.crew().agents.one.lifetick, false);
  assert.equal(h.crew().agents.one.wakeMessage, null);
  h.setSeat({ displayName: 'Example', compactKind: 'companion', lifetick: true, wakeMessage: 'new prompt', idleShutdown: false });
  await h.reopen();
  assert.equal(h.crew().agents.one.wakeMessage, 'new prompt');
  assert.equal(h.crew().agents.one.idleShutdown, false);
  // The seat re-read follows the status read; holding it shows what the PATCH reply and the event alone carry.
  h.setSeat({ displayName: 'Example', compactKind: 'work', lifetick: false, wakeMessage: null, idleShutdown: true });
  let held = h.holdStatus();
  await h.call(crew => crew.saveSettings('one', { compactKind: 'work', lifetick: false, wakeMessage: null, idleShutdown: true }));
  assert.equal(h.crew().agents.one.lifetick, false);
  assert.equal(h.crew().agents.one.idleShutdown, true);
  await h.resolve(held, listed);
  const patch = h.requests.find(request => request.route.endsWith('/settings'));
  assert.deepEqual(JSON.parse(patch.options.body), { compactKind: 'work', lifetick: false, wakeMessage: null, idleShutdown: true });
  h.setSeat({ displayName: 'Example', compactKind: 'work', lifetick: false, wakeMessage: null, idleShutdown: false });
  held = h.holdStatus();
  await h.event({ type: 'settings', compactKind: 'work', lifetick: false, wakeMessage: null, idleShutdown: false });
  assert.equal(h.crew().agents.one.wakeMessage, null);
  assert.equal(h.crew().agents.one.idleShutdown, false);
  await h.resolve(held, listed);
});

test('hold rejections keep backend words without changing other session failures', async t => {
  const quota = 'Kimi 额度用完了，壳子让它停到本机时间 2026/11/12 04:51 重置，到点自己接着跑；等不了就给它换个有额度的模型';
  const cyber = '窗口被判停着：换空会话点急救口（排着的话进新会话）；要接着干就在这个窗口亲手发一句';
  const unknown = '请求没有完成，请检查连接后重试；会话是否已切换，请查看会话记录。';
  for (const [status, code, message, expected, session] of [
    [409, 'quota_hold', quota, quota], [409, 'cybersecurity_hold', cyber, cyber],
    [409, 'agent_busy', 'agent is busy', '小机在忙，等它说完再洗脸。'],
    [409, 'agent_busy', 'agent is busy', '小机在忙，等它说完再切换会话。', 'old-local'],
    [500, 'quota_hold', quota, unknown], [undefined, undefined, 'offline', unknown],
  ]) {
    const h = await harness(t);
    const held = h.holdSession(); let changing; await h.run(() => { changing = h.crew().changeSession('one', session); });
    await h.reject(held, Object.assign(Error(message), { status, code }));
    assert.equal(await changing, false);
    assert.equal(h.crew().notice, expected);
    assert.equal(h.crew().rooms.one.sessionPending, false);
  }
});

test('session history POST uses localSessionId, never supplier sessionId', async t => {
  const h = await harness(t);
  assert.equal(await h.call(crew => crew.changeSession('one', 'local-window-session')), true);
  const request = h.requests.find(call => call.route.endsWith('/session/switch'));
  assert.deepEqual(JSON.parse(request.options.body), { localSessionId: 'local-window-session' });
});

test('wash phases are event-driven, results survive session events and a late request failure in system rows', async t => {
  const h = await harness(t);
  const held = h.holdSession(); let change; await h.run(() => { change = h.crew().changeSession('one'); });
  assert.equal(h.crew().rooms.one.sessionPending, true);
  assert.equal(h.crew().rooms.one.wash, null);
  assert.equal(await h.call(crew => crew.changeSession('one')), false);
  await h.event({ type: 'wash', phase: 'start' });
  assert.equal(h.crew().rooms.one.wash.text, '洗脸中…');
  await h.event({ type: 'wash', phase: 'rewrite', reason: 'invalid_file' });
  assert.equal(h.crew().rooms.one.wash.phase, 'start');
  assert.equal(h.crew().rooms.one.wash.text, '交接没写好（写出来的不是普通文件），正在让它重写');
  await h.event({ type: 'session', reason: 'wash', localSessionId: 'washed', sessionNumber: 2 });
  assert.equal(h.crew().rooms.one.wash.phase, 'start');
  await h.event({ type: 'wash', phase: 'done' });
  assert.equal(h.crew().rooms.one.messages.at(-1).washResult.text, '洗脸完成');
  await h.run(async () => { held.reject(Error('lost response')); assert.equal(await change, false); });
  assert.equal(h.crew().rooms.one.messages.at(-1).washResult.phase, 'done');
  assert.equal(h.crew().rooms.one.wash, null);
  assert.equal(h.crew().rooms.one.sessionPending, false);
  assert.ok(h.crew().rooms.one.messages.every(message => message.role === 'system' && (message.separator || message.washResult)));
  await h.event({ type: 'wash', phase: 'prewrite_failed', auto: true, reason: 'prewrite_stalled' });
  assert.equal(h.crew().rooms.one.messages.at(-1).washResult.text, '后台写交接没成（分叉十分钟没动静）。');
  await h.event({ type: 'wash', phase: 'skipped', auto: true, locked: true, reason: 'forge_failed' });
  assert.equal(h.crew().rooms.one.messages.at(-1).washResult.text, '这次自动洗脸没成（新会话没建成）。');
  for (const [reason, hint] of [['timeout', '写太久了'], ['no_file', '小机没写出来'], ['invalid_file', '写出来的不是普通文件'], ['empty_file', '写出来是空的'], ['stale_file', '文件不是这次写的'], ['forge_failed', '新会话没建成'], ['wash_failed', '出了点问题']]) {
    await h.event({ type: 'wash', phase: 'fallback', reason });
    assert.match(h.crew().rooms.one.messages.at(-1).washResult.text, new RegExp('洗脸没成功，开了个普通新会话：' + hint));
  }
  for (const [reason, hint] of [['timeout', '写太久了'], ['no_file', '小机没写出来'], ['invalid_file', '写出来的不是普通文件'], ['empty_file', '写出来是空的'], ['stale_file', '文件不是这次写的'], ['unknown_reason', '出了点问题'], [undefined, '出了点问题']]) {
    await h.event({ type: 'wash', phase: 'skipped', auto: true, ...(reason === undefined ? {} : { reason }) });
    assert.equal(h.crew().rooms.one.messages.at(-1).washResult.text, `这次自动洗脸没成（${hint}）。`);
  }
  await h.event({ type: 'wash', phase: 'rewrite', reason: 'empty_file' });
  assert.equal(h.crew().rooms.one.wash.phase, 'start');
  await h.drop();
  assert.equal(h.crew().rooms.one.wash, null);
  assert.equal(h.crew().rooms.one.messages.at(-1).washResult.text, '连接断开，暂时无法确认洗脸结果。请稍后查看会话记录。');
});

test('busy 409 and network failure release session action; an empty new session invents no wash', async t => {
  const h = await harness(t);
  await h.call(crew => crew.changeSession('one'));
  assert.equal(h.crew().rooms.one.wash, null);
  for (const status of [409, 500, undefined]) {
    const held = h.holdSession(); let changing; await h.run(() => { changing = h.crew().changeSession('one'); });
    if (status !== 409) await h.event({ type: 'wash', phase: 'start' });
    await h.reject(held, Object.assign(Error('internal detail'), { status }));
    assert.equal(await changing, false);
    assert.equal(h.crew().rooms.one.sessionPending, false);
    assert.notEqual(h.crew().rooms.one.wash?.phase, 'start');
    assert.match(h.crew().notice, status === 409 ? /小机在忙，等它说完再洗脸/ : /请求没有完成/);
    if (status !== 409) {
      assert.equal(h.crew().rooms.one.wash, null);
      assert.equal(h.crew().rooms.one.messages.at(-1).washResult.phase, 'unknown');
      assert.match(h.crew().rooms.one.messages.at(-1).washResult.text, /请求没有完成/);
    }
  }
});


test('real hook retains a transient compaction row through a reset, settles its end, and a drop marks the outcome unknown', async t => {
  const h = await harness(t);
  await h.event({ type: 'compaction', phase: 'start', reason: 'manual' });
  const id = h.crew().rooms.one.messages[0].id;
  await h.reopen(); // a reset re-reads history; the transient row survives, its outcome is unknown
  assert.equal(h.crew().rooms.one.messages.length, 1);
  assert.equal(h.crew().rooms.one.messages[0].compaction.phase, 'unknown');
  await h.event({ type: 'compaction', phase: 'end', ok: true, count: 1, tokensBefore: 42000, tokensAfter: null });
  assert.equal(h.crew().rooms.one.messages[0].id, id);
  assert.equal(h.crew().rooms.one.messages[0].compaction.phase, 'done');
  await h.event({ type: 'context', tokens: null, window: 200000 });
  assert.equal(h.crew().rooms.one.context.tokens, null);
  await h.event({ type: 'compaction', phase: 'start', reason: 'threshold' });
  await h.drop(); await h.reconnect({ reset: false });
  assert.equal(h.crew().rooms.one.messages[1].compaction.phase, 'unknown');
  assert.equal(h.crew().rooms.two.messages.length, 0);
  // Frames for a window the list does not name yet wait for the list; when it lands while the feed is down, the drop
  // has already passed, so closing that compaction falls to the reset.
  const late = h.holdStatus(); await h.poll();
  await h.event({ type: 'compaction', phase: 'start', reason: 'manual' }, 'three');
  await h.drop();
  const named = { ...listed, three: { state: 'idle' } };
  h.setStatus(named); await h.resolve(late, named);
  await h.reconnect({ reset: true }); await h.activate('three');
  assert.equal(h.crew().rooms.three.messages[0].compaction.phase, 'unknown');
});

test('real hook closes compaction on server loss', async t => {
  const h = await harness(t);
  await h.event({ type: 'compaction', phase: 'start', reason: 'manual' });
  await h.roster({ state: 'connecting' });
  assert.equal(h.crew().rooms.one.messages[0].compaction.phase, 'unknown');
  assert.equal(h.crew().rooms.two.messages.length, 0);
});

test('successful session switch without SSE closes old compaction but late POST cannot close a new one', async t => {
  const h = await harness(t);
  await h.event({ type: 'compaction', phase: 'start', reason: 'manual' });
  await h.call(crew => crew.changeSession('one'));
  assert.equal(h.crew().rooms.one.messages[0].compaction.phase, 'unknown');
  const held = h.holdSession(); let change; await h.run(() => { change = h.crew().changeSession('one'); });
  await h.event({ type: 'session', reason: 'new' });
  await h.event({ type: 'compaction', phase: 'start', reason: 'manual' });
  await h.run(async () => { held.resolve({ ok: true }); await change; });
  assert.equal(h.crew().rooms.one.messages.at(-1).compaction.phase, 'start');
});

test('connected SSE process exit and same-session restart settle the compaction notice', async t => {
  const h = await harness(t);
  const stream = h.world.streams.get('local:/api/agents/events');
  for (const state of ['starting', 'idle', 'busy']) await h.event({ type: 'state', state });
  await h.event({ type: 'compaction', phase: 'start', reason: 'threshold' });
  const id = h.crew().rooms.one.compactionId;
  await h.event({ type: 'state', state: 'error' });
  assert.equal(h.crew().rooms.one.messages[0].compaction.phase, 'unknown');
  for (const state of ['starting', 'idle', 'busy']) await h.event({ type: 'state', state });
  await h.event({ type: 'chunk', text: 'Recovered in the same session' });
  const current = h.crew().rooms.one;
  assert.equal(h.world.streams.get('local:/api/agents/events'), stream);
  assert.equal(current.disconnected, false);
  assert.equal(current.messages.find(m => m.id === id).compaction.phase, 'unknown');
  assert.equal(current.messages.some(m => m.compaction?.phase === 'start'), false);
  assert.equal(current.activity.phase, 'streaming');
});

test('automatic settings flow from seat, PATCH and SSE; rejected PATCH cannot flip a switch', async t => {
  const washRule = { modes: ['tokens'], fixedLimit: 200000, hintTokens: 200000, hintOnlyWhenOff: true };
  const h = await harness(t, { before: fake => fake.setSeat({ displayName: 'Example', washRule, autoWash: { enabled: false, by: 'tokens', limit: 200000 }, autoCompactAvailable: false }) });
  assert.equal(h.crew().agents.one.washRule.fixedLimit, 200000);
  assert.equal(h.crew().rooms.one.autoWash.enabled, false);
  await h.event({ type: 'session', localSessionId: 's1' });
  await h.event({ type: 'context', tokens: 200000, window: 256000 });
  assert.equal(h.crew().rooms.one.messages.filter(m => m.washHint).length, 1);
  await h.event({ type: 'compaction', phase: 'end', ok: true, count: 2 });
  assert.equal(h.crew().rooms.one.compactions, 2);
  // The seat re-read follows the status read; holding it shows what the PATCH reply and the event alone carry.
  h.setSeat({ displayName: 'Example', washRule, autoWash: { enabled: true, by: 'tokens', limit: 200000 }, autoCompact: true, autoCompactAvailable: true });
  const held = h.holdStatus();
  await h.call(crew => crew.saveSettings('one', { autoWash: { enabled: true, by: 'tokens', limit: 200000 } }));
  assert.equal(h.crew().agents.one.autoWash.enabled, true);
  assert.equal(h.crew().rooms.one.autoWash.enabled, true);
  await h.event({ type: 'settings', autoWash: { enabled: true, by: 'tokens', limit: 200000 }, autoCompact: true, autoCompactAvailable: true });
  assert.equal(h.crew().agents.one.autoCompact, true);
  assert.equal(h.crew().agents.one.autoCompactAvailable, true);
  await h.resolve(held, listed);
  h.failSettings(Object.assign(Error('规则已改变，请重新设置'), { status: 400 }));
  await assert.rejects(h.call(crew => crew.saveSettings('one', { autoCompact: false })), /规则已改变/);
  assert.equal(h.crew().agents.one.autoCompact, true);
});


test('status-only read-only rules survive a seat response without those fields and drive hints', async t => {
  const h = await harness(t, { before: fake => fake.setStatus({ one: { state: 'idle', localSessionId: 'measured', compactions: 3,
    context: { tokens: 200000, window: 256000 }, washRule: { modes: ['tokens'], fixedLimit: 200000, hintTokens: 200000, hintOnlyWhenOff: true },
    autoWash: { enabled: false, by: 'tokens', limit: 200000 }, autoCompactAvailable: false, autoWashActive: false } }) });
  assert.equal(h.crew().agents.one.washRule.fixedLimit, 200000);
  assert.equal(h.crew().agents.one.autoWashActive, false);
  assert.equal(h.crew().rooms.one.autoWashActive, false);
  assert.equal(h.crew().rooms.one.compactions, 3);
  assert.equal(h.crew().rooms.one.washRule.fixedLimit, 200000);
  assert.equal(h.crew().rooms.one.messages.filter(m => m.washHint).length, 1);
  await h.reopen();
  assert.equal(h.crew().rooms.one.messages.filter(m => m.washHint).length, 1);
});
