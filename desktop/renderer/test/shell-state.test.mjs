import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const deferred = () => { let resolve; const promise = new Promise(yes => resolve = yes); return { promise, resolve }; };
const posts = h => h.requests.filter(request => request.options.method === 'POST');
const body = request => JSON.parse(request.options.body);

async function harness(t, { capabilities = ['agent-live-feed', 'agent-shell'] } = {}) {
  let status = { one: { state: 'idle', shell: null } }, held, history = [], shellReply = async () => Response.json({ ok: true });
  const reply = async ({ route, options }) => {
    if (route === '/api/agents/status') { const response = held; held = null; return response ? response.promise.then(value => Response.json(value)) : Response.json(structuredClone(status)); }
    if (route === '/api/agents/one/seat') return Response.json({ displayName: 'One' });
    if (route === '/api/agent/one/history') return Response.json({ messages: history });
    if (route === '/api/agent/one/rounds') return Response.json({ rounds: [], next: null });
    if (route === '/api/agents/one/sessions') return Response.json({ sessions: [] });
    if (route.endsWith('/shell') || route.endsWith('/shell/abort')) return shellReply(route, options);
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
  };
  const h = await crewHarness(t, { active: 'one', reply, device: { kind: 'ssh', capabilities } });
  return Object.assign(h, {
    setShellReply(fn) { shellReply = fn; }, setStatus(value) { status = value; }, setHistory(value) { history = value; },
    holdStatus() { held = deferred(); return held; },
  });
}
const start = { type: 'shell:start', id: 's1', command: 'sleep 30', startedAt: '2026-10-17T00:00:00Z' };
const done = { ...start, type: 'shell:done', command: '!sleep 30', output: 'final', text: 'final', exitCode: 3, cancelled: false, stopped: false, ts: '2026-10-17T00:00:01Z' };

test('real sendShell capability guard makes no POST without agent-shell', async t => {
  const h = await harness(t, { capabilities: ['agent-live-feed'] });
  const result = await h.call(crew => crew.sendShell('one', 'echo must-not-run'));
  assert.equal(result.ok, false); assert.equal(result.error, "this device's backend can't run ! commands yet");
  assert.equal(posts(h).length, 0);
});

test('shell endpoints encode the window and preserve command, concurrent requests and raw errors', async t => {
  const h = await harness(t);
  const gate = deferred(); h.setShellReply(() => { h.setShellReply(async () => Response.json({ ok: true, id: 'second' })); return gate.promise.then(value => Response.json(value)); });
  const job = h.crew().sendShell('one/a', ' printf x; echo; pwd');
  assert.equal((await h.call(crew => crew.sendShell('one/a', 'second'))).error, 'one ! command at a time');
  const post = posts(h).find(request => request.route.endsWith('/shell'));
  assert.equal(post.route, '/api/agent/one%2Fa/shell'); assert.equal(body(post).command, ' printf x; echo; pwd');
  await h.run(() => gate.resolve({ ok: true, id: 'sent' })); assert.equal((await job).id, 'sent');
  h.setShellReply(async () => Response.json({ error: 'a shell command is already running', code: 'shell_active' }, { status: 409 }));
  assert.equal((await h.call(crew => crew.sendShell('one', 'x'))).error, 'one ! command at a time');
  h.setShellReply(async () => Response.json({ error: 'raw remote error' }, { status: 500 })); assert.equal((await h.call(crew => crew.sendShell('one', 'x'))).error, 'raw remote error');
  h.setShellReply(async () => Response.json({ ok: true })); assert.equal((await h.call(crew => crew.abortShell('one/a'))).ok, true);
  assert.equal(posts(h).at(-1).route, '/api/agent/one%2Fa/shell/abort');
});

test('useCrew forwards all three events into its existing messages and stale status cannot erase newer shell start', async t => {
  const h = await harness(t);
  const statusReads = () => h.requests.filter(request => request.route === '/api/agents/status').length, before = statusReads();
  const held = h.holdStatus(); await h.poll(); assert.equal(statusReads(), before + 1, 'the late status read is in flight');
  await h.event(start); h.setStatus({ one: { state: 'idle', shell: start } });
  await h.run(() => held.resolve({ one: { state: 'idle', shell: null } }));
  assert.equal(h.crew().rooms.one.messages[0].shell.running, true);
  await h.event({ ...start, type: 'shell:output', text: 'partial' });
  assert.equal(h.crew().rooms.one.messages[0].text, 'partial');
  await h.event(done); await h.event({ type: 'command-output', command: done.command, text: done.text, ts: done.ts });
  assert.equal(h.crew().rooms.one.messages.length, 1); assert.equal(h.crew().rooms.one.messages[0].text, 'final');
  assert.equal(h.crew().rooms.one.messages[0].shell.exitCode, 3);
  assert.equal(h.crew().rooms.one.shell, undefined, 'no parallel shell state owner');
});

test('status disappearance cancels and authoritative history repairs a missed completion', async t => {
  const h = await harness(t); await h.event(start);
  h.setStatus({ one: { state: 'idle', shell: null } }); await h.poll();
  assert.equal(h.crew().rooms.one.messages[0].shell.cancelled, true);
  h.setHistory([{ role: 'system', content: done.output, ts: done.ts, metadata: JSON.stringify({ ...done, type: 'command-output', sender: 'system' }) }]);
  await h.drop(); await h.reconnect({ reset: true });
  const messages = h.crew().rooms.one.messages;
  assert.equal(messages.length, 1); assert.equal(messages[0].shell.cancelled, false); assert.equal(messages[0].shell.exitCode, 3);
});
