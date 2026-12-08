'use strict';

// A locked window whose session already claimed the automatic wash must
// not be auto-washed again. On the broken build, an idle locked window holding a
// queued message spins a queueMicrotask loop — schedule → claim already_attempted
// → endSessionChange → drain → queue:update → schedule — and the backend starves.
// The repro runs in a child process: on the broken build the microtask queue never
// drains, so the child's own timer would never fire — exit(2) on the Nth claim is
// how "spinning" is reported instead of a hang.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { build } = require('../src/server');

const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(t, overrides = {}, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-aw378-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'auto', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'),
    permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    ...overrides,
  });
  const manager = new AgentManager([cfg], { ...deps, dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; } });
  const runtime = manager.runtime('auto');
  t.after(() => manager.destroyAll());
  cleanupDirs.push(root);
  return { root, procs, cfg, manager, runtime };
}

// One finished turn so the session has content, then lock the session and mark
// the auto-wash claim — the same state a "two attempts failed" window is left in.
async function settledSession(runtime, procs) {
  const first = runtime.send('hi', { source: 'dm', caller: 'dm' });
  await flush();
  const proc = procs[0];
  proc.say({ type: 'system', subtype: 'init', session_id: 'session-locked' });
  await flush();
  proc.say({ type: 'result', result: 'done', session_id: 'session-locked' });
  await first;
}

