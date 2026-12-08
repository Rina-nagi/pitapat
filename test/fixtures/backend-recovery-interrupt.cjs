'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { AgentManager } = require('../../src/lib/agent-manager');
const { createFakeProcess, piRpc } = require('./pi-fixture');
const washSession = require('../../src/lib/session-wash');

const [root, mode, rawConfig] = process.argv.slice(2);
const cfg = JSON.parse(rawConfig);
const procs = [];
const tick = () => new Promise(resolve => setImmediate(resolve));
const manager = new AgentManager([cfg], { dataDir: root, spawn(_command, args) {
  const proc = createFakeProcess({ input: 'json', onKill() {} });
  if (args.includes('auth') && args.includes('check')) process.nextTick(() => {
    proc.say({ status: 'ready', provider: 'fixture', authType: 'api_key' }); proc.closeNow();
  });
  else procs.push(proc);
  return proc;
} });
process.on('message', () => {});

(async () => {
  const rt = manager.runtime(cfg.id);
  const seed = rt.send('first real turn', { source: 'dm', caller: 'dm' });
  await tick();
  const proc = procs[0];
  const sessionFile = path.join(cfg.pi.sessionDir, 'fixture.jsonl');
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, [
    { type: 'session', version: 3, id: 'replay-session', timestamp: new Date().toISOString(), cwd: cfg.workDir },
    { type: 'message', id: 'first', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'first real turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  proc.say(piRpc.getState({ sessionId: 'replay-session', sessionFile }));
  await tick();
  const prompt = proc.written.find(row => row.type === 'prompt');
  proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: true, data: { disposition: 'started' } });
  proc.say(piRpc.messageEnd('seed finished'));
  proc.say(piRpc.agentSettled());
  await seed;
  const originalLocalSessionId = rt.localSessionId;
  let washing, result;
  if (['wash', 'both'].includes(mode) || mode.startsWith('ended-')) {
    washing = washSession(manager, cfg.id, { auto: true, timeoutMs: 60000, onProgress() {} });
    washing.catch(() => {});
    for (let attempt = 0; attempt < 20 && !rt.currentJob?.opts.sessionChangeToken; attempt++) await tick();
    assert.ok(rt.currentJob?.opts.sessionChangeToken, 'the real automatic wash reached its foreground turn');
  }
  if (['task', 'both', 'unaccepted', 'accepted'].includes(mode)) {
    const logPath = path.join(root, 'interrupted-task.log');
    fs.writeFileSync(logPath, 'partial output\n');
    proc.say(piRpc.extensionUiRequest({ method: 'notify', message: `mousecrew-background:${JSON.stringify({ type: 'started',
      task: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', label: 'child interrupted tests', status: 'running',
        startedAt: '2026-12-05T00:00:00.000Z', logPath } })}` }));
    assert.equal(rt.backgroundTaskCount(), 1);
  }
  if (mode === 'unaccepted' || mode === 'accepted') {
    rt.stop();
    rt.send('notice before backend loss').catch(() => {});
    await tick();
    const next = procs.at(-1);
    next.say(piRpc.getState({ sessionId: rt.sessionId }));
    await tick();
    const request = next.written.find(row => row.type === 'prompt');
    assert.match(request.message, /已经被壳子收掉/);
    if (mode === 'accepted') next.say({ type: 'response', command: 'prompt', id: request.id,
      success: true, data: { disposition: 'started' } });
    assert.equal(rt.currentJob._restartReplay.accepted, mode === 'accepted');
  }
  if (mode.startsWith('ended-')) {
    if (mode === 'ended-held') rt.holdForHumanReview({ reason: 'cybersecurity' });
    if (mode === 'ended-rotate') assert.equal(rt.rotate().queued, true);
    const rename = fs.renameSync;
    if (mode === 'ended-write-failed') fs.renameSync = (from, to) => {
      if (to === rt.sessionFile) throw Object.assign(new Error('ledger publication failed'), { code: 'EIO' });
      return rename(from, to);
    };
    let settled = false;
    washing.then(value => { result = value; settled = true; });
    for (let attempt = 0; attempt < 40 && !settled; attempt++) {
      await tick();
      if (rt._dyingProc) rt._dyingProc.closeNow();
      const current = procs.at(-1);
      if (rt.state === 'starting') current.say(piRpc.getState({ sessionId: rt.sessionId, sessionFile: rt.currentSessionFile() }));
      const job = rt.currentJob;
      const request = current.written.filter(row => row.type === 'prompt').at(-1);
      if (!job || !request || job._restartReplay.accepted) continue;
      if (mode === 'ended-success' && job.opts.sessionChangeToken) {
        const target = job.message.match(/存到[： ]+([^。\n]+\.md)/)[1];
        fs.writeFileSync(target, '这是测试窗\n\n## 正在做\n继续\n\n## 不属于哪件事的话\n无\n\n## 手上还有\n无\n\n## 想到但没深入的\n无');
        const future = new Date(Date.now() + 1000);
        fs.utimesSync(target, future, future);
      }
      current.say({ type: 'response', command: 'prompt', id: request.id, success: true, data: { disposition: 'started' } });
      current.say(piRpc.messageEnd('finished'));
      current.say(piRpc.agentSettled());
    }
    fs.renameSync = rename;
    assert.equal(settled, true, `terminal wash did not settle: ${mode}`);
    if (mode === 'ended-success') assert.equal(result.status, 'done');
    else if (mode === 'ended-held') assert.equal(result.status, 'cybersecurity_hold');
    else assert.equal(result.status, 'skipped');
  }
  await rt._sessionLedger.flush();
  process.send({ ready: true, sessionId: rt.sessionId, localSessionId: rt.localSessionId,
    originalLocalSessionId, ...(result ? { status: result.status } : {}) });
})().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
