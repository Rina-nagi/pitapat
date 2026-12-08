'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanup, finishPi, makeRuntime, messages, prompts, readyPi,
} = require('./fixtures/runtime-contract-harness');
const { piRpc } = require('./fixtures/pi-fixture');
const { fabricatedOpenerLine, fabricatedOpenerReminder } = require('../src/lib/fabricated-opener');

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

const FABRICATED = '[私聊] 某某：单子合了';
const REMINDER_HEAD = '【App 的提醒，不是她说的话】';
const replayedClaudePrompts = new WeakMap();

// claude flow: send → process starts → init → user replay → assistant message(s) → result.
// pi flow: send → readyPi → message_end events → finishPi.
async function claudeTurn(made, proc, { segments = ['ok'], result = 'ok', sessionId = 'claude-session' } = {}) {
  proc.say({ type: 'system', subtype: 'init', session_id: sessionId });
  const openers = messages(proc).filter(message => message.type === 'user');
  assert.ok(openers.length, 'no Claude prompt written');
  for (const opener of openers.slice(replayedClaudePrompts.get(proc) || 0)) {
    proc.say({ type: 'user', isReplay: true, message: opener.message });
  }
  replayedClaudePrompts.set(proc, openers.length);
  for (const text of segments) {
    proc.say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  }
  proc.say({ type: 'result', result, session_id: sessionId });
}

function startClaude(made, text, opts = { source: 'dm', caller: 'dm' }) {
  const turn = made.rt.send(text, opts);
  turn.catch(() => {});
  assert.ok(made.procs.length >= 1, 'runtime did not spawn a process');
  return turn;
}

function promptText(proc) {
  return prompts(proc).join('\n\n');
}

test('shape: bracket heads are recognized, everything else is not', () => {
  assert.equal(fabricatedOpenerLine('[私聊] 某某：单子合了\n正文'), '[私聊] 某某：单子合了');
  assert.equal(fabricatedOpenerLine('【壳子报的，不是某某自己说的】句子'), '【壳子报的，不是某某自己说的】句子');
  assert.equal(fabricatedOpenerLine('\n\n  [group] 某某: hi'), '[group] 某某: hi');
  assert.equal(fabricatedOpenerLine('[x] 做完了'), null);
  assert.equal(fabricatedOpenerLine('[X] 做完了'), null);
  assert.equal(fabricatedOpenerLine('[ ] 没做完'), null);
  assert.equal(fabricatedOpenerLine('好的'), null);
  assert.equal(fabricatedOpenerLine(`[${'括'.repeat(31)}] x`), null);
  assert.equal(fabricatedOpenerLine('[] 空'), null);
  assert.equal(fabricatedOpenerLine('[没合上的括号'), null);
  assert.equal(fabricatedOpenerLine('【用错配对】x'.replace('】', ']')), null);
  assert.equal(fabricatedOpenerLine('前一行不是空的但不起头\n[group] 某某: hi'), null);
});

test('shape: opener chars are counted as characters, 1–30 inside the brackets', () => {
  assert.equal(fabricatedOpenerLine(`[${'长'.repeat(30)}] x`), `[${'长'.repeat(30)}] x`);
  assert.equal(fabricatedOpenerLine(`[${'长'.repeat(31)}] x`), null);
});

test('reminder text quotes at most 40 characters of the opening line', () => {
  const line = `[私聊] ${'话'.repeat(100)}`;
  const reminder = fabricatedOpenerReminder(line);
  assert.ok(reminder.startsWith(REMINDER_HEAD));
  assert.equal(reminder.includes('话'.repeat(41)), false);
  assert.ok(reminder.includes('是你自己写的，不是收到的消息'));
});


function lastPromptText(proc) {
  return prompts(proc).at(-1) || '';
}

function acceptPiLastPrompt(proc) {
  const request = proc.written.flatMap(line => line.trim().split('\n')).filter(Boolean)
    .map(line => JSON.parse(line)).filter(message => message.type === 'prompt').at(-1);
  assert.ok(request, 'no pi prompt written');
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: true });
}

