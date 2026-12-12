'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { MANUAL_TIMEOUT_MS } = require('../src/lib/brain-switch');
const { DEFAULT_TIMEOUT_MS } = require('../src/lib/session-handoff');
const { mouseConfigError } = require('../src/lib/window-entry');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { open } = require('../src/db');
const readChatTail = require('../src/lib/chat-tail');
const { fixture, until } = require('./brain-switch-fixture.cjs');

test('a completed Pi-to-Claude brain change removes the outgoing session-change marker', async t => {
  const f = fixture(t, { runner: 'pi' });
  const marker = path.join(f.dir, '.mousecrew', 'wash-stop', 'switcher', 'session-change.json');
  const replace = f.manager.replaceForSessionChange.bind(f.manager);
  t.mock.method(f.manager, 'replaceForSessionChange', (...args) => {
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { session: 'old-pi' });
    return replace(...args);
  });
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.ok, result.carried], [true, 'handoff']);
  assert.equal(f.manager.runtime('switcher').cfg.runner, 'claude');
  assert.equal(fs.existsSync(marker), false,
    'the old Pi marker must be removed when brain switch permanently destroys its runtime');
});

for (const runner of ['claude', 'pi']) {
  test(`${runner}: sleeping source writes a unique handoff, target forges only the summary`, async t => {
    const f = fixture(t, { runner });
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried, result.reason], [true, 'handoff', null]);
    assert.ok(f.summary().includes(f.marker));
    assert.ok(!f.summary().includes(f.transcriptMarker));
    assert.ok(!f.summary().includes('只留在详情里的内容'));
    const sessions = f.manager.runtime('switcher').listSessions();
    assert.equal(sessions.sessions.find(entry => entry.sessionId === sessions.current).runner, f.target.runner);
    assert.ok(sessions.sessions.some(entry => entry.runner === runner && entry.sessionId === `old-${runner}`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'agents.json'))).agents[0].runner, f.target.runner);
    assert.equal(f.events.at(-1).carried, 'handoff');
    assert.equal(f.manager.status().switcher.lastBrainSwitch, f.events.at(-1));
  });
}

for (const runner of ['claude', 'pi']) {
  test(`${runner}: the new brain's session takes the old session's unfinished todo items, marked to recheck`, async t => {
    const f = fixture(t, { runner });
    f.runtime.replaceTodo([
      { title: 'half done', status: 'in_progress' },
      { title: 'shipped', status: 'done' },
    ]);
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried], [true, 'handoff']);
    const next = f.manager.runtime('switcher');
    assert.equal(next.cfg.runner, f.target.runner);
    assert.deepEqual(next.readTodo().items, [{ title: '上一窗留下的，先核：half done', status: 'pending' }]);
  });
}

for (const runner of ['claude', 'pi']) {
  test(`${runner}: live idle source receives the handoff request and the target reads its unique summary`, async t => {
    const f = fixture(t, { runner });
    await f.runtime.send('warm-up');
    assert.equal(f.runtime.status().processAlive, true);
    assert.equal(f.runtime.state, 'idle');
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried, result.reason], [true, 'handoff', null]);
    assert.ok(f.summary().includes(f.marker));
    assert.equal(f.received().filter(row => row.runner === runner && row.text.includes('存到 ')).length, 1);
    assert.equal(f.events.some(event => event.washFailure), false);
    assert.equal(f.manager.runtime('switcher').washLocked(), false);
  });
}

test('same-kind model changes continue the original session without sending any work', async t => {
  const f = fixture(t, { runner: 'pi' });
  const result = await f.service.switchManual('switcher', { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } });
  assert.equal(result.carried, 'continued');
  assert.equal(f.manager.runtime('switcher').sessionId, 'old-pi');
  assert.equal(f.received().length, 0);
});

for (const runner of ['claude', 'pi', 'exec']) {
  test(`${runner}: no source content needs neither a handoff nor a forged session`, async t => {
    const f = fixture(t, { runner, content: false });
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried], [true, 'empty'], JSON.stringify(result));
    assert.equal(f.manager.runtime('switcher').sessionId, null);
    assert.equal(f.received().length, 0);
  });
}

