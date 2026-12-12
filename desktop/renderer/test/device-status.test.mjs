import test from 'node:test';
import assert from 'node:assert/strict';
import { agentActions, agentGroups, agentStatus, agentRows, deviceStateText } from '../src/deviceStatus.js';
import { windowStatus } from '../src/windowStatus.js';
import { clockSample, backendNow, duration } from '../src/deviceClock.js';
const now = Date.parse('2026-10-13T18:00:00Z');
const iso = offset => new Date(now + offset).toISOString();
const idle = { state: 'idle', activity: null, turn: null, process: null, processAlive: true };
const activity = (phase, extra = {}) => ({ ...idle, state: phase === 'waiting_approval' ? 'waiting_approval' : 'busy', activity: { phase, ...extra }, turn: { startedAt: iso(-10000), lastActivityAt: iso(-1000) } });
const process = (reason, extra = {}) => ({ ...idle, state: reason === 'error' ? 'error' : reason === 'never-started' ? 'unspawned' : 'stopped', processAlive: false, process: { reason, ...extra } });
const cases = [
  ['alive idle', idle, 'Idle', 'idle'],
  ['waking_up', activity('waking_up'), '正在起来', 'busy'],
  ['waiting_model', activity('waiting_model'), '在等模型回话', 'busy'],
  ['thinking', activity('thinking'), '在想', 'busy'],
  ['tool name only', activity('tool', { tool: 'unique_probe', args: 'never show' }), '在跑工具：unique_probe', 'busy'],
  ['retry one', activity('retrying', { attempt: 1, maxAttempts: 4 }), '连模型没连上，在重试（第 1 次，共 4 次）', 'busy'],
  ['retry two', activity('retrying', { attempt: 2, maxAttempts: 4 }), '连模型没连上，在重试（第 2 次，共 4 次）', 'busy'],
  ['retry missing counts', activity('retrying'), '在重试', 'busy'],
  ['retry three', activity('retrying', { attempt: 3, maxAttempts: 4 }), '卡住了：连模型连了 3 次没连上', 'stuck'],
  ['waiting_approval', activity('waiting_approval'), 'Needs approval', 'waiting_approval'],
  ['never-started', process('never-started'), '还没起过（来消息会起来）', 'stopped'],
  ['one-shot', process('one-shot'), '这种小机每一轮现起进程', 'idle'],
  ['idle-shutdown', process('idle-shutdown'), '进程没了（闲太久自己歇了，来消息会起来）', 'stopped'],
  ['config-change', process('config-change'), '正在重启', 'busy'],
  ['requested-restart', process('requested-restart'), '正在重启', 'busy'],
  ['process first error', process('error', { restartAttempt: 1 }), '进程退了，马上重起', 'busy'],
  ['process repeated error', process('error', { restartAttempt: 2, nextRestartAt: iso(6000) }), '进程连着退了 2 次，6 秒后再起', 'error'],
  ['process missing restart time', process('error', { restartAttempt: 4 }), '进程连着退了 4 次', 'error'],
  ['stopped', process('stopped'), '进程停着', 'stopped'],
  ['future activity', activity('new_phase'), 'new_phase', 'busy'],
  ['future reason', process('new_reason'), 'new_reason', 'unknown'],
];
test('model failure keeps the red status until cleared while login remains actionable', () => {
  const modelFailure = { message: '400 model not found', at: iso(0) };
  assert.deepEqual(agentStatus({ ...idle, modelFailure }, true, now), { text: '模型报错 · 400 model not found', status: 'model-error', elapsed: '—' });
  assert.deepEqual(agentStatus({ ...idle, modelFailure, login: { needed: true } }, true, now), { text: '要重新登录', status: 'login-required', elapsed: '—' });
  assert.equal(agentStatus({ ...idle, modelFailure: null }, true, now).status, 'idle');
});