function rejectPiLastPrompt(proc) {
  const request = proc.written.flatMap(line => line.trim().split('\n')).filter(Boolean)
    .map(line => JSON.parse(line)).filter(message => message.type === 'prompt').at(-1);
  assert.ok(request, 'no pi prompt written');
  proc.say({ type: 'response', command: 'prompt', id: request.id, success: false, error: 'busy' });
}

test('claude: a bracket-headed first segment puts the reminder at the head of the next prompt, once', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [`${FABRICATED}\n接着编`, '正常的一段'] });
    await first;

    const second = startClaude(made, 'again');
    await flush();
    const written = promptText(made.procs[0]);
    assert.ok(written.includes(REMINDER_HEAD), `second prompt missing reminder: ${JSON.stringify(written)}`);
    assert.ok(written.includes(FABRICATED.slice(0, 20)));
    assert.ok(written.indexOf(REMINDER_HEAD) < written.indexOf('again'), 'reminder is not ahead of the message');
    await claudeTurn(made, made.procs[0]);
    await second;

    const third = startClaude(made, 'third');
    await flush();
    const all = promptText(made.procs[0]);
    assert.equal(all.split(REMINDER_HEAD).length - 1, 1, 'reminder appeared more than once');
    await claudeTurn(made, made.procs[0]);
    await third;
  } finally {
    await cleanup(made);
  }
});

test('claude: a plain first segment puts no reminder into the next prompt', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: ['好的，收到'] });
    await first;

    const second = startClaude(made, 'again');
    await flush();
    assert.equal(promptText(made.procs[0]).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: a checkbox-headed first segment puts no reminder into the next prompt', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: ['[x] 做完了\n- [ ] 还剩'] });
    await first;

    const second = startClaude(made, 'again');
    await flush();
    assert.equal(promptText(made.procs[0]).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: only the first segment is read — a bracket head in a later segment is ignored', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: ['先说结论。', `${FABRICATED}\n编的`] });
    await first;

    const second = startClaude(made, 'again');
    await flush();
    assert.equal(promptText(made.procs[0]).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: a noted fabrication dropped by a session switch never reaches a prompt', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [FABRICATED] });
    await first;

    const token = made.rt.beginSessionChange();
    assert.ok(token);
    made.rt.newSession(token);
    made.rt.endSessionChange(token, { opening: true });

    const second = startClaude(made, 'fresh');
    await flush();
    assert.equal(promptText(made.procs.at(-1)).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs.at(-1));
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: a verbatim next turn carries no reminder and keeps it for the one after', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [FABRICATED] });
    await first;

    const command = made.rt.send('/compact', {
      source: 'dm', caller: 'dm:command', command: 'compact', verbatim: true,
    });
    command.catch(() => {});
    await flush();
    assert.equal(promptText(made.procs[0]).split(REMINDER_HEAD).length - 1, 0, 'verbatim turn carried the reminder');
    await claudeTurn(made, made.procs[0], { segments: ['好的'] });
    await command;

    const second = startClaude(made, 'again');
    await flush();
    assert.ok(promptText(made.procs[0]).includes(REMINDER_HEAD), 'the turn after verbatim lost the reminder');
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: a meeting turn carries no reminder and keeps it for the one after', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [FABRICATED] });
    await first;

    const meeting = startClaude(made, 'meeting words', { source: 'meeting:m-1', caller: 'meeting' });
    await flush();
    assert.equal(promptText(made.procs[0]).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs[0], { segments: ['发言'] });
    await meeting;

    const second = startClaude(made, 'again');
    await flush();
    assert.ok(promptText(made.procs[0]).includes(REMINDER_HEAD));
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: todo reminder and fabrication reminder both arrive, each once', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [FABRICATED] });
    await first;

    made.rt.replaceTodo([{ title: '一件事', status: 'in_progress' }]);
    const state = made.rt.todoState.sessions.get(made.rt.localSessionId);
    state.carriedFrom = 'previous-session';
    state.lastReminderAt = null;

    const second = startClaude(made, 'again');
    await flush();
    const written = promptText(made.procs[0]);
    assert.equal(written.split(REMINDER_HEAD).length - 1, 2);
    assert.match(written, /上一轮你回复开头那段/);
    assert.ok(written.endsWith(`again\n\n${REMINDER_HEAD}上一窗留下的待办，先核：\n  [in_progress] 一件事`));
    assert.doesNotMatch(written, /The TodoList tool|Todo list:/);
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('pi: a bracket-headed first segment carries the reminder into the next prompt', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const first = made.rt.send('hello', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await flush();
    readyPi(made.procs[0], 'pi-session');
    made.procs[0].say(piRpc.messageEnd('【壳子报的，不是某某自己说的】合了\n正文'));
    finishPi(made.procs[0]);
    await first;

    const second = made.rt.send('again', { source: 'dm', caller: 'dm' });
    second.catch(() => {});
    await flush();
    const written = promptText(made.procs[0]);
    assert.ok(written.includes(REMINDER_HEAD), `pi second prompt missing reminder: ${JSON.stringify(written)}`);
    finishPi(made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('pi: a rejected prompt does not consume the reminder — the next accepted prompt carries it', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const first = made.rt.send('hello', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await flush();
    readyPi(made.procs[0], 'pi-session');
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd(`${FABRICATED}\n正文`));
    finishPi(made.procs[0]);
    await first;

    const rejected = made.rt.send('again', { source: 'dm', caller: 'dm' });
    rejected.catch(() => {});
    await flush();
    assert.ok(promptText(made.procs[0]).includes(REMINDER_HEAD), 'the written prompt carried the reminder');
    rejectPiLastPrompt(made.procs[0]);
    await rejected.catch(error => error);

    const after = made.rt.send('once more', { source: 'dm', caller: 'dm' });
    after.catch(() => {});
    await flush();
    const written = promptText(made.procs[0]);
    assert.ok(written.includes(REMINDER_HEAD),
      `the prompt after a rejection lost the reminder: ${JSON.stringify(written)}`);
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd('好'));
    finishPi(made.procs[0]);
    await after;
  } finally {
    await cleanup(made);
  }
});

test('pi: an accepted prompt consumes the reminder — the turn after carries none', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const first = made.rt.send('hello', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await flush();
    readyPi(made.procs[0], 'pi-session');
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd(`${FABRICATED}\n正文`));
    finishPi(made.procs[0]);
    await first;

    const second = made.rt.send('again', { source: 'dm', caller: 'dm' });
    second.catch(() => {});
    await flush();
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd('好'));
    finishPi(made.procs[0]);
    await second;

    const third = made.rt.send('third', { source: 'dm', caller: 'dm' });
    third.catch(() => {});
    await flush();
    const written = lastPromptText(made.procs[0]);
    assert.equal(written.includes(REMINDER_HEAD), false,
      `an accepted prompt still leaked the reminder into the next turn: ${JSON.stringify(written)}`);
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd('好'));
    finishPi(made.procs[0]);
    await third;
  } finally {
    await cleanup(made);
  }
});

