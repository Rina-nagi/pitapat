'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');
const readPiConversation = require('../kit/import/readPiConversation');
const estimateMessageTokens = require('../kit/import/estimateMessageTokens');
const { until, rig, texts, notice: toolsNotice, relayEnd, seedTarget, recordedSource } = require('./fixtures/companion-carry-rig.cjs');

const plainMessage = (role, text, timestamp = '2026-11-01T00:00:00.000Z') => ({
  role, text, timestamp, estimatedTokens: estimateMessageTokens(text),
});
const toolsRig = (t, options = {}) => rig(t, { ...options, relay: { enabled: true, content: 'messages_and_tools' } });
const occurrences = (text, part) => text.split(part).length - 1;

async function carried(h, id = 'b') {
  const cfg = h.manager.get(id), rt = h.manager.runtime(id);
  if (cfg.runner === 'pi') return texts(h.context(id));
  const conversation = await readClaudeCodeConversation(rt.currentSessionFile(), { separateSummary: true });
  return [...(conversation.summary ? [conversation.summary] : []), ...conversation.messages.map(row => row.text)];
}

for (const sourceRunner of ['pi', 'claude']) test(`tool relay reads the previous ${sourceRunner} native calls and uses the latest handoff from every main`, async t => {
  const h = await toolsRig(t, { sourceRunner, runner: sourceRunner === 'pi' ? 'claude' : 'pi' });
  const old = seedTarget(h, 'b', 'OLD-TARGET'), source = recordedSource(h, 'a');
  h.handoff('a', 'older.md', 'OLDER-HANDOFF', '2026-10-16T00:00:00Z');
  h.handoff('c', 'latest.md', 'LATEST-ALL-MAINS', '2026-10-18T00:00:00Z');
  const before = h.prompts.length;
  await h.complete('b', 'TOOLS-CURRENT');
  const result = (await carried(h)).join('\n');
  assert.equal(occurrences(result, 'LATEST-ALL-MAINS'), 1);
  assert.match(result, /用 (?:read|Read) 读了/);
  assert.match(result, sourceRunner === 'pi' ? /输出开头：17 23 41/ : /controlled recording input/);
  assert.equal(h.prompts.length - before, 1, 'only her current line runs a model turn');
  assert.equal(h.prompts.filter(row => row.text === 'TOOLS-CURRENT').length, 1);
  assert.deepEqual(fs.readFileSync(source.path), source.bytes);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  assert.equal(toolsNotice(h), '已携带此前的对话消息和工具记录，从「A」接力到「B」。');
  assert.equal(relayEnd(h).count, sourceRunner === 'pi' ? 4 : 2);
  const markers = sourceRunner === 'pi'
    ? ['TOOL-OLD:', 'OLD-TOOL-ANSWER-1', '用 read', 'FIELD-ANSWER-2', 'OLD-FOLLOWUP:', 'FIELD-ANSWER-3']
    : ['MARK-probe-s7ab-two-tools-TWOTOOL-AB', 'RECORDED-ANSWER-22', '用 Read', '用 Bash', 'RECORDED-ANSWER-23'];
  let previous = -1;
  for (const marker of markers) {
    const index = result.indexOf(marker);
    assert.ok(index > previous, `${marker} remains in the existing MOU1094 conversation order`);
    previous = index;
  }
  const original = h.ctx.conversationArchive.sourceFor(h.manager.get('b'));
  assert.ok(original.some(row => row.content === 'TOOLS-CURRENT'));
  assert.equal(original.some(row => row.content === toolsNotice(h)), false);
  assert.equal(fs.readdirSync(washDirectories(h.root, 'c').handoff).length, 1);
});