// Lock + claim through the real sequence washSession runs when the fallback
// handoff write fails: claim → prewrite incident → fallback runs → fallback fails.
function lockAfterClaim(runtime) {
  const token = runtime.beginSessionChange();
  assert.ok(token, 'session change token');
  const claim = runtime.claimAutoWash(token);
  assert.deepEqual(claim, { ok: true });
  runtime.markWashFailure({ reason: 'prewrite_exited', detail: 'EXIT_7',
    at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' });
  assert.equal(runtime.beginWashFallback(token), true);
  assert.equal(runtime.failWashFallback('timeout'), true);
  runtime.endSessionChange(token);
  assert.equal(runtime.washLocked(), true);
}

function claimed(runtime) {
  return runtime.sessions.find(entry => (
    runtime.localSessionId
      ? entry.localSessionId === runtime.localSessionId
      : entry.sessionId === runtime.sessionId))?.autoWashAttempted === true;
}

// Any cell that sits on a locked+claimed runtime with a re-arming event would
// spin the claim loop forever on the unguarded build — so each one caps claims
// and reports the loop by exiting, exactly like the child-process repro. This
// is what keeps the whole file RED instead of hung when the fix is reverted.
function capClaims(runtime, limit = 20) {
  const counter = { count: 0 };
  const realClaim = runtime.claimAutoWash.bind(runtime);
  runtime.claimAutoWash = tok => {
    counter.count += 1;
    if (counter.count > limit) { console.error('LOOP'); process.exit(2); }
    return realClaim(tok);
  };
  return counter;
}

const REPRO_CHILD = `
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createFakeProcess } = require(${JSON.stringify(require.resolve('./fixtures/pi-fixture'))});
  const { AgentManager } = require(${JSON.stringify(require.resolve('../src/lib/agent-manager'))});
  const { normalizeAgent } = require(${JSON.stringify(require.resolve('../src/config'))});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mou378-'));
  const proc = createFakeProcess();
  const cfg = normalizeAgent({ id: 'auto', transport: 'local', runner: 'claude',
    workDir: root, claudeHome: path.join(root, 'claude-home'),
    permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 } });
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => proc });
  const rt = manager.runtime('auto');
  let claims = 0;
  const realClaim = rt.claimAutoWash.bind(rt);
  rt.claimAutoWash = (token) => {
    claims += 1;
    if (claims > 50) { console.log('LOOP: claims=' + claims); process.exit(2); }
    return realClaim(token);
  };
  rt.send('hi', { source: 'dm', caller: 'dm' });
  proc.say({ type: 'system', subtype: 'init', session_id: 's1' });
  proc.say({ type: 'result', result: 'done', session_id: 's1' });
  setImmediate(() => {
    const token = rt.beginSessionChange();
    rt.claimAutoWash(token);
    rt.markWashFailure({ reason: 'prewrite_exited', at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' });
    rt.beginWashFallback(token); rt.failWashFallback('timeout'); rt.endSessionChange(token);
    claims = 0; // the setup claim is done; what matters is whether the held message re-enters
    rt.send('held group message', { source: 'home-group', caller: 'group:bridge' });
    setImmediate(() => {
      setTimeout(() => { console.log('SETTLED claims=' + claims); process.exit(0); }, 100);
    });
  });
`;

test('repro: locked+claimed window idles with a held message — no endless auto-wash loop', () => {
  const child = spawnSync(process.execPath, ['-e', REPRO_CHILD],
    { encoding: 'utf8', timeout: 15000 });
  if (child.status === 2) {
    assert.fail(`base spins: ${child.stdout.trim()} (claimAutoWash called 50+ times without yielding)`);
  }
  assert.equal(child.status, 0, `child should settle; stderr: ${child.stderr.slice(-500)}`);
  assert.match(child.stdout, /SETTLED claims=0/,
    'fixed build never reaches claimAutoWash for a locked+claimed session');
});

test('locked + claimed + idle: queue:update and state events never reach washSession', async t => {
  const { runtime, manager, procs } = harness(t);
  await settledSession(runtime, procs);
  lockAfterClaim(runtime);
  assert.equal(claimed(runtime), true);

  capClaims(runtime); // on the unguarded build this cell spins — cap, don't hang
  let begins = 0;
  const realBegin = runtime.beginSessionChange.bind(runtime);
  runtime.beginSessionChange = () => { begins += 1; return realBegin(); };

  const held = runtime.send('held', { source: 'home-group', caller: 'group:bridge' });
  held.catch(() => {});
  for (let i = 0; i < 3; i++) {
    runtime.emit('state', { state: 'idle' });
    runtime.emit('queue:update', { agent: 'auto', length: 1, conversation: [] });
    await flush();
  }
  assert.equal(begins, 0, 'washSession was never entered');
  assert.deepEqual(runtime.queue.map(j => j.message), ['held'], 'the held message stays held');

  // Her own words still get through while locked; after that turn idles the
  // window, the guard still refuses another automatic attempt.
  const hers = runtime.send('human words', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-locked' });
  assert.equal((await hers).text, 'ok');
  await flush();
  assert.equal(begins, 0, 'a finished human turn does not re-attempt the wash');
  assert.deepEqual(runtime.queue.map(j => j.message), ['held']);
});

test('locked + NOT yet claimed + idle: the one allowed attempt still claims', async t => {
  const { runtime, manager, procs } = harness(t);
  await settledSession(runtime, procs);

  // Lock without claiming (the claim flag is what distinguishes the loop state).
  const token = runtime.beginSessionChange();
  runtime.markWashFailure({ reason: 'prewrite_exited', detail: 'EXIT_7',
    at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' });
  runtime.endSessionChange(token);
  assert.equal(runtime.washLocked(), true);
  assert.equal(claimed(runtime), false);

  let claims = 0;
  const realClaim = runtime.claimAutoWash.bind(runtime);
  runtime.claimAutoWash = tok => { claims += 1; return realClaim(tok); };
  // The attempt itself is what matters here; cap the handoff wait so the test
  // cannot hang on the fake CLI never writing the file.
  manager.sendBackgroundMessage = async () => {};
  runtime.emit('state', { state: 'idle' });
  await flush();
  await flush();
  assert.equal(claims, 1, 'one automatic attempt is claimed for a locked, unclaimed session');
});

// Same unclaimed lock, reached the way it really happens: her words finish,
// the turn idles, and the automatic attempt claims once.
test('locked + NOT yet claimed + her turn finishes: one claim', async t => {
  const { runtime, manager, procs } = harness(t);
  await settledSession(runtime, procs);
  const token = runtime.beginSessionChange();
  runtime.markWashFailure({ reason: 'prewrite_exited', detail: 'EXIT_7',
    at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' });
  runtime.endSessionChange(token);

  let claims = 0;
  const realClaim = runtime.claimAutoWash.bind(runtime);
  runtime.claimAutoWash = tok => { claims += 1; return realClaim(tok); };
  manager.sendBackgroundMessage = async () => {};
  const hers = runtime.send('her words while locked', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-locked' });
  assert.equal((await hers).text, 'ok');
  await flush();
  await flush();
  assert.equal(claims, 1, 'finishing her turn on an unclaimed lock claims the one attempt');
});

test('locked + claimed + idle + empty queue: state events alone do not retry', async t => {
  const { runtime, procs } = harness(t);
  await settledSession(runtime, procs);
  lockAfterClaim(runtime);
  capClaims(runtime);
  let begins = 0;
  const realBegin = runtime.beginSessionChange.bind(runtime);
  runtime.beginSessionChange = () => { begins += 1; return realBegin(); };
  runtime.emit('state', { state: 'idle' });
  await flush();
  assert.equal(begins, 0);
});

// The wash button is POST /api/agents/:id/session/new — drive it over real HTTP
// against a real backend. The claim counter distinguishes the auto path (which
// must re-claim) from a manual wash (which never claims).
test('wash retry through session/new re-enters the automatic claim', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-aw378-http-'));
  cleanupDirs.push(root);
  const cfg = normalizeAgent({
    id: 'auto', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'), permissions: 'never',
    localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  });
  const tokenFile = path.join(root, 'auth.json');
  const agentsFile = path.join(root, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'mou378' }), { mode: 0o600 });
  fs.writeFileSync(agentsFile, JSON.stringify({
    workspaces: [{ id: 'ws', name: 'WS' }],
    agents: [{ id: 'auto', transport: 'local', runner: 'claude', model: 'opus',
      workDir: root, claudeHome: cfg.claudeHome, permissions: 'never',
      localMcp: false, kimiCu: false,
      autoWash: { enabled: true, by: 'tokens', limit: 200000 } }],
  }));
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(root, 'test.db'),
    archivePath: path.join(root, 'archive.jsonl'), tokenFile,
    workspaces: [{ id: 'ws', name: 'WS' }],
    projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    claudeAccountsDir: path.join(root, 'claude-accounts'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
  }, agents: [cfg], agentsFile });
  const http = require('node:http');
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    if (ctx.browserMcp) ctx.browserMcp.destroy();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    if (ctx.browserClient) ctx.browserClient.destroy();
    ctx.nudger.stop();
    ctx.lifetick.stop();
    ctx.telegram.destroy();
    ctx.homeBridge?.destroy();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const runtime = ctx.manager.runtime('auto');
  // A claimed, fallback_failed session: the lock state the button retries.
  runtime.ensureLocalSession();
  runtime._sessionLedger.sessionId = 'old-cli-session';
  runtime._sessionLedger.sessionMessages = 2;
  runtime._sessionLedger.sessions[0].sessionId = 'old-cli-session';
  runtime._sessionLedger.sessions[0].sessionMessages = 2;
  runtime._saveSession();
  const record = path.join(cfg.claudeHome, 'projects',
    path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'), 'old-cli-session.jsonl');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, 'old record\n');
  lockAfterClaim(runtime);
  assert.equal(claimed(runtime), true);

  let claims = 0;
  const realClaim = runtime.claimAutoWash.bind(runtime);
  runtime.claimAutoWash = tok => { claims += 1; return realClaim(tok); };
  ctx.manager.retryHandoffPrewrite = (_id, candidate) => candidate.prepareWashRetry();
  ctx.manager.takeHandoffPrewrite = async () => null;
  ctx.manager.sendBackgroundMessage = async (_id, message) => {
    const target = message.match(/存到 (.+?)。/)[1];
    fs.writeFileSync(target, 'Retry keeps the map.');
    const fresh = new Date(Date.now() + 1000);
    fs.utimesSync(target, fresh, fresh);
    return { text: 'done' };
  };

  // Pressing the button while a retry is already in flight refuses a second
  // wash — under both stages of 'in flight': stage=retrying alone, and
  // stage=retrying with the session-change token still held.
  assert.equal(runtime.prepareWashRetry(), true);
  assert.equal(runtime.washFailure().stage, 'retrying');
  assert.equal(claimed(runtime), false, 'prepareWashRetry cleared the claim');
  const busy = await fetch(`${base}/api/agents/auto/session/new`, {
    method: 'POST', headers: { authorization: 'Bearer mou378' },
  });
  assert.equal(busy.status, 409, JSON.stringify(await busy.json()));

  const retryToken = runtime.beginSessionChange();
  assert.ok(retryToken);
  const tokenBusy = await fetch(`${base}/api/agents/auto/session/new`, {
    method: 'POST', headers: { authorization: 'Bearer mou378' },
  });
  assert.equal(tokenBusy.status, 409, JSON.stringify(await tokenBusy.json()));
  runtime.endSessionChange(retryToken);

  // And the busy branch too: stage back at fallback_failed with a foreign
  // session-change token held — the route arms the retry, then washSession
  // sees the token is taken and reports busy.
  assert.equal(runtime.failWashFallback('interrupted'), true); // back to fallback_failed
  const heldToken = runtime.beginSessionChange();
  assert.ok(heldToken);
  const heldBusy = await fetch(`${base}/api/agents/auto/session/new`, {
    method: 'POST', headers: { authorization: 'Bearer mou378' },
  });
  assert.equal(heldBusy.status, 409, JSON.stringify(await heldBusy.json()));
  runtime.endSessionChange(heldToken);
  // The route armed the retry before discovering the token is held; restore
  // the failed state so the next button press is the real retry.
  assert.equal(runtime.failWashFallback('interrupted'), true);

  const response = await fetch(`${base}/api/agents/auto/session/new`, {
    method: 'POST', headers: { authorization: 'Bearer mou378' },
  });
  const body = await response.json();
  console.log('session/new ->', response.status, JSON.stringify(body));
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.washed, true);
  assert.equal(claims, 1, 'the retry went through claimAutoWash — the auto path, not a manual wash');
  assert.equal(runtime.washLocked(), false);
});

// While the retry holds the session-change token, queue:update re-arms the
// scheduler, but it never reaches washSession — the token holder owns the slot.
test('queue:update while a session change holds the token: no second wash', async t => {
  const { runtime, manager, procs } = harness(t);
  manager.sendBackgroundMessage = async () => {};
  await settledSession(runtime, procs);
  lockAfterClaim(runtime);
  assert.equal(runtime.prepareWashRetry(), true);
  // beginSessionChange is what washSession itself does first, so a live token
  // IS the retry-running state the table describes.
  const token = runtime.beginSessionChange();
  assert.ok(token);
  let begins = 0;
  const realBegin = runtime.beginSessionChange.bind(runtime);
  runtime.beginSessionChange = () => { begins += 1; return realBegin(); };
  const held = runtime.send('held during retry', { source: 'home-group', caller: 'group:bridge' });
  held.catch(() => {});
  const counter = capClaims(runtime);
  runtime.emit('queue:update', { agent: 'auto', length: 1, conversation: [] });
  runtime.emit('state', { state: 'idle' }); // an idle signal mid-retry also stays out
  await flush();
  assert.equal(begins, 0, 'no second session change starts while the retry token lives');
  assert.equal(counter.count, 0, 'no claim sneaks in while the retry owns the token');
  assert.equal(runtime.sessionChangeActive, true, 'the retry still owns the token');

  // The flag was cleared for the retry: once it ends, an idle window claims
  // the retry's own automatic attempt exactly once.
  runtime.endSessionChange(token);
  assert.equal(runtime.washFailure().stage, 'retrying');
  assert.equal(claimed(runtime), false, 'prepareWashRetry cleared the claim');
  runtime.emit('state', { state: 'idle' });
  await flush();
  await flush();
  assert.equal(counter.count, 1, 'post-retry idle claims the one allowed attempt');
});

// Same retrying column, her-words row: a dm turn finishing while a retry is
// armed claims the retry's automatic attempt exactly once.
test('retrying + her turn finishes: one claim, no loop', async t => {
  const { runtime, manager, procs } = harness(t);
  manager.sendBackgroundMessage = async () => {};
  await settledSession(runtime, procs);
  lockAfterClaim(runtime);
  assert.equal(runtime.prepareWashRetry(), true);
  const counter = capClaims(runtime);
  const hers = runtime.send('her words during retry', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'result', result: 'ok', session_id: 'session-locked' });
  assert.equal((await hers).text, 'ok');
  await flush();
  await flush();
  assert.equal(counter.count, 1, 'the armed retry claims once after her turn');
  assert.equal(claimed(runtime), true, 'the retried wash took the claim back');
});

// The starved loop took the whole backend down; the fix must leave other
// windows working while one stays locked+claimed with a held message.
test('other windows keep working while one is locked+claimed with a held message', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-aw378-peer-'));
  cleanupDirs.push(root);
  const mk = id => normalizeAgent({
    id, transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, `ch-${id}`), permissions: 'never',
    localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  });
  const procs = [];
  const manager = new AgentManager([mk('auto'), mk('other')], { dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; } });
  t.after(() => manager.destroyAll());
  const locked = manager.runtime('auto');
  const other = manager.runtime('other');
  await settledSession(locked, procs);
  lockAfterClaim(locked);
  const held = locked.send('held', { source: 'home-group', caller: 'group:bridge' });
  held.catch(() => {});

  capClaims(locked); // same loop risk on the unguarded build
  const peer = other.send('peer work', { source: 'dm', caller: 'dm' });
  await flush();
  const peerProc = procs[1];
  peerProc.say({ type: 'system', subtype: 'init', session_id: 'peer-session' });
  await flush();
  peerProc.say({ type: 'result', result: 'peer done', session_id: 'peer-session' });
  assert.equal((await peer).text, 'peer done', 'the unlocked window finished its turn');
  assert.equal(other.state, 'idle');
  assert.equal(locked.queue.length, 1, 'the locked window still holds its message');
  assert.equal(locked.washLocked(), true);
});

