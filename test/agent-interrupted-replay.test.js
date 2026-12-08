'use strict';

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { assert, rig, tick, ready, begin, prompts, replace, finish, piRpc } = require('./fixtures/interrupted-replay.cjs');

test('silent requested restart replays the exact stdin prompt and keeps its original waiter and turn', async t => {
  const h = rig(t);
  let started = 0, written = 0, accepted = 0, fresh = 0, reminded = 0;
  h.rt.ensureLocalSession();
  h.rt.replaceTodo([{ title: 'the original due reminder', status: 'pending' }]);
  for (let i = 0; i < 10; i++) h.rt.todoState.turnCompleted(h.rt.localSessionId);
  const markReminded = h.rt.todoState.markReminded.bind(h.rt.todoState);
  t.mock.method(h.rt.todoState, 'markReminded', (...args) => { reminded++; return markReminded(...args); });
  const first = await begin(h, '原话\n  不要丢 🐭', {
    onStart() { started++; }, onPromptWritten() { written++; }, onPromptAccepted() { accepted++; },
    freshness() { fresh++; return null; },
  });
  assert.equal(prompts(h.procs[0]).length, 1, 'the old process really read the opener');
  assert.match(first.prompt, /the original due reminder/);
  assert.ok(h.rt.readTodo().lastReminderAt);
  h.procs[0].say(piRpc.messageUpdate({ type: 'thinking_start', contentIndex: 0 }));
  await tick();
  let rejected = null, resolved = false;
  first.work.then(() => { resolved = true; }, error => { rejected = error; });
  h.rt.restart();
  await tick();
  assert.equal(rejected, null, 'the original caller must not get a restart error');
  assert.equal(resolved, false, 'the caller waits for the real answer');
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), [first.prompt], 'the replacement stdin gets exactly the original bytes once');
  assert.equal(h.rt.currentJob._turn.id, first.turnId);
  await finish(h);
  const result = await first.work;
  assert.equal(result.text, '真回话');
  assert.equal(result.turn.id, first.turnId);
  assert.equal(result.turn.incomplete, false);
  assert.ok(result.turn.items.some(item => item.type === 'thought'));
  assert.ok(result.turn.items.some(item => item.text === 'process restarted on request'));
  assert.deepEqual({ started, written, accepted, fresh, reminded }, { started: 1, written: 1, accepted: 1, fresh: 1, reminded: 1 });
  const rows = h.book.query().entries;
  assert.equal(rows.filter(row => row.kind === 'turn-start').length, 2);
  assert.equal(rows.filter(row => row.kind === 'turn-end').length, 2);
  assert.ok(rows.some(row => row.kind === 'turn-end' && row.level === 'info' && /replay/.test(row.text)));
  t.diagnostic(`replay event order: ${h.events.map(event => event.kind === 'state' ? `state:${event.state}`
    : event.kind === 'activity' ? `activity:${event.phase}` : 'done').join(' → ')}`);
});

test('a replay supplies the first prompt-written notification if the first process never acknowledged it', async t => {
  const h = rig(t);
  let written = 0, accepted = 0;
  const work = h.rt.send('回执前被掐的原话', {
    onPromptWritten() { written++; }, onPromptAccepted() { accepted++; },
  });
  h.procs[0].say(piRpc.getState({ sessionId: 'replay-session' }));
  await tick();
  const [prompt] = prompts(h.procs[0]);
  assert.ok(prompt);
  assert.equal(written, 0);
  assert.equal(accepted, 0);
  h.rt.restart();
  await tick();
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), [prompt]);
  assert.equal(written, 1, 'the original callback eventually receives its one real acknowledgement');
  await finish(h);
  assert.equal((await work).text, '真回话');
  assert.equal(written, 1);
  assert.equal(accepted, 1);
});

test('a silent process exit replays after the existing backoff, not before it', async t => {
  const h = rig(t);
  const first = await begin(h);
  h.procs[0].closeNow(1);
  await tick();
  assert.equal(h.procs.length, 1);
  assert.equal(h.rt.queue[0], first.job);
  t.mock.timers.tick(1999);
  assert.equal(h.procs.length, 1);
  t.mock.timers.tick(1);
  await ready(h);
  assert.deepEqual(prompts(h.procs[1]), [first.prompt]);
  await finish(h);
  assert.equal((await first.work).text, '真回话');
  assert.ok(h.book.query().entries.some(entry => entry.kind === 'turn-end'
    && entry.level === 'info' && /process exited.*replay/.test(entry.text)));
});

