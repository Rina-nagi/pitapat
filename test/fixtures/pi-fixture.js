'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const os = require('node:os');
const path = require('node:path');
const PiRunner = require('../../src/lib/runners/pi');
const readSessionTail = require('../../kit/import/readSessionTail');
const { packageDirectory } = require('../../src/lib/PiPackage');

const REPO_PI = packageDirectory(path.resolve(
  __dirname, '../../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));

// A fake pi command is not an install, so nothing can find pi from it; a pi session file is read
// back with the repo's pi instead. Hand this to AgentManager or a prewriter as readSessionTail.
function readSessionTailWithRepoPi(file, runner, options) {
  return readSessionTail(file, runner, runner === 'pi' ? { ...options, piPackageDirectory: REPO_PI } : options);
}

function killAndClose(proc, signal) {
  proc.killed = true;
  proc.closeNow(signal === 'SIGKILL' ? 137 : 143, signal);
}

function createFakeProcess({ input = 'raw', onKill = killAndClose } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.written = [];
  proc.exitCode = null;
  proc.on('close', code => { proc.exitCode = code; });
  proc.closeNow = (code = 0, signal = null, schedule = fn => fn()) => {
    proc.exitCode = code;
    schedule(() => proc.emit('close', code, signal));
  };
  proc.kill = signal => { onKill(proc, signal); };
  proc.say = value => proc.stdout.write(`${JSON.stringify(value)}\n`);

  if (input === 'json') {
    let pending = '';
    proc.stdin.setEncoding('utf8');
    proc.stdin.on('data', chunk => {
      const rows = (pending + chunk).split('\n');
      pending = rows.pop();
      for (const row of rows) {
        if (!row.trim()) continue;
        const request = JSON.parse(row);
        proc.written.push(request);
        proc.emit('stdin-message', request);
      }
    });
  } else {
    proc.stdin.on('data', chunk => proc.written.push(chunk.toString()));
  }
  return proc;
}

const piRpc = {
  messageUpdate: assistantMessageEvent => ({ type: 'message_update', assistantMessageEvent }),
  messageEnd: (text, fields = {}) => ({
    type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], ...fields },
  }),
  toolStart: ({ toolName, toolCallId, args = {} }) => ({
    type: 'tool_execution_start', toolName, toolCallId, args,
  }),
  toolUpdate: ({ toolName, toolCallId, partialResult }) => ({
    type: 'tool_execution_update', toolName, toolCallId, partialResult,
  }),
  toolEnd: ({ toolName, toolCallId, result, isError = false }) => ({
    type: 'tool_execution_end', toolName, toolCallId, result, isError,
  }),
  turnEnd: () => ({ type: 'turn_end' }),
  agentEnd: () => ({ type: 'agent_end' }),
  agentSettled: () => ({ type: 'agent_settled' }),
  extensionUiRequest: ({ id, method, ...fields }) => ({ type: 'extension_ui_request', id, method, ...fields }),
  getState: ({ sessionId = 'pi-session', isStreaming = false, sessionFile = null } = {}) => ({
    type: 'response', command: 'get_state', success: true, data: { sessionId, isStreaming, sessionFile },
  }),
};

function translatePi(...events) {
  const runner = new PiRunner({ id: 'pi-fixture', workDir: os.tmpdir() });
  return events.flatMap(event => runner.translate(event));
}

function signalOf(type, ...events) {
  const signal = translatePi(...events).find(entry => entry.type === type);
  if (!signal) throw new Error(`PiRunner did not emit ${type}`);
  return signal;
}

const piSignal = {
  delta: text => signalOf('delta', piRpc.messageUpdate({ type: 'text_delta', delta: text })),
  done(text) {
    const messages = text === undefined ? [] : [piRpc.messageEnd(text)];
    return signalOf('done', ...messages, piRpc.agentSettled());
  },
  failure: message => signalOf('failure',
    piRpc.messageEnd('', { stopReason: 'error', errorMessage: message }), piRpc.agentSettled()),
  toolStart: fields => signalOf('tool', piRpc.toolStart(fields)),
  toolUpdate: fields => signalOf('tool', piRpc.toolUpdate(fields)),
  toolEnd: fields => signalOf('tool', piRpc.toolEnd(fields)),
  thinking: text => translatePi(
    piRpc.messageUpdate({ type: 'thinking_start', contentIndex: 0 }),
    piRpc.messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: text }),
    piRpc.messageUpdate({ type: 'thinking_end', contentIndex: 0 }),
  ).filter(entry => entry.type === 'thinking'),
};

module.exports = { createFakeProcess, piRpc, piSignal, readSessionTailWithRepoPi };