test('login required overrides busy and hides the stale turn duration', () => {
  assert.deepEqual(agentStatus({ ...activity('thinking'), login: { needed: true, since: iso(-60000) } }, true, now), { text: '要重新登录', status: 'login-required', elapsed: '—' });
});
for (const [label, value, text, status] of cases) test(`device status: ${label}`, () => {
  const result = agentStatus(value, true, now); assert.equal(result.text, text); assert.equal(result.status, status);
  assert.equal(result.elapsed, value.turn ? '10 秒' : '—');
});
for (const [state, word] of [['idle', 'Idle'], ['busy', 'Working'], ['waiting_approval', 'Needs approval'], ['error', 'Error'], ['stopped', 'Ready to start'], ['unspawned', 'Ready to start'], ['new_state', 'new_state']]) test(`coarse without details: ${state}`, () => assert.deepEqual(agentStatus({ state }, true, now), { text: word, status: state, elapsed: '—' }));
test('missing capability never interprets detail or shows duration', () => assert.deepEqual(agentStatus(activity('thinking'), false, now), { text: 'Working', status: 'busy', elapsed: '—' }));
for (const [label, value, word] of [
  ['error with null process', { ...idle, state: 'error' }, 'Error'],
  ['stopped with thinking', { ...activity('thinking'), state: 'stopped' }, 'Ready to start'],
  ['busy without activity', { ...idle, state: 'busy' }, 'Working'],
  ['approval without approval phase', { ...activity('thinking'), state: 'waiting_approval' }, 'Needs approval'],
  ['alive with process reason', { ...process('stopped'), processAlive: true }, 'Ready to start'],
]) test(`inconsistent state falls back: ${label}`, () => { const result = agentStatus(value, true, now); assert.equal(result.text, word); assert.equal(result.elapsed, '—'); });
for (const [phase, seconds, quiet] of [['thinking',61,true],['thinking',59,false],['waiting_model',61,true],['waking_up',61,true],['tool',300,false],['waiting_approval',300,false]]) test(`quiet suffix ${phase} after ${seconds}s`, () => {
  const value = activity(phase); value.turn.lastActivityAt = iso(-seconds * 1000);
  assert.equal(agentStatus(value,true,now).text.includes('没动静'), quiet);
});
test('server clock ten minutes ahead gives correct uptime and background turn duration with monotonic ticks', () => {
  const localWall = now - 600000, sample = clockSample({ now: iso(0), startedAt: iso(-60000) }, 20);
  assert.equal(now - localWall, 600000);
  const backend = backendNow(sample, 2020);
  assert.equal(duration(backend - sample.startedAt), '1 分 2 秒');
  assert.equal(agentStatus({ ...activity('thinking'), showInConversation: false }, true, backend).elapsed, '12 秒');
  assert.equal(agentStatus(activity('thinking'), true, backendNow(sample, 4020)).elapsed, '14 秒');
});
test('old health has no uptime, missing clock has no fabricated turn duration', () => {
  const sample = clockSample({ ok: true }, 100); assert.equal(backendNow(sample, 200), null); assert.equal(sample.startedAt,null);
  assert.equal(agentStatus(activity('thinking'), true, null).elapsed, '—');
});
test('bridged residence labels only bridged rows, including unknown names; local terminals stay unchanged', () => {
  const agents = { local: { transport: 'terminal' }, remote: { transport: 'terminal', residence: { name: '乙台-7Q' } }, unnamed: { residence: { name: null } } };
  assert.deepEqual(agentRows(agents, []).map(row => [row.id, row.workspace]), [['local', '—'], ['remote', '乙台-7Q'], ['unnamed', '其他设备']]);
});

test('agent order follows workspace order, no duplicates, leftovers preserved', () => {
  const agents = { a: {}, b: {}, c: {} }, workspaces = [{id:'two',displayName:'第二',windows:['b','gone']},{id:'one',windows:['a','b']}];
  assert.deepEqual(agentRows(agents,workspaces).map(row=>[row.id,row.workspace]), [['b','第二'],['a','one'],['c','—']]);
});
for (const [state, word] of [['connecting','正在启动…'],['backend_down','后台没在跑'],['offline','连不上这台'],['disabled','断开了']]) test(`disconnected meaning: ${state}`,()=>assert.equal(deviceStateText({state,kind:'local'}),word));