for (const reason of ['held', 'failed', 'no_file', 'invalid_file', 'empty_file', 'stale_file']) {
  test(`unwritable ${reason}: switch with a mechanical summary and do not mark wash failure`, async t => {
    const f = fixture(t, { mode: reason });
    if (reason === 'held') f.runtime.holdForHumanReview({ reason: 'cybersecurity' });
    const started = Date.now();
    const result = await f.service.switchManual('switcher', f.target, reason === 'held' ? { timeoutMs: 1100 } : {});
    assert.deepEqual([result.ok, result.carried, result.reason], [true, 'mechanical', reason]);
    const summary = f.summary();
    assert.ok(summary.includes('上一个模型没写成交接'));
    assert.ok(summary.includes(reason));
    assert.ok(summary.includes(`上一个会话的完整记录在：${f.oldFile}`));
    const fallback = fs.readFileSync(path.join(__dirname, '..', 'kit', 'seat', 'recall-fallback.md'), 'utf8')
      .trimEnd().replaceAll('{{full}}', f.oldFile);
    for (const line of fallback.split('\n')) assert.ok(summary.includes(line));
    assert.equal(f.events.some(event => event.washFailure), false);
    assert.equal(f.manager.runtime('switcher').washLocked(), false);
    if (['held', 'failed'].includes(reason)) {
      const directory = washDirectories(f.dir, 'switcher').handoff;
      assert.deepEqual(fs.existsSync(directory) ? fs.readdirSync(directory) : [], []);
    }
    if (reason === 'held') {
      assert.equal(f.received().length, 0);
      assert.ok(Date.now() - started < 1100);
    }
    if (!['held', 'failed'].includes(reason)) assert.equal(f.received().length, 2);
  });
}

for (const runner of ['claude', 'pi']) {
  for (const mode of ['handoff', 'no_file']) {
    test(`${runner} ${mode}: the new brain reads the old session's last plain words after the handoff`, async t => {
      const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-brain-switch-store-'));
      const store = open(path.join(storeDir, 'db.sqlite'));
      t.after(() => { store.close(); fs.rmSync(storeDir, { recursive: true, force: true }); });
      const f = fixture(t, { runner, mode, store });
      const session = f.runtime.localSessionId;
      assert.ok(session, 'the source sits on its old session');
      let clock = 0;
      const put = (role, content, metadata, localSessionId = session) => {
        clock += 1;
        store.msg.insert.run('dm-switcher', role, content, new Date(Date.UTC(2026, 10, 15, 3, 0, 0, clock)).toISOString(),
          JSON.stringify({ ...metadata, localSessionId }));
      };
      const said = `她说的-${crypto.randomUUID()}`;
      const replied = `窗口回的-${crypto.randomUUID()}`;
      const washTurn = `交接那轮-${crypto.randomUUID()}`;
      const otherSession = `别的会话-${crypto.randomUUID()}`;
      put('user', said, {});
      put('assistant', replied, { sender: 'switcher' });
      put('assistant', washTurn, { caller: 'wash' });
      put('user', otherSession, {}, 'another-session');
      const result = await f.service.switchManual('switcher', f.target);
      assert.deepEqual([result.ok, result.carried], [true, mode === 'handoff' ? 'handoff' : 'mechanical']);
      const summary = f.summary();
      const lead = summary.indexOf(mode === 'handoff' ? f.marker : '上一个模型没写成交接');
      assert.ok(lead >= 0, 'the handoff still comes first');
      assert.ok(summary.indexOf(readChatTail.HEADER) > lead, 'the last words follow the handoff');
      assert.ok(summary.includes(`她：${said}`));
      assert.ok(summary.includes(`这只窗口：${replied}`));
      assert.ok(!summary.includes(washTurn), 'the handoff turn is not the chat');
      assert.ok(!summary.includes(otherSession), 'only the session being left');
    });
  }
}

test('manual defaults to three minutes and quota uses the shared ten-minute limit', async t => {
  assert.equal(MANUAL_TIMEOUT_MS, 180_000);
  const clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const seen = [];
  const original = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, timeout, ...args) => {
    seen.push(timeout);
    return original(callback, timeout, ...args);
  });
  const manual = fixture(t);
  assert.equal((await manual.service.switchManual('switcher', manual.target)).ok, true);
  assert.ok(seen.includes(180_000));
  const quota = fixture(t);
  const done = once(quota.manager, 'brain-switch:done');
  assert.deepEqual(quota.service.queue('switcher', quota.target, { by: 'quota' }), { ok: true, queued: true, memoryOnly: true });
  await done;
  assert.ok(seen.includes(DEFAULT_TIMEOUT_MS));
});