for (const sourceRunner of ['pi', 'claude']) for (const summary of ['SAME-HANDOFF', 'OLDER-SUMMARY']) {
  test(`${sourceRunner} opening ${summary} is not replayed beside the latest handoff or merged into her first line`, async t => {
    const h = await toolsRig(t, { sourceRunner });
    seedTarget(h, 'a', [plainMessage('user', 'AFTER-HANDOFF'), plainMessage('assistant', 'AFTER-REPLY')], summary);
    h.handoff('c', 'latest.md', 'SAME-HANDOFF', '2026-10-31T00:00:00Z');
    await h.complete('b', 'summary boundary');
    const result = (await carried(h)).join('\n');
    assert.equal(occurrences(result, 'SAME-HANDOFF'), 1, 'the current handoff occurs once');
    assert.equal(occurrences(result, 'AFTER-HANDOFF'), 1, 'the first real user message still occurs once');
    assert.equal(occurrences(result, 'AFTER-REPLY'), 1);
    if (summary === 'OLDER-SUMMARY') assert.equal(occurrences(result, summary), 0, 'the older opening summary is covered');
  });
}

for (const sourceRunner of ['pi', 'claude']) test(`${sourceRunner} uses its opening summary only when there is no handoff file`, async t => {
  const h = await toolsRig(t, { sourceRunner });
  seedTarget(h, 'a', [plainMessage('user', 'FIRST-AFTER-SUMMARY')], 'SESSION-SUMMARY');
  await h.complete('b', 'summary without file');
  assert.deepEqual(await carried(h), ['SESSION-SUMMARY', 'FIRST-AFTER-SUMMARY']);
  assert.equal(toolsNotice(h), '已携带此前的对话消息和工具记录，从「A」接力到「B」。');
  assert.equal(fs.existsSync(washDirectories(h.root, 'a').handoff), false);
});

test('without any handoff or opening summary the whole previous conversation is carried without model-generated handoffs', async t => {
  const h = await toolsRig(t);
  seedTarget(h, 'a', [plainMessage('user', 'WHOLE-QUESTION'), plainMessage('assistant', 'WHOLE-ANSWER')]);
  await h.complete('b', 'no handoff anywhere');
  assert.deepEqual(await carried(h), ['WHOLE-QUESTION', 'WHOLE-ANSWER']);
  assert.equal(h.prompts.length, 1);
  for (const id of ['a', 'b', 'c']) assert.equal(fs.existsSync(washDirectories(h.root, id).handoff), false);
});

test('A to B to A to B keeps exactly one handoff and one copy of every carried message', async t => {
  const h = await toolsRig(t, { runner: 'claude' });
  seedTarget(h, 'a', [plainMessage('user', 'ONCE-QUESTION'), plainMessage('assistant', 'ONCE-ANSWER')], 'RELAY-HANDOFF');
  h.handoff('c', 'latest.md', 'RELAY-HANDOFF', '2026-10-31T00:00:00Z');
  await h.complete('b', 'second window');
  const second = (await carried(h)).join('\n');
  await h.complete('a', 'third window');
  await h.complete('b', 'fourth window');
  const fourth = (await carried(h)).join('\n');
  for (const part of ['RELAY-HANDOFF', 'ONCE-QUESTION', 'ONCE-ANSWER']) {
    assert.equal(occurrences(fourth, part), 1, `${part} occurs once after A→B→A→B`);
  }
  assert.equal(fourth.length, second.length, 'the fourth window did not grow a duplicate segment');
});

test('tool relay omits native messages covered by the handoff', async t => {
  const h = await toolsRig(t);
  seedTarget(h, 'a', [plainMessage('user', 'COVERED-OLD', '2026-10-30T00:00:00Z'),
    plainMessage('assistant', 'NEW-NATIVE', '2026-11-01T00:00:00Z')]);
  h.handoff('c', 'latest.md', 'DATE-HANDOFF', '2026-10-31T00:00:00Z');
  await h.complete('b', 'native date boundary');
  assert.deepEqual(await carried(h), ['DATE-HANDOFF', 'NEW-NATIVE']);
});

