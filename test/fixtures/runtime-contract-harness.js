'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeProcess: fakeProcess, piRpc } = require('./pi-fixture');
const { AgentRuntime } = require('../../src/lib/agent-runtime');
const { normalizeAgent } = require('../../src/config');

function makeRuntime({ runner = 'claude', config = {}, deps = {}, archive = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-runtime-contract-'));
  const id = config.id || 'tester';
  if (archive) {
    fs.writeFileSync(path.join(dir, `session_${id}.json`), `${JSON.stringify(archive, null, 2)}\n`);
  }
  const procs = [];
  const cfg = normalizeAgent({
    id,
    transport: 'local',
    runner,
    workDir: dir,
    idleTimeoutMs: 60_000,
    turnIdleMs: 60_000,
    turnHardMs: 120_000,
    ...(runner === 'pi' ? {
      pi: {
        provider: 'provider-a', model: 'model-a', command: [process.execPath],
        sessionDir: path.join(dir, 'pi-sessions'), extensions: [], args: [],
      },
    } : {}),
    ...config,
  });
  const spawn = (command, args) => {
    const proc = fakeProcess();
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      process.nextTick(() => {
        proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        proc.emit('close', 0, null);
      });
      return proc;
    }
    procs.push(proc);
    return proc;
  };
  const rt = new AgentRuntime(cfg, { dataDir: dir, spawn, ...deps });
  return { cfg, dir, procs, rt, spawn };
}

function messages(proc) {
  return proc.written.flatMap(line => line.trim().split('\n'))
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function prompts(proc) {
  return messages(proc).flatMap(message => {
    if (message.type === 'prompt') return [message.message];
    if (message.type !== 'user') return [];
    return [message.message.content];
  });
}

function readyPi(proc, sessionId = 'pi-session') {
  proc.say(piRpc.getState({ sessionId }));
}

function stopPiAtStep(proc, turnIndex = 0) {
  proc.say(piRpc.extensionUiRequest({
    method: 'notify',
    message: `mousecrew-wash-stop:${JSON.stringify({ phase: 'stop', turnIndex })}`,
  }));
}

function finishPi(proc) {
  proc.say(piRpc.agentSettled());
}

function finishClaude(proc, text = 'ok', sessionId = 'claude-session') {
  proc.say({ type: 'result', result: text, session_id: sessionId });
}

async function cleanup(made) {
  await made.rt.destroy();
  fs.rmSync(made.dir, { recursive: true, force: true });
}

function savedSessionLedger() {
  return { file: { saveFailure: () => null } };
}

module.exports = {
  cleanup,
  savedSessionLedger,
  fakeProcess,
  finishClaude,
  finishPi,
  makeRuntime,
  messages,
  prompts,
  readyPi,
  stopPiAtStep,
};