test('a missing old record does not discard a completed handoff', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.oldFile);
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['handoff', null]);
  assert.ok(f.summary().includes(f.marker));
  assert.ok(f.summary().includes('上一个会话的完整记录找不到了。'));
  assert.equal(f.warnings().filter(row => row.text.includes('完整记录找不到')).length, 1);
});

test('mechanical missing-record summary keeps the original failure reason and no invented full path', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.oldFile);
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'held']);
  assert.ok(f.summary().includes('上一个会话的完整记录找不到了。'));
  assert.ok(!f.summary().includes('{{full}}'));
  assert.ok(!f.summary().includes('record_file_unavailable'));
});

function oldAccountQuota(t, usedPercent) {
  const QuotaStore = require('../src/lib/QuotaStore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-brain-switch-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new QuotaStore(dir);
  store.record({ provider: 'claude', account: 'old-claude-home', windows: [
    { minutes: 10080, usedPercent, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }] });
  return store;
}

for (const [usedPercent, held, expected] of [[100, false, ['mechanical', 'quota']], [100, true, ['mechanical', 'held']],
  [99, false, ['handoff', null]]]) {
  test(`old account at ${usedPercent}%${held ? ' and already held' : ''}: switch carries ${expected.filter(Boolean).join('/')}`, async t => {
    const f = fixture(t, { quotaStore: oldAccountQuota(t, usedPercent) });
    const reports = [];
    const quota = require('../src/lib/quota-hold')({ manager: f.manager, report: (...args) => reports.push(args) });
    t.after(() => quota.stop());
    if (held) f.runtime.holdForHumanReview({ reason: 'cybersecurity' });
    const result = await f.service.switchManual('switcher', f.target);
    assert.deepEqual([result.ok, result.carried, result.reason], [true, ...expected]);
    if (expected[0] === 'mechanical') {
      assert.equal(f.received().length, 0, 'the old brain is never started to write a handoff');
      assert.ok(f.summary().includes(`上一个模型没写成交接（原因：${expected[1]}）`));
    } else {
      assert.ok(f.received().length > 0);
      assert.ok(f.summary().includes(f.marker));
    }
    assert.equal(reports.length, 0, 'a switch away from a spent account sends no quota report');
  });
}

test('service capability boundary, not HTTP: a non-resumable target is manual none/unsupported but quota refuses it', async t => {
  const f = fixture(t, { checkMouse: body => body.runner === 'exec' ? null : mouseConfigError(body) });
  const target = { runner: 'exec', exec: { command: [process.execPath, '-e', ''] } };
  assert.deepEqual(f.service.queue('switcher', target, { by: 'quota' }), { ok: false, reason: 'unsupported' });
  const result = await f.service.switchManual('switcher', target);
  assert.deepEqual([result.ok, result.carried, result.reason], [true, 'none', 'unsupported']);
  assert.equal(f.manager.runtime('switcher').sessionId, null);
  assert.equal(f.received().length, 0);
  assert.equal(f.warnings().length, 0);
});

test('forge failure keeps the seat, persisted roster, old session and held waiting jobs', async t => {
  const f = fixture(t, { serviceDeps: { forge() { throw new Error('fake forge failed'); } } });
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const waiting = f.runtime.send('still-old', { source: 'group' });
  const before = fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8');
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.ok, result.status, result.reason], [false, 500, 'forge_failed']);
  assert.equal(f.manager.runtime('switcher'), f.runtime);
  assert.equal(f.runtime.sessionId, 'old-claude');
  assert.equal(fs.readFileSync(path.join(f.dir, 'agents.json'), 'utf8'), before);
  assert.equal(f.runtime.status().queueLength, 1);
  f.runtime.releaseHumanReviewHold({ resume: true });
  assert.equal((await waiting).text, 'still-old');
});