for (const exit of ['restart', 'crash']) {
  for (const output of ['text', 'tool', 'ended-tool', 'approval', 'ended-approval', 'unknown']) {
    test(`${exit} after ${output} cannot automatically replay the opener`, async t => {
      const h = rig(t);
      const first = await begin(h);
      if (output === 'text') h.procs[0].say(piRpc.messageUpdate({ type: 'text_delta', delta: 'partial' }));
      if (output.includes('tool')) {
        h.procs[0].say(piRpc.toolStart({ toolName: 'read', toolCallId: 'one' }));
        if (output === 'ended-tool') h.procs[0].say(piRpc.toolEnd({ toolName: 'read', toolCallId: 'one', result: {} }));
      }
      if (output.includes('approval')) {
        h.procs[0].say(piRpc.extensionUiRequest({ id: 'card', method: 'confirm', title: 'approve' }));
        if (output === 'ended-approval') h.rt.answerApproval('card', 'deny');
      }
      if (output === 'unknown') h.procs[0].say({ type: 'new-unrecognized-output', value: 1 });
      await tick();
      if (exit === 'restart') h.rt.restart();
      else h.procs[0].closeNow(1);
      assert.equal(h.rt.queue.length, 0, 'side effects must not run a second time');
      if (output === 'text') assert.equal((await first.work).text, 'partial');
      else await assert.rejects(first.work, /mid-turn/);
    });
  }
}

test('two restart requests before close keep one queued replay, and a second interrupted attempt ends it', async t => {
  const h = rig(t);
  const first = await begin(h);
  h.rt.restart(); h.rt.restart();
  assert.deepEqual(h.rt.queue, [first.job]);
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), [first.prompt]);
  h.rt.restart();
  assert.equal(h.rt.queue.length, 0, 'a third attempt is forbidden');
  await assert.rejects(first.work, /restarted on request/);
  await replace(h, 1);
  assert.deepEqual(prompts(h.procs[2]), []);
});

for (const exit of ['restart', 'crash']) test(`${exit}: replay precedes undelivered interjections, an old prepend, and messages arriving during restart`, async t => {
  const h = rig(t);
  const first = await begin(h, 'opener', { caller: 'dm' });
  const queued = h.rt.send('queued', { source: 'dm', prepend: true });
  h.procs[0].say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: first.prompt }] } });
  await tick();
  const interjection = h.rt.interject('interjection', { source: 'dm', caller: 'dm' });
  assert.ok(interjection, 'the process accepted a pending interjection ticket');
  if (exit === 'restart') h.rt.restart();
  else h.procs[0].closeNow(1);
  assert.deepEqual(h.rt.queue.map(job => job.message), ['opener', 'interjection', 'queued']);
  const late = h.rt.send('late', { source: 'dm', prepend: true });
  if (exit === 'restart') await replace(h, 0);
  else { t.mock.timers.tick(2000); await ready(h); }
  assert.deepEqual(prompts(h.procs[1]), [first.prompt]);
  for (const expected of ['interjection', 'queued', 'late']) {
    await finish(h);
    assert.equal(prompts(h.procs[1]).at(-1), expected);
  }
  await finish(h);
  await Promise.all([first.work, interjection, queued, late]);
  assert.deepEqual(prompts(h.procs[1]), [first.prompt, 'interjection', 'queued', 'late']);
});

for (const [timing, toolStarted] of [
  ['PreToolUse', false], ['UserPromptSubmit', false], ['PreToolUse', true],
]) {
  test(`Claude ${timing} ${toolStarted ? 'after' : 'before'} tool start keeps the replay boundary`, async t => {
    const h = rig(t, { runner: 'claude', pi: undefined });
    fs.mkdirSync(path.join(h.root, '.agents'));
    fs.writeFileSync(path.join(h.root, '.agents', 'hooks.json'), JSON.stringify({ hooks: {
      [timing]: [{ hooks: [{ type: 'command', command: 'echo fixture' }] }],
    } }));
    const first = await begin(h);
    assert.equal(h.rt.runner.toolExecutionMayPrecedeSignal, false);
    assert.equal(Reflect.set(h.rt.runner, 'toolExecutionMayPrecedeSignal', true), false);
    if (toolStarted) {
      h.procs[0].say({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'native-tool', name: 'Bash', input: { command: 'echo fixture' } },
      ] } });
      await tick();
    }
    h.rt.restart();
    if (toolStarted) {
      assert.equal(h.rt.queue.length, 0, 'an observed native tool start must not execute twice');
      await assert.rejects(first.work, /mid-turn/);
    } else {
      assert.deepEqual(h.rt.queue, [first.job]);
      await replace(h, 0);
      assert.deepEqual(prompts(h.procs[1]), [first.prompt]);
      await finish(h);
      assert.equal((await first.work).text, '真回话');
    }
  });
}