test('backend restart reads back the lock as claimed: idle window never re-enters', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-aw378-reload-'));
  cleanupDirs.push(root);
  const cfg = normalizeAgent({
    id: 'auto', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'), permissions: 'never',
    localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  });
  // A ledger left mid-incident (prewrite_failed, claim already taken) is what a
  // SIGKILL'd backend leaves behind; load() must read it back as claimed.
  fs.writeFileSync(path.join(root, 'session_auto.json'), JSON.stringify({
    sessionId: 's-restart', localSessionId: 'local-1',
    sessions: [{ localSessionId: 'local-1', sessionId: 's-restart', runner: 'claude',
      sessionMessages: 3, autoWashAttempted: true,
      washFailure: { reason: 'prewrite_exited', stage: 'prewrite_failed',
        at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' } }],
  }));
  const procs = [];
  const manager = new AgentManager([cfg], { dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; } });
  t.after(() => manager.destroyAll());
  const runtime = manager.runtime('auto');
  assert.equal(runtime.washLocked(), true);
  const entry = runtime.sessions.find(e => e.localSessionId === 'local-1');
  assert.equal(entry.autoWashAttempted, true, 'restart marks the claim as taken');
  assert.equal(entry.washFailure.stage, 'fallback_failed');

  let begins = 0;
  const realBegin = runtime.beginSessionChange.bind(runtime);
  runtime.beginSessionChange = () => { begins += 1; return realBegin(); };
  // Claim cap: on the unguarded build the held message re-arms the loop forever,
  // so counting to a cap and exiting is how 'spinning' fails instead of hanging.
  capClaims(runtime, 20);

  // Truly idle after restart: a real turn runs, finishes, and the window goes
  // idle — plus a held group message stays queued, the exact restart scenario.
  const hers = runtime.send('post-restart human turn', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 's-restart' });
  await flush();
  procs[0].say({ type: 'result', result: 'done', session_id: 's-restart' });
  await hers;
  assert.equal(runtime.state, 'idle', 'the window really went idle, not just an event');
  const held = runtime.send('held after restart', { source: 'home-group', caller: 'group:bridge' });
  held.catch(() => {});
  for (let i = 0; i < 3; i++) {
    runtime.emit('queue:update', { agent: 'auto', length: 1, conversation: [] });
    await flush();
  }
  assert.equal(begins, 0, 'idle locked+claimed window after restart never re-enters washSession');
  assert.equal(runtime.queue.length, 1, 'the held message is still held');
});