for (const sourceRunner of ['pi', 'claude']) test(`${sourceRunner} same-role native rows are filtered before merging across the handoff`, async t => {
  const h = await toolsRig(t, { sourceRunner, runner: sourceRunner === 'pi' ? 'claude' : 'pi' });
  const source = seedTarget(h, 'a', [plainMessage('user', 'COVERED-BEFORE', '2026-10-30T00:00:00Z'),
    plainMessage('user', 'KEPT-AFTER', '2026-11-01T00:00:00Z'),
    plainMessage('assistant', 'KEPT-REPLY', '2026-11-01T00:00:01Z')]);
  const read = sourceRunner === 'pi' ? readPiConversation : readClaudeCodeConversation;
  const original = await read(source.path);
  assert.deepEqual(original.messages.map(row => row.text), ['COVERED-BEFORE\n\nKEPT-AFTER', 'KEPT-REPLY']);
  h.handoff('c', 'latest.md', 'SAME-ROLE-HANDOFF', '2026-10-31T00:00:00Z');
  await h.complete('b', 'same-role native date boundary');
  assert.deepEqual(await carried(h), ['SAME-ROLE-HANDOFF', 'KEPT-AFTER', 'KEPT-REPLY'], 'the post-handoff row remains present');
  assert.deepEqual(await read(source.path), original, 'default reading retains the original same-role merge');
  assert.deepEqual(fs.readFileSync(source.path), source.bytes);
  assert.equal(h.prompts.filter(row => row.text === 'same-role native date boundary').length, 1);
});

for (const [sourceRunner, runner] of [['pi', 'pi'], ['pi', 'claude'], ['claude', 'claude']]) {
  test(`tool relay ${sourceRunner} to ${runner} retains an unparseable native timestamp even when the handoff mtime is in the future`, async t => {
    const h = await toolsRig(t, { sourceRunner, runner });
    seedTarget(h, 'b', 'UNKNOWN-TIME-OLD-TARGET');
    seedTarget(h, 'a', [plainMessage('user', 'UNKNOWN-NATIVE-TIME', 'not-a-date')]);
    h.handoff('c', 'latest.md', 'FUTURE-HANDOFF', '2030-01-01T00:00:00Z');
    await h.complete('b', 'invalid native date');
    assert.deepEqual(await carried(h), ['FUTURE-HANDOFF', 'UNKNOWN-NATIVE-TIME']);
    assert.equal(h.flows.some(event => event.text.startsWith('没能把聊天带过来：')), false);
    assert.equal(h.prompts.filter(row => row.text === 'invalid native date').length, 1);
  });
}

for (const failure of ['no-file-runner', 'missing', 'broken', 'empty-tail']) test(`tool relay ${failure} falls back through the real originals reader`, async t => {
  const h = await toolsRig(t, { sourceRunner: failure === 'no-file-runner' ? 'exec' : 'pi' });
  if (failure !== 'no-file-runner') {
    const source = seedTarget(h, 'a', [plainMessage('user', 'BEFORE-HANDOFF', '2026-10-30T00:00:00Z')]);
    if (failure === 'missing') fs.unlinkSync(source.path);
    if (failure === 'broken') fs.appendFileSync(source.path, 'not valid json\n');
  }
  h.handoff('c', 'latest.md', 'FALLBACK-HANDOFF', '2026-10-31T00:00:00Z');
  h.record('a', 'user', 'FALLBACK-QUESTION', '2026-11-01T00:00:00Z');
  h.record('a', 'assistant', 'FALLBACK-ANSWER', '2026-11-01T00:00:01Z');
  await h.complete('b', `fallback ${failure}`);
  assert.deepEqual(await carried(h), ['FALLBACK-HANDOFF', 'FALLBACK-QUESTION', 'FALLBACK-ANSWER']);
  assert.equal(toolsNotice(h), '已携带此前的对话消息，从「A」接力到「B」。原来的会话读不出来，这回只带了对话消息。');
  if (failure === 'no-file-runner') assert.equal(relayEnd(h).count, 2);
  assert.equal(h.prompts.filter(row => row.text === `fallback ${failure}`).length, 1);
});

test('tool relay overflow keeps the handoff and the latest fitting native messages', async t => {
  const h = await toolsRig(t, { size: 100 });
  seedTarget(h, 'a', Array.from({ length: 12 }, (_, index) => plainMessage(index % 2 ? 'assistant' : 'user', `${index}:` + '中'.repeat(20))));
  h.handoff('c', 'latest.md', 'BUDGET-SUMMARY', '2026-10-31T00:00:00Z');
  await h.complete('b', 'small native budget');
  const result = await carried(h);
  assert.equal(result[0], 'BUDGET-SUMMARY');
  assert.match(result.at(-1), /^11:/);
  assert.ok(result.length > 1 && result.length < 13);
  assert.ok(result.reduce((sum, text) => sum + estimateMessageTokens(text), 0) <= 80);
  assert.match(toolsNotice(h), /更早的装不下，没带/);
});