for (const ending of ['stop', 'watchdog', 'abort', 'session-change', 'missing-snapshot', 'unknown-tool-order']) {
  test(`${ending} leaves a silent opener on the original non-replay path`, async t => {
    const h = rig(t);
    let options = {};
    if (ending === 'session-change') options.sessionChangeToken = h.rt.beginSessionChange();
    const first = await begin(h, 'silent', options);
    if (ending === 'stop') h.rt.stop();
    if (ending === 'watchdog') h.rt._killAndRestart('no output for 1min', { watchdog: { message: 'probe' } });
    if (ending === 'abort') { h.rt.abort(); h.rt.restart(); }
    if (ending === 'session-change') h.rt.restart();
    if (ending === 'missing-snapshot') { delete first.job._restartReplay; h.rt.restart(); }
    if (ending === 'unknown-tool-order') {
      Object.defineProperty(h.rt.runner, 'toolExecutionMayPrecedeSignal', { get: () => undefined });
      h.rt.restart();
    }
    assert.equal(h.rt.queue.length, 0);
    await assert.rejects(first.work);
  });
}

test('stop while the original process is dying removes the queued replay rather than resurrecting it', async t => {
  const h = rig(t);
  const first = await begin(h);
  h.rt.restart();
  assert.equal(h.rt.queue.length, 1);
  h.rt.stop();
  assert.equal(h.rt.queue.length, 0);
  await assert.rejects(first.work, /process stopped/);
  h.procs[0].closeNow(0);
  await tick();
  assert.equal(h.procs.length, 1);
});

test('a dynamic background prompt is composed only once and replayed byte-for-byte', async t => {
  const h = rig(t);
  let composed = 0;
  const first = await begin(h, 'unused', { source: 'background', caller: 'self-wake', showReply: true,
    composeMessage() { composed++; return composed === 1 ? 'first composed prompt\n🐭' : ''; } });
  h.rt.restart();
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), ['first composed prompt\n🐭']);
  await finish(h);
  await first.work;
  assert.equal(composed, 1);
});

test('a non-stop locked-turn failure does not cancel an already queued replay', async t => {
  const h = rig(t);
  const first = await begin(h);
  h.rt.restart();
  const token = h.rt.beginSessionChange({ force: true });
  assert.ok(token);
  const locked = h.rt.send('locked greeting', { source: 'background', caller: 'wash', sessionChangeToken: token });
  locked.catch(() => {});
  await replace(h, 0);
  assert.equal(h.rt.currentJob.message, 'locked greeting');
  assert.equal(h.rt.queue[0], first.job);
  h.procs[1].closeNow(1);
  await assert.rejects(locked, /process exited/);
  assert.equal(h.rt.queue[0], first.job, 'only an explicit stop may cancel the queued replay');
  h.rt.endSessionChange(token);
  t.mock.timers.tick(2000);
  await ready(h);
  assert.deepEqual(prompts(h.procs[2]), [first.prompt]);
  await finish(h);
  assert.equal((await first.work).text, '真回话');
});