test('a preexisting wash lock stays on the old ledger entry and is not reported as a new wash failure', async t => {
  const f = fixture(t, { mode: 'failed' });
  assert.equal(f.runtime.markWashFailure({ reason: 'prewrite_failed', detail: null,
    at: new Date().toISOString(), current: 10, limit: 20, by: 'tokens' }), true);
  const before = f.runtime.washFailure();
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'failed']);
  const persisted = JSON.parse(fs.readFileSync(path.join(f.dir, 'session_switcher.json'), 'utf8'));
  assert.deepEqual(persisted.sessions.find(row => row.sessionId === 'old-claude').washFailure, before);
  assert.equal(f.manager.runtime('switcher').washLocked(), false);
  assert.equal(f.events.some(event => event.washFailure), false);
});

async function lockWithHeldGroupMessage(f) {
  await f.runtime.send('warm-up');
  const token = f.runtime.beginSessionChange();
  assert.deepEqual(f.runtime.claimAutoWash(token), { ok: true });
  assert.equal(f.runtime.markWashFailure({ reason: 'prewrite_failed', detail: null,
    at: new Date().toISOString(), current: 10, limit: 20, by: 'tokens' }), true);
  assert.equal(f.runtime.beginWashFallback(token), true);
  assert.equal(f.runtime.failWashFallback('timeout'), true);
  assert.equal(f.runtime.endSessionChange(token), true);
  const held = f.runtime.send('held-behind-wash-lock', { source: 'group' });
  await until(() => f.runtime.queue.length === 1 && f.runtime.state === 'idle', f.diagnostic);
  assert.equal(f.manager.canReplace('switcher'), false);
  return { held, lock: f.runtime.washFailure() };
}

test('a manual switch to another kind takes a wash-locked window and hands its held message to the new brain', async t => {
  const f = fixture(t);
  const { held, lock } = await lockWithHeldGroupMessage(f);
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.ok, result.status, result.carried, result.reason], [true, 200, 'handoff', null]);
  assert.equal((await held).text, 'held-behind-wash-lock');
  const next = f.manager.runtime('switcher');
  assert.equal(next.cfg.runner, 'pi');
  assert.equal(next.washLocked(), false);
  const persisted = JSON.parse(fs.readFileSync(path.join(f.dir, 'session_switcher.json'), 'utf8'));
  assert.deepEqual(persisted.sessions.find(row => row.sessionId === 'old-claude').washFailure, lock);
  assert.deepEqual(f.received().filter(row => row.text === 'held-behind-wash-lock').map(row => row.runner), ['pi']);
  assert.equal(f.events.some(event => event.washFailure), false);
  assert.equal(f.events.find(event => event.ok === true).wasWorking, false);
});

test('a manual same-kind switch on a wash-locked window keeps the session, its lock and the held message', async t => {
  const f = fixture(t, { runner: 'pi' });
  const { held } = await lockWithHeldGroupMessage(f);
  held.catch(() => {});
  const result = await f.service.switchManual('switcher', { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } });
  assert.deepEqual([result.ok, result.status, result.carried], [true, 200, 'continued']);
  const next = f.manager.runtime('switcher');
  assert.equal(next.cfg.pi.provider, 'provider-b');
  assert.equal(next.sessionId, 'old-pi');
  assert.equal(next.washLocked(), true);
  assert.deepEqual(next.queue.map(job => job.message), ['held-behind-wash-lock']);
  assert.equal(f.received().some(row => row.text === 'held-behind-wash-lock'), false);
});

test('a wash-locked window running the human message still refuses a manual switch as busy', async t => {
  const f = fixture(t);
  const { held } = await lockWithHeldGroupMessage(f);
  held.catch(() => {});
  const busy = f.runtime.send('BUSY', { source: 'dm', caller: 'dm' });
  await until(() => f.received().some(row => row.text === 'BUSY'), f.diagnostic);
  assert.deepEqual(await f.service.switchManual('switcher', f.target), {
    ok: false, status: 409, reason: 'agent_busy', body: { error: 'agent is busy', code: 'agent_busy' },
  });
  assert.equal(f.manager.runtime('switcher'), f.runtime);
  assert.equal(f.manager.get('switcher').runner, 'claude');
  assert.equal(f.runtime.washLocked(), true);
  f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:finish' })}\n`);
  await busy;
});