test('tool relay without a known target context uses 40000', async t => {
  const h = await toolsRig(t, { size: new Error('unknown model context') });
  seedTarget(h, 'a', [plainMessage('user', '中'.repeat(23000)), plainMessage('assistant', '中'.repeat(18000))]);
  await h.complete('b', 'unknown tools budget');
  assert.deepEqual(await carried(h), ['中'.repeat(18000)]);
  assert.match(toolsNotice(h), /更早的装不下/);
});

test('tool relay applies the target prewrite margin instead of the larger model context', async t => {
  const h = await toolsRig(t, { size: 200000, autoWash: { enabled: true, by: 'tokens', limit: 50000 } });
  seedTarget(h, 'a', [plainMessage('user', '中'.repeat(12000)), plainMessage('assistant', '中'.repeat(8000))]);
  await h.complete('b', 'native prewrite margin');
  assert.deepEqual(await carried(h), ['中'.repeat(8000)]);
});

for (const summary of [undefined, 'OPENING-TOOLS-SUMMARY']) test(`a target without session files receives native messages in its opening handoff: ${summary !== undefined}`, async t => {
  const h = await toolsRig(t, { runner: 'exec' });
  seedTarget(h, 'a', [plainMessage('user', 'NATIVE-OPENING-QUESTION'), plainMessage('assistant', 'NATIVE-OPENING-ANSWER')]);
  if (summary) h.handoff('c', 'latest.md', summary, '2026-10-31T00:00:00Z');
  await h.complete('b', 'current opening tools');
  const file = h.manager.runtime('b').currentOpeningHandoffFile();
  assert.equal(fs.readFileSync(file, 'utf8').trim(), (summary ? `${summary}\n\n` : '')
    + '她：NATIVE-OPENING-QUESTION\n\nA：NATIVE-OPENING-ANSWER');
  assert.equal(h.prompts.filter(row => row.text === 'current opening tools').length, 1);
});

function pauseSource(t, h, source) {
  const read = fs.createReadStream;
  let stream, released = false;
  const gate = {
    get started() { return !!stream; },
    release() {
      if (released) return;
      released = true;
      stream?.end(fs.readFileSync(source.path));
    },
  };
  t.mock.method(fs, 'createReadStream', function (file, options) {
    if (file !== source.path || released || stream) return read.call(this, file, options);
    stream = new PassThrough();
    return stream;
  });
  h.manager.once('manager:destroy', () => gate.release());
  return gate;
}

test('while native reading yields, group, heartbeat and following speech queue for X without starting its old session', async t => {
  const h = await toolsRig(t), old = seedTarget(h, 'b', 'OLD-QUEUED-TARGET');
  const source = seedTarget(h, 'a', [plainMessage('user', 'NEW-QUEUED-CONTENT')]);
  const gate = pauseSource(t, h, source), current = h.chat('b', 'FIRST-WHILE-READING');
  await until(() => gate.started, 'the real conversation reader is paused');
  const rt = h.manager.runtime('b');
  assert.equal((await h.call('POST', '/api/group/chat', { message: '@Companion GROUP-WHILE-READING' })).status, 200);
  const heartbeat = h.manager.sendBackgroundMessage('b', 'HEARTBEAT-WHILE-READING',
    { showReply: true, delivery: 'lifetick', caller: 'heartbeat' });
  heartbeat.catch(() => {});
  const following = h.chat('b', 'SECOND-WHILE-READING');
  await until(() => [rt.currentJob, ...rt.queue].some(job => job?.message.includes('GROUP-WHILE-READING'))
    && [rt.currentJob, ...rt.queue].some(job => job?.message.includes('HEARTBEAT-WHILE-READING')), 'both machine calls reached the runtime');
  assert.equal(h.processes.has('b'), false, 'zero target processes before native reading and switching finish');
  assert.equal(rt.sessionChangeActive, true);
  assert.ok(rt.queue.some(job => job.message.includes('GROUP-WHILE-READING')));
  assert.ok(rt.queue.some(job => job.message.includes('HEARTBEAT-WHILE-READING')));
  assert.equal(rt.sessionId, old.sessionId);
  gate.release();
  for (let count = 1; count <= 4; count++) {
    await until(() => h.prompts.length >= count, `queued prompt ${count} arrived`);
    assert.notEqual(rt.sessionId, old.sessionId);
    assert.equal(h.prompts[count - 1].sessionId, rt.sessionId, 'every queued prompt uses the new session');
    await h.reply('b');
  }
  assert.equal((await current).status, 200);
  assert.equal((await following).status, 200);
  await heartbeat;
  assert.deepEqual(await carried(h), ['NEW-QUEUED-CONTENT']);
  for (const text of ['FIRST-WHILE-READING', 'SECOND-WHILE-READING', 'GROUP-WHILE-READING', 'HEARTBEAT-WHILE-READING']) {
    assert.equal(h.prompts.filter(row => row.text.includes(text)).length, 1);
  }
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
});