test('wake without a turn reports starting rather than coarse busy', () => {
  assert.deepEqual(agentStatus({ ...idle, state: 'starting' }, true, now), { text: '正在起来', status: 'busy', elapsed: '—' });
});
test('queued message while requested restart waits for exit reports restarting', () => {
  const value = { ...process('requested-restart'), activity: { phase: 'waking_up', since: iso(-90000) } };
  assert.deepEqual(agentStatus(value, true, now), { text: '正在重启', status: 'busy', elapsed: '—' });
});

const queuedRestart = (reason, extra = {}) => ({ state: 'error', processAlive: false, activity: { phase: 'waking_up', since: iso(-420000) }, turn: null, process: { reason, at: iso(-3000), ...extra } });
test('queued message and first failed process start show imminent restart without a turn or quiet suffix', () => {
  assert.deepEqual(agentStatus(queuedRestart('error', { restartAttempt: 1, nextRestartAt: iso(11000) }), true, now), { text: '进程退了，马上重起', status: 'busy', elapsed: '—' });
});
test('queued message and repeated failed process starts show attempt and server-clock countdown', () => {
  const value = queuedRestart('error', { restartAttempt: 7, nextRestartAt: iso(11000) });
  assert.deepEqual(agentStatus(value, true, now), { text: '进程连着退了 7 次，11 秒后再起', status: 'error', elapsed: '—' });
  assert.deepEqual(agentStatus(value, true, now + 3000), { text: '进程连着退了 7 次，8 秒后再起', status: 'error', elapsed: '—' });
});
test('queued message with missing restart time omits the countdown', () => {
  assert.deepEqual(agentStatus(queuedRestart('error', { restartAttempt: 9 }), true, now), { text: '进程连着退了 9 次', status: 'error', elapsed: '—' });
});
for (const reason of ['stopped', 'idle-shutdown', 'new_reason']) test(`queued waking with process reason ${reason} still uses the coarse error`, () => {
  assert.deepEqual(agentStatus(queuedRestart(reason, { restartAttempt: 7 }), true, now), { text: 'Error', status: 'error', elapsed: '—' });
});
test('queued failed process start without a restart count still uses the coarse error', () => {
  assert.deepEqual(agentStatus(queuedRestart('error'), true, now), { text: 'Error', status: 'error', elapsed: '—' });
});
test('live process starting with queued waking still says starting', () => {
  const value = { ...queuedRestart('error'), state: 'starting', processAlive: true, process: null };
  assert.deepEqual(agentStatus(value, true, now), { text: '正在起来', status: 'busy', elapsed: '—' });
});
for (const phase of ['thinking', 'tool', 'waiting_model']) test(`other activity ${phase} with a missing process remains inconsistent`, () => {
  const value = queuedRestart('error', { restartAttempt: 7 }); value.activity.phase = phase;
  assert.deepEqual(agentStatus(value, true, now), { text: 'Error', status: 'error', elapsed: '—' });
});

test('cards lead with the shared status word and a model retry stuck at three reads Error everywhere without unlocking busy actions', () => {
  const stuck = activity('retrying', { attempt: 3, maxAttempts: 4 });
  const agents = { stuck, login: { ...idle, login: { needed: true } }, fresh: process('never-started'), quiet: idle, once: { ...process('one-shot'), state: 'unspawned' }, spawnedOnce: { ...process('one-shot'), state: 'idle' } };
  const groups = agentGroups({ agents, workspaces: [], detailed: true, now, canRestart: true, rooms: {}, pending: new Set() });
  const text = Object.fromEntries(groups.flatMap(group => group.items.map(card => [card.id, `${group.label}|${card.status.text}`])));
  assert.deepEqual(text, { stuck: 'Error|Error · 卡住了：连模型连了 3 次没连上', login: 'Error|Error · 要重新登录', fresh: 'Ready to start|Ready to start · 还没起过（来消息会起来）', quiet: 'Idle|Idle', once: 'Ready to start|Ready to start · 这种小机每一轮现起进程', spawnedOnce: 'Idle|Idle · 这种小机每一轮现起进程' });
  assert.equal(windowStatus(stuck), 'stuck'); assert.deepEqual(groups[0].items.find(card => card.id === 'stuck').actions.map(item => item.action), agentActions(stuck, true));
});