function restartWithLedger(t, sessions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-aw378-reload-'));
  cleanupDirs.push(root);
  const cfg = normalizeAgent({
    id: 'auto', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'), permissions: 'never',
    localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
  });
  fs.writeFileSync(path.join(root, 'session_auto.json'), JSON.stringify({
    sessionId: sessions[0].sessionId, localSessionId: sessions[0].localSessionId,
    sessions,
  }));
  const procs = [];
  const manager = new AgentManager([cfg], { dataDir: root,
    spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; } });
  t.after(() => manager.destroyAll());
  return { manager, procs, runtime: manager.runtime('auto') };
}

// A lock that never claimed stays unclaimed after restart — the one allowed
// attempt is still owed, so idle claims exactly once.
test('backend restart with an unclaimed lock: idle claims once', async t => {
  const { manager, procs, runtime } = restartWithLedger(t, [{
    localSessionId: 'local-u', sessionId: 's-unclaimed', runner: 'claude',
    sessionMessages: 3, autoWashAttempted: false,
    washFailure: { reason: 'timeout', stage: 'fallback_failed',
      at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' } }]);
  assert.equal(runtime.washLocked(), true);
  assert.equal(claimed(runtime), false);
  const counter = capClaims(runtime);
  manager.sendBackgroundMessage = async () => {};
  // A real dm turn (dm is allowed while locked) brings the window to idle;
  // the owed attempt claims when that turn ends.
  const hers = runtime.send('post-restart turn', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 's-unclaimed' });
  await flush();
  procs[0].say({ type: 'result', result: 'ok', session_id: 's-unclaimed' });
  await hers;
  assert.equal(runtime.state, 'idle');
  await flush();
  await flush();
  assert.equal(counter.count, 1, 'the unclaimed lock gets its one attempt');
});

// A backend that died mid-retry ('retrying' on disk) is read back as claimed,
// not as owed — the retry never finished, so the flag is restored to taken.
test('backend restart reads a mid-retry ledger back as claimed', async t => {
  const { procs, runtime } = restartWithLedger(t, [{
    localSessionId: 'local-r', sessionId: 's-retry', runner: 'claude',
    sessionMessages: 3, autoWashAttempted: false,
    washFailure: { reason: 'prewrite_exited', stage: 'retrying',
      at: '2026-10-28T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' } }]);
  const entry = runtime.sessions.find(e => e.localSessionId === 'local-r');
  assert.equal(entry.autoWashAttempted, true,
    'a retry cut short by restart keeps the claim — no silent second attempt');
  assert.equal(entry.washFailure.stage, 'fallback_failed');
  assert.equal(entry.washFailure.fallbackReason, 'backend_restart');
  const counter = capClaims(runtime);
  const hers = runtime.send('post-restart turn', { source: 'dm', caller: 'dm' });
  await flush();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 's-retry' });
  await flush();
  procs[0].say({ type: 'result', result: 'ok', session_id: 's-retry' });
  await hers;
  assert.equal(runtime.state, 'idle');
  await flush();
  await flush();
  assert.equal(counter.count, 0, 'claimed after fold — no new attempt is owed');
  assert.equal(runtime.washLocked(), true);
});