test('a switch to C waits for the ongoing native relay and reads the new B session rather than its old one', async t => {
  const h = await toolsRig(t), old = seedTarget(h, 'b', 'OLD-B-MUST-NOT-RETURN');
  const source = seedTarget(h, 'a', [plainMessage('user', 'NEW-B-MUST-RETURN')]);
  const active = h.manager.companionActive(), activate = active.activate.bind(active);
  let finished = false;
  t.mock.method(active, 'activate', async (...args) => {
    const result = await activate(...args);
    finished = true;
    return result;
  });
  const gate = pauseSource(t, h, source), first = h.chat('b', 'FIRST-B');
  await until(() => gate.started, 'B relay entered the reader');
  const back = h.chat('c', 'TO-C');
  await until(() => h.ctx.store.msg.all.all('dm-c').some(row => row.content === 'TO-C'), 'the next switch is stored');
  assert.equal(finished, false, 'activate must not return before native relay finishes');
  assert.equal(h.manager.companionActive().current('companion').id, 'b', 'the following switch stays behind the ongoing relay');
  assert.equal(h.prompts.length, 0);
  gate.release();
  assert.equal((await first).status, 200);
  await until(() => h.prompts.some(row => row.text === 'FIRST-B'), 'B receives the first line');
  assert.notEqual(h.manager.runtime('b').sessionId, old.sessionId);
  assert.equal(h.prompts.some(row => row.text === 'TO-C'), false);
  await h.reply('b');
  assert.equal((await back).status, 200);
  await until(() => h.prompts.some(row => row.text === 'TO-C'), 'the second switch finally receives its line');
  assert.deepEqual(await carried(h, 'c'), ['NEW-B-MUST-RETURN']);
  await h.reply('c');
});

test('speaking in A while A relays to B lands on B and switches only once', async t => {
  const h = await toolsRig(t);
  seedTarget(h, 'b', 'OLD-B');
  const source = seedTarget(h, 'a', [plainMessage('user', 'RELAYED-TO-B')]);
  const gate = pauseSource(t, h, source), first = h.chat('b', 'FIRST-B');
  await until(() => gate.started, 'A to B relay entered the reader');
  const during = h.chat('a', 'DURING-RELAY-IN-A');
  await until(() => ['dm-a', 'dm-b'].some(dm => h.ctx.store.msg.all.all(dm).some(row => row.content === 'DURING-RELAY-IN-A')),
    'the line said in A is stored');
  gate.release();
  assert.equal((await first).status, 200);
  await until(() => h.prompts.some(row => row.text === 'FIRST-B'), 'B receives the first line');
  await h.reply('b');
  const response = await during;
  assert.equal(response.status, 200);
  await until(() => h.prompts.some(row => row.text === 'DURING-RELAY-IN-A'), 'the line said in A is delivered');
  assert.deepEqual(h.prompts.map(row => [row.id, row.text]), [['b', 'FIRST-B'], ['b', 'DURING-RELAY-IN-A']]);
  assert.equal(h.manager.companionActive().current('companion').id, 'b', 'only one switch');
  assert.equal(h.processes.has('a'), false, 'A started no new turn');
  assert.equal(response.body.inbox, 'b');
  await h.reply('b');
});