test('pi: a rotated session voids the old note and the new session still remembers once', async () => {
  const made = makeRuntime({ runner: 'pi' });
  try {
    const first = made.rt.send('hello', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await flush();
    readyPi(made.procs[0], 'pi-session');
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd(`${FABRICATED}\n正文`));
    finishPi(made.procs[0]);
    await first;

    // The runner reports a different cli session between turns: the ledger rotates,
    // and the note remembered for the old session can never be delivered again.
    readyPi(made.procs[0], 'pi-session-rotated');
    await flush();
    const rotated = made.rt.send('again', { source: 'dm', caller: 'dm' });
    rotated.catch(() => {});
    await flush();
    const afterRotation = lastPromptText(made.procs[0]);
    assert.equal(afterRotation.includes(REMINDER_HEAD), false,
      `a note from the rotated-away session reached a prompt: ${JSON.stringify(afterRotation)}`);
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd(`${FABRICATED}\n新会话又编了一次`));
    finishPi(made.procs[0]);
    await rotated;

    const second = made.rt.send('once more', { source: 'dm', caller: 'dm' });
    second.catch(() => {});
    await flush();
    const written = lastPromptText(made.procs[0]);
    assert.ok(written.includes(REMINDER_HEAD),
      `the new session's own fabrication never reached a prompt: ${JSON.stringify(written)}`);
    acceptPiLastPrompt(made.procs[0]);
    made.procs[0].say(piRpc.messageEnd('好'));
    finishPi(made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('claude: a failed write consumes neither the reminder nor the shell receipt', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    const first = startClaude(made, 'hello');
    await flush();
    await claudeTurn(made, made.procs[0], { segments: [FABRICATED] });
    await first;

    made.rt._pendingShellResults.push({
      localSessionId: made.rt.localSessionId, formatted: 'SHELL RECEIPT',
    });

    // A write callback error is not a model replay: prefixes stay for a later accepted prompt.
    const proc = made.procs[0];
    const originalWrite = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = (chunk, callback) => {
      if (typeof callback === 'function') process.nextTick(() => callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
      return false;
    };
    const broken = startClaude(made, 'again');
    broken.catch(() => {});
    await flush();
    await claudeTurn(made, proc);
    await broken;

    proc.stdin.write = originalWrite;
    const third = startClaude(made, 'once more');
    await flush();
    const written = promptText(proc);
    assert.ok(written.includes(REMINDER_HEAD),
      `a failed write consumed the reminder: ${JSON.stringify(written)}`);
    assert.ok(written.includes('SHELL RECEIPT'),
      `a failed write consumed the shell receipt: ${JSON.stringify(written)}`);
    await claudeTurn(made, proc);
    await third;
  } finally {
    await cleanup(made);
  }
});

test('claude: a whole-reply bracket head is not read for a textSegments runner', async () => {
  const made = makeRuntime({ runner: 'claude' });
  try {
    // claude reports every text segment on its own; if none of them opens with a
    // bracket head, the finished reply as a whole is not re-read.
    const first = startClaude(made, 'hello');
    await flush();
    const proc = made.procs[0];
    proc.say({ type: 'system', subtype: 'init', session_id: 'claude-session' });
    proc.say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '先看这段。' }] } });
    proc.say({ type: 'result', result: `${FABRICATED}\n整段`, session_id: 'claude-session' });
    await first;

    const second = startClaude(made, 'again');
    await flush();
    assert.equal(promptText(made.procs[0]).includes(REMINDER_HEAD), false);
    await claudeTurn(made, made.procs[0]);
    await second;
  } finally {
    await cleanup(made);
  }
});