for (const runner of ['pi', 'claude']) test(`${runner}: replacement thinking remains separate from the interrupted thought`, async t => {
  const h = rig(t, { runner });
  const thinkingEvents = [];
  h.manager.on('thinking', event => thinkingEvents.push(event));
  const first = await begin(h);
  const think = (proc, phase, text) => proc.say(runner === 'pi'
    ? piRpc.messageUpdate({ type: `thinking_${phase}`, contentIndex: 0, ...(text ? { delta: text } : {}) })
    : { type: 'stream_event', event: { index: 0, ...(phase === 'start'
      ? { type: 'content_block_start', content_block: { type: 'thinking' } }
      : phase === 'delta' ? { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: text } }
        : { type: 'content_block_stop' }) } });
  think(h.procs[0], 'start');
  think(h.procs[0], 'delta', '旧进程正在想');
  await tick();
  assert.deepEqual(first.job._turn.items.filter(item => item.type === 'thought')
    .map(item => [item.text, item.status]), [['旧进程正在想', 'running']]);
  h.rt.restart();
  await replace(h);
  assert.deepEqual(prompts(h.procs[1]), [first.prompt]);
  think(h.procs[1], 'start');
  think(h.procs[1], 'delta', '新进程重新想');
  think(h.procs[1], 'end');
  await finish(h);
  const result = await first.work;
  assert.equal(result.turn.id, first.turnId);
  assert.deepEqual(result.turn.items.filter(item => item.type === 'thought' || /restarted on request/.test(item.text))
    .map(item => [item.type, item.text, ...(item.type === 'thought' ? [item.status] : [])]), [
    ['thought', '旧进程正在想', 'incomplete'], ['flow', 'process restarted on request'],
    ['thought', '新进程重新想', 'done'],
  ]);
  const thoughts = result.turn.items.filter(item => item.type === 'thought');
  assert.notEqual(thoughts[0].id, thoughts[1].id);
  assert.deepEqual(thinkingEvents.map(event => event.id),
    [thoughts[0].id, thoughts[0].id, thoughts[1].id, thoughts[1].id, thoughts[1].id],
    'live events use exactly the same separate identities as the final record');
});

for (const exit of ['restart', 'crash']) for (const [kind, bytes, replay] of [
  ['partial frame', '{"type":"message_update","assistantMessageEvent":', false],
  ['malformed complete frame', '{"type":"message_update","assistantMessageEvent":\n', false],
  ['whitespace only', ' \t\r', true],
]) test(`${exit}: ${kind} keeps the pre-translation replay boundary`, async t => {
  const h = rig(t);
  const first = await begin(h);
  const outcome = first.work.then(() => 'reply', error => error.interrupted);
  h.procs[0].stdout.write(bytes);
  await tick();
  if (exit === 'restart') { h.rt.restart(); await replace(h); }
  else { h.procs[0].closeNow(1); await tick(); t.mock.timers.tick(2000); await ready(h); }
  const writes = prompts(h.procs[1]);
  if (writes.length) await finish(h);
  assert.deepEqual({ writes, outcome: await outcome }, {
    writes: replay ? [first.prompt] : [], outcome: replay ? 'reply' : exit === 'restart' ? 'restarted' : 'process-lost',
  });
});

test('a completed Pi automatic wash opens before the queued interrupted replay and releases the whole queue', async t => {
  const h = rig(t);
  const first = await begin(h, '原来没答的人话');
  assert.equal(h.rt.armWashStop('step'), true);
  h.procs[0].say(piRpc.extensionUiRequest({ method: 'notify',
    message: `mousecrew-wash-stop:${JSON.stringify({ phase: 'stop', turnIndex: 0, session: h.rt.sessionId })}` }));
  await tick();
  assert.equal(h.rt.washStopPending(), true);
  h.rt.restart();
  assert.deepEqual(h.rt.queue, [first.job]);
  const token = h.rt.beginSessionChange();
  assert.ok(token, 'the real wash-stop gate admits the session change with the replay waiting');
  assert.notEqual(h.rt.newSession(token, undefined, 'wash').ok, false);
  assert.equal(h.rt.endSessionChange(token, { opening: true }), true);
  const opening = h.manager.sendBackgroundMessage('one', '洗脸后先读交接', { showReply: true, caller: 'wash' });
  opening.catch(() => {});
  assert.deepEqual(h.rt.queue.map(job => job.message), ['洗脸后先读交接', '原来没答的人话'],
    'the automatic wash opening must precede the interrupted replay');
  await replace(h, 0);
  assert.deepEqual(prompts(h.procs[1]), ['洗脸后先读交接'], 'the replacement must actually read its opening first');
  await finish(h, '交接读完');
  assert.equal((await opening).text, '交接读完');
  assert.deepEqual(prompts(h.procs[1]), ['洗脸后先读交接', first.prompt], 'the original prompt must follow without the wash gate holding it');
  await finish(h);
  const result = await first.work;
  assert.equal(result.text, '真回话');
  assert.equal(result.turn.id, first.turnId);
  assert.deepEqual(h.rt.queue, []);
});