for (const failure of ['busy', 'write', 'adopt', 'switch-throw', 'switch-refused']) {
  test(`native relay ${failure} failure warns, releases its lock and delivers her line to the old session`, async t => {
    const h = await toolsRig(t), old = seedTarget(h, 'b', 'UNCHANGED-NATIVE-FAILURE');
    seedTarget(h, 'a', [plainMessage('user', 'NATIVE-FAILURE-SOURCE')]);
    const rt = h.manager.runtime('b');
    let occupied;
    if (failure === 'busy') {
      occupied = rt.beginSessionChange();
      assert.ok(occupied);
      t.after(() => rt.endSessionChange(occupied));
    } else if (failure === 'write') {
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (file, ...args) => {
        if (typeof file === 'string' && path.dirname(file) === rt.cfg.pi.sessionDir && file !== old.path) {
          throw Object.assign(new Error('private source text'), { code: 'EACCES' });
        }
        return write(file, ...args);
      });
    } else if (failure === 'adopt') t.mock.method(rt, 'adoptSession', () => false);
    else t.mock.method(rt, 'switchSession', () => {
      if (failure === 'switch-throw') throw new Error('private source text');
      return { ok: false, reason: 'busy' };
    });
    assert.equal((await h.chat('b', `native fail ${failure}`)).status, 200);
    await until(() => h.flows.some(event => event.text.startsWith('没能把聊天带过来：')), 'the native relay failure is shown');
    if (occupied) assert.equal(rt.endSessionChange(occupied), true);
    assert.equal(rt.sessionChangeActive, false, 'failed native relay always releases the session-change lock');
    assert.equal(rt.sessionId, old.sessionId);
    await until(() => h.prompts.some(row => row.text === `native fail ${failure}`), 'her words still reach the old session');
    await h.reply('b');
    assert.equal(h.prompts.find(row => row.text === `native fail ${failure}`).sessionId, old.sessionId);
    assert.equal(h.prompts.filter(row => row.text === `native fail ${failure}`).length, 1);
    assert.deepEqual(fs.readFileSync(old.path), old.bytes);
    assert.ok(h.ctx.logbook.query({}).entries.some(row => row.level === 'warn' && row.text.includes('对话接力失败')));
  });
}

test('backend shutdown during native reading releases the target lock and never adopts a partial session', async t => {
  const h = await toolsRig(t), old = seedTarget(h, 'b', 'SHUTDOWN-OLD-TARGET');
  const source = seedTarget(h, 'a', [plainMessage('user', 'SHUTDOWN-NEW-CONTENT')]);
  const gate = pauseSource(t, h, source), sending = h.chat('b', 'shutdown while reading');
  await until(() => gate.started, 'shutdown catches an actual asynchronous native read');
  const rt = h.manager.runtime('b'), sessions = rt.listSessions();
  assert.equal(rt.sessionChangeActive, true);
  h.manager.destroyAll();
  assert.equal(rt.sessionChangeActive, false, 'shutdown releases the lock without waiting for the reader');
  gate.release();
  await sending;
  assert.deepEqual(rt.listSessions(), sessions);
  assert.equal(rt.sessionId, old.sessionId);
  assert.deepEqual(fs.readFileSync(old.path), old.bytes);
});

for (const enabled of [true, false]) test(`a bad relay content value keeps the original messages behavior with enabled=${enabled}`, async t => {
  const h = await rig(t, { relay: { enabled, content: 'not-a-supported-mode' } });
  const source = seedTarget(h, 'a', 'NATIVE-MUST-NOT-REPLACE-ORIGINALS'), old = seedTarget(h, 'b', 'OLD-DISABLED-TARGET');
  let reads = 0;
  const read = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', function (file, options) {
    if (file === source.path) reads++;
    return read.call(this, file, options);
  });
  assert.equal((await readPiConversation(source.path)).messages[0].text, 'NATIVE-MUST-NOT-REPLACE-ORIGINALS');
  assert.ok(reads > 0, 'positive control: this reader probe observes a native read');
  reads = 0;
  h.record('a', 'user', 'ONLY-THE-ARCHIVE-QUESTION');
  h.record('a', 'assistant', 'ONLY-THE-ARCHIVE-ANSWER');
  await h.complete('b', 'unchanged content mode');
  assert.equal(reads, 0, 'the messages path never reads the native source');
  if (enabled) assert.deepEqual(await carried(h), ['ONLY-THE-ARCHIVE-QUESTION', 'ONLY-THE-ARCHIVE-ANSWER']);
  else {
    assert.equal(h.manager.runtime('b').sessionId, old.sessionId);
    assert.deepEqual(fs.readFileSync(old.path), old.bytes);
  }
  assert.equal(h.prompts.filter(row => row.text === 'unchanged content mode').length, 1);
});