test('acp: no text:end — a bracket-headed whole reply carries the reminder into the next prompt', async t => {
  t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const { fakeProcess } = require('./fixtures/runtime-contract-harness');
    const child = fakeProcess();
    setImmediate(() => callback(null, JSON.stringify({ models: [] })));
    return child;
  });
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fab-acp-home-'));
  const made = makeRuntime({ runner: 'acp', config: {
    acp: { provider: 'kiro', env: { HOME: home } },
    homeIdentity: { id: 'fixture-home', aliases: [] },
  }, deps: { acpQuotas: { kiro: { get: async () => null } } } });
  const { messages } = require('./fixtures/runtime-contract-harness');
  const answer = (proc, method, result) => {
    const request = messages(proc).findLast(value => value.method === method);
    assert.ok(request, method);
    proc.say({ jsonrpc: '2.0', id: request.id, ...(result.error ? { error: result.error } : { result }) });
  };
  const acpPromptText = proc => messages(proc)
    .filter(value => value.method === 'session/prompt')
    .flatMap(value => value.params.prompt).filter(item => item.type === 'text')
    .map(item => item.text).join('\n');
  try {
    const first = made.rt.send('hello', { source: 'dm', caller: 'dm' });
    first.catch(() => {});
    await flush();
    const proc = made.procs.at(-1);
    answer(proc, 'initialize', { protocolVersion: 1 });
    await flush();
    answer(proc, 'session/new', { sessionId: 'new-session' });
    await flush();
    proc.say({ method: 'session/update', params: { sessionId: 'new-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${FABRICATED}\n整段回复` },
    } } });
    answer(proc, 'session/prompt', { stopReason: 'end_turn' });
    await first;

    const second = made.rt.send('again', { source: 'dm', caller: 'dm' });
    second.catch(() => {});
    await flush();
    const written = acpPromptText(proc);
    assert.ok(written.includes(REMINDER_HEAD), `acp second prompt missing reminder: ${JSON.stringify(written)}`);
    answer(proc, 'session/prompt', { stopReason: 'end_turn' });
    await second;
  } finally {
    for (const proc of made.procs) proc.emit('close', 0);
    await cleanup(made);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