test('tools mode does not relay again when she speaks to the already active window', async t => {
  const h = await toolsRig(t), source = seedTarget(h, 'a', 'ALREADY-ACTIVE-NATIVE');
  await h.complete('a', 'stay with A');
  assert.equal(h.manager.runtime('a').sessionId, source.sessionId);
  assert.deepEqual(fs.readFileSync(source.path), source.bytes);
  assert.equal(h.prompts.filter(row => row.text === 'stay with A').length, 1);
  assert.equal(toolsNotice(h), undefined);
});

for (const content of ['messages', 'messages_and_tools']) test(`changing the model of a relaying companion window carries by its relay content without a model-written handoff: ${content}`, async t => {
  const h = await rig(t, { runner: 'claude', relay: { enabled: true, content } });
  h.handoff('a', 'handoff.md', 'MODEL-SWITCH-HANDOFF', '2026-01-02T00:00:00Z');
  h.record('a', 'user', 'AFTER-HANDOFF-QUESTION', '2026-01-03T00:00:00Z');
  h.record('a', 'assistant', 'AFTER-HANDOFF-ANSWER', '2026-01-03T00:00:01Z');
  await h.complete('b', 'B-BECOMES-CURRENT');
  const before = h.prompts.length;
  const switched = await h.call('PUT', '/api/agents/b/mouse', { runner: 'pi', pi: { provider: 'fixture', model: 'fixture-next' } });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(h.prompts.length, before, 'the old model is not asked to write a handoff');
  await h.complete('b', 'FIRST-ON-NEXT-MODEL');
  const first = h.prompts.find(row => row.text === 'FIRST-ON-NEXT-MODEL');
  assert.equal(first.sessionId, h.manager.runtime('b').sessionId);
  const context = texts(h.context('b'));
  if (content === 'messages') assert.deepEqual(context, ['MODEL-SWITCH-HANDOFF', 'AFTER-HANDOFF-QUESTION', 'AFTER-HANDOFF-ANSWER', 'B-BECOMES-CURRENT', 'b-answer']);
  else assert.deepEqual(context.slice(0, 3), ['MODEL-SWITCH-HANDOFF', 'AFTER-HANDOFF-QUESTION', 'AFTER-HANDOFF-ANSWER']);
  const line = h.flows.filter(event => event.text?.startsWith('已切换至')).at(-1);
  assert.equal(line.text, `已切换至fixture-next，已携带此前的${content === 'messages' ? '对话消息' : '对话消息和工具记录'}。`);
  assert.equal(line.settingsSection, 'conversation-relay');
});

test('changing the model of a relaying window with nothing to carry says so', async t => {
  const h = await rig(t, { runner: 'claude', relay: { enabled: true, content: 'messages_and_tools' } });
  const switched = await h.call('PUT', '/api/agents/b/mouse', { runner: 'pi', pi: { provider: 'fixture', model: 'fixture-next' } });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(h.manager.get('b').pi.model, 'fixture-next');
  assert.deepEqual(h.flows.filter(event => /^(已切换至|没能把聊天带过来)/.test(event.text || '')).map(event => event.text),
    ['没能把聊天带过来：没有找到可带的聊天记录']);
});

test('a model change on either window of an ongoing A to B relay is refused as busy, so the relay carries once', async t => {
  let paused = false, release;
  const gate = new Promise(resolve => { release = () => resolve(40000); });
  t.after(() => release());
  const h = await rig(t, { size: () => paused ? gate : 40000, relay: { enabled: true, content: 'messages' } });
  h.handoff('a', 'old.md', 'SAVED-BEFORE-THE-RACE', '2026-01-02T00:00:00Z');
  await h.complete('a', 'A-OLD-TURN');
  const brain = { runner: 'claude', provider: 'claude', model: 'sonnet' };
  assert.equal((await h.call('POST', '/api/brain-favorites', { brain })).status, 200);
  paused = true;
  const first = h.chat('b', 'WAKE-B-WHILE-A-CHANGES');
  await until(() => h.relays.some(event => event.phase === 'start' && event.from === 'a' && event.to === 'b'), 'A to B relay is open');
  for (const id of ['a', 'b']) {
    const during = await h.call('POST', `/api/agents/${id}/brain-favorites/switch`, { brain });
    assert.deepEqual([during.status, during.body.code], [409, 'agent_busy'], id);
    assert.equal(h.manager.get(id).runner, 'pi', id);
  }
  release();
  assert.equal((await first).status, 200);
  await until(() => h.prompts.some(row => row.text === 'WAKE-B-WHILE-A-CHANGES'), 'B receives the wake message');
  await h.reply('b');
  assert.equal(h.manager.companionActive().current('companion').id, 'b');
  assert.deepEqual(h.relays.filter(event => event.phase === 'end').map(({ from, to, ok }) => [from, to, ok]), [['a', 'b', true]]);
  assert.equal(h.flows.some(event => event.text?.startsWith('已切换至')), false);
  assert.deepEqual(h.prompts.filter(row => row.text === 'WAKE-B-WHILE-A-CHANGES').map(row => row.id), ['b']);
  const after = await h.call('POST', '/api/agents/a/brain-favorites/switch', { brain });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(h.manager.get('a').runner, 'claude');
});

test('a chat to B while A is still changing its model relays to B only after the model change has finished and carried', async t => {
  let armed = false, held = false, release;
  const gate = new Promise(resolve => { release = () => resolve(40000); });
  t.after(() => release());
  const h = await rig(t, { sourceRunner: 'claude', size: () => {
    if (!armed || held) return 40000;
    held = true;
    return gate;
  }, relay: { enabled: true, content: 'messages' } });
  h.handoff('a', 'saved.md', 'SAVED-BEFORE-BOTH', '2026-01-02T00:00:00Z');
  await h.complete('a', 'A-OLD-TURN');
  const order = [];
  h.manager.on('flow', event => {
    if (event.agent === 'a' && event.text?.startsWith('已切换至fixture-next，已携带')) order.push('a-carried');
    if (event.agent === 'b' && event.text?.startsWith('已携带此前的')) order.push('b-carried');
  });
  h.manager.on('wash', event => {
    if (event.type !== 'companion-relay') return;
    order.push(`relay-${event.phase}`);
    if (event.phase === 'end') order.push(`a-${h.manager.instances.get('a')?.state ?? 'gone'}`);
  });
  armed = true;
  const model = h.call('PUT', '/api/agents/a/mouse', { runner: 'pi', pi: { provider: 'fixture', model: 'fixture-next' } });
  await until(() => held, 'A reads the new model capacity');
  const wake = h.chat('b', 'WAKE-B-DURING-A-MODEL-CHANGE');
  await until(() => order.includes('relay-start'), 'B announces its relay while it waits for A');
  release();
  const [changed, incoming] = await Promise.all([model, wake]);
  assert.deepEqual([changed.status, incoming.status], [200, 200]);
  assert.equal(h.manager.get('a').runner, 'pi');
  await until(() => h.prompts.some(row => row.text === 'WAKE-B-DURING-A-MODEL-CHANGE'), 'B receives the wake message');
  await h.reply('b');
  assert.deepEqual(order, ['relay-start', 'a-carried', 'b-carried', 'relay-end', 'a-stopped']);
  assert.deepEqual(h.prompts.filter(row => row.text === 'WAKE-B-DURING-A-MODEL-CHANGE').map(row => row.id), ['b']);
  assert.deepEqual(h.relays.filter(event => event.phase === 'end').map(({ from, to, ok, count }) => [from, to, ok, count > 0]),
    [['a', 'b', true, true]]);
});
