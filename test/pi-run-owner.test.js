const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PiRunner = require('../src/lib/runners/pi');

// Each row: when a settle arrives, whose turn does it end? The events follow pi
// 1.4's own order — a prompt's response ('started' / 'queued') comes out before
// the run it starts or joins; agent_start and agent_settled name no prompt.

function harness(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-run-owner-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const runner = new PiRunner({
    id: 'owner-test', runner: 'pi', permissions: 'never', compactKind: 'work', workDir,
    localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(workDir, 'sessions'),
      extensions: [], args: [], command: ['pi'] },
  });
  const written = [];
  const proc = { stdin: { writable: true, write(line) { written.push(JSON.parse(line)); } } };
  const say = event => runner.translate(event);
  const send = text => { runner.write(proc, text); return written.at(-1).id; };
  const interject = text => { runner.interject(proc, text); return written.at(-1).id; };
  const answer = (id, disposition) => say({ type: 'response', command: 'prompt', id, success: true, data: { disposition } });
  const user = text => say({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
  const reply = text => say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text }], usage: {} } });
  const start = () => say({ type: 'agent_start' });
  const end = () => say({ type: 'agent_end', messages: [] });
  const settle = (aborted = false) => say({ type: 'agent_settled', aborted });
  return { runner, proc, say, send, interject, answer, user, reply, start, end, settle };
}

const ends = signals => signals.filter(signal => signal.type === 'done' || signal.type === 'failure');
const words = signals => signals.filter(signal => ['delta', 'text:end'].includes(signal.type));

test('a run the send started ends the send with its own words', t => {
  const h = harness(t);
  const id = h.send('B');
  h.answer(id, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  const done = ends(h.settle());
  assert.deepEqual(done.map(signal => [signal.type, signal.text]), [['done', 'b-reply']]);
});

test('another prompt\'s run settling while the send is unanswered ends nothing and lends no words', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  assert.deepEqual(h.start().map(signal => signal.type), ['agent:start']);
  h.user('X');
  assert.deepEqual(words(h.reply('x-reply')), []);
  const settled = h.settle();
  assert.deepEqual(ends(settled), []);
  assert.equal(settled.filter(signal => signal.type === 'log').length, 1);

  h.answer(id, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a send queued into another prompt\'s run owns the run from its own message on', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  h.start();
  h.user('X');
  assert.deepEqual(words(h.reply('x-reply')), []);
  h.answer(id, 'queued');
  assert.deepEqual(h.user('B'), []);
  assert.deepEqual(words(h.reply('b-reply')).map(signal => signal.content), ['b-reply']);
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a send queued into another prompt\'s run whose message never shows is not ended by that run', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  h.start();
  h.answer(id, 'queued');
  h.user('X');
  h.reply('x-reply');
  assert.deepEqual(ends(h.settle()), []);
});

test('with no send waiting, another prompt\'s run passes through for the backend to place', t => {
  const h = harness(t);
  const id = h.send('A');
  h.answer(id, 'started');
  h.start();
  h.user('A');
  const late = h.interject('X');
  h.reply('a-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['a-reply']);
  h.answer(late, 'started');
  h.start();
  assert.deepEqual(h.user('X').map(signal => signal.type), ['interjection:delivered']);
  h.reply('x-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x-reply']);
});

test('after the send\'s own run settled, the next run is nobody\'s send', t => {
  const h = harness(t);
  const id = h.send('B');
  h.answer(id, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  h.settle();
  const late = h.interject('X');
  h.answer(late, 'started');
  h.start();
  h.user('X');
  h.reply('x-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x-reply']);
});

test('a run that starts before pi answers the send is the send\'s only once the send\'s own message shows', t => {
  const h = harness(t);
  h.send('B');
  h.start();
  h.user('B');
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a run pi starts on its own while the send is unanswered ends nothing, lends no words, and everything else it reports is outside any turn', t => {
  const h = harness(t);
  const id = h.send('B');
  h.start();
  h.user('a background task finished');
  const woke = h.reply('wake-reply');
  assert.deepEqual(words(woke), []);
  assert.equal(woke.some(signal => signal.type === 'usage'), true);
  assert.deepEqual(woke.filter(signal => signal.outsideTurn !== true), []);
  const settled = h.settle();
  assert.deepEqual(ends(settled), []);
  assert.equal(settled.filter(signal => signal.type === 'log').length, 1);

  h.answer(id, 'started');
  h.start();
  h.user('B');
  const own = h.reply('b-reply');
  assert.deepEqual(own.filter(signal => signal.type === 'usage').map(signal => signal.outsideTurn), [undefined]);
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a send pi queued before another prompt\'s run began still owns that run only from its own message on', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  h.answer(id, 'queued');
  h.start();
  h.user('X');
  assert.deepEqual(words(h.reply('x-reply')), []);
  assert.deepEqual(h.user('B'), []);
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('the wait for an interjection\'s own run has no clock until pi answers it, then counts from the answer', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = harness(t);
  const late = h.interject('X');
  assert.equal(h.runner.interjectionWaitLeft(5_000, 30_000), 30_000);
  const answeredAt = 1000;
  h.answer(late, 'started');
  assert.equal(h.runner.interjectionWaitLeft(answeredAt + 20_000, 30_000), 10_000);
  assert.equal(h.runner.interjectionWaitLeft(answeredAt + 30_000, 30_000), 0);
  const blocked = h.interject('Y');
  h.answer(blocked, 'handled');
  assert.equal(h.runner.interjectionWaitLeft(answeredAt + 30_000, 30_000), 0, 'a blocked interjection is owed no run');
});

test('a run pi starts while the send\'s own run settles is held until that settle, which ends the send with its own words alone', t => {
  const h = harness(t);
  const a = h.send('A');
  h.answer(a, 'started');
  h.start();
  h.user('A');
  h.reply('a-reply');
  const late = h.interject('X');
  h.answer(late, 'started');
  assert.deepEqual([...h.start(), ...h.user('X'), ...h.reply('x-reply')], [],
    'nothing of the newer run comes out while the older one settles');
  const refused = h.interject('Y');
  assert.deepEqual(h.say({ type: 'response', command: 'prompt', id: refused, success: false, error: 'nope' })
    .map(signal => signal.type), ['interjection:undelivered'], 'a prompt\'s own answer is not held with the run');
  const settled = h.settle();
  const at = type => settled.findIndex(signal => signal.type === type);
  assert.deepEqual(ends(settled).map(signal => signal.text), ['a-reply']);
  assert.ok(at('done') < at('agent:start') && at('agent:start') < at('interjection:delivered'),
    'the newer run comes out after the send has ended, as a run starting then would');
  assert.deepEqual(words(settled).map(signal => signal.content), ['x-reply']);
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x-reply'], 'its own settle ends it with its own words');

  const b = h.send('B');
  h.answer(b, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('with no send waiting, a run pi starts while the last one settles comes out after that settle', t => {
  const h = harness(t);
  const first = h.interject('X1');
  h.answer(first, 'started');
  h.start();
  h.user('X1');
  h.reply('x1-reply');
  const second = h.interject('X2');
  h.answer(second, 'started');
  assert.deepEqual([...h.start(), ...h.user('X2'), ...h.reply('x2-reply')], []);
  const settled = h.settle();
  assert.deepEqual(ends(settled).map(signal => signal.text), ['x1-reply']);
  assert.deepEqual(settled.filter(signal => signal.type === 'interjection:delivered').map(signal => signal.text), ['X2']);
  assert.deepEqual(words(settled).map(signal => signal.content), ['x2-reply']);
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x2-reply']);
});

function sendSettlingWithInterjectionDone(h) {
  const a = h.send('A');
  h.answer(a, 'started');
  h.start();
  h.user('A');
  h.reply('a-reply');
  h.end();
  const late = h.interject('X');
  h.answer(late, 'started');
  assert.deepEqual([...h.start(), ...h.user('X'), ...h.reply('x-reply'), ...h.end()], []);
}

test('a settle that comes after the newer run\'s agent_end may be either run\'s, so it ends nothing; the next settle ends both, each with its own words', t => {
  const h = harness(t);
  sendSettlingWithInterjectionDone(h);
  assert.deepEqual(h.settle(), [], 'the first settle may be the newer run\'s: nothing ends, nothing comes out');
  const settled = h.settle();
  const at = type => settled.findIndex(signal => signal.type === type);
  assert.deepEqual(ends(settled).map(signal => signal.text), ['a-reply', 'x-reply']);
  assert.ok(at('done') < at('interjection:delivered'), 'the send ends before the newer run comes out');
  assert.deepEqual(words(settled).map(signal => signal.content), ['x-reply']);

  const b = h.send('B');
  h.answer(b, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a settle that waited ends the older run once the newer run goes on, which shows it was not settling', t => {
  const h = harness(t);
  sendSettlingWithInterjectionDone(h);
  assert.deepEqual(h.settle(), []);
  const goesOn = h.start();
  const at = type => goesOn.findIndex(signal => signal.type === type);
  assert.deepEqual(ends(goesOn).map(signal => signal.text), ['a-reply']);
  assert.ok(at('done') < at('interjection:delivered'));
  assert.deepEqual(words(goesOn).map(signal => signal.content), ['x-reply']);
  h.reply('x-more');
  h.end();
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x-replyx-more']);
});

test('with three runs open, settles close runs only as far as their count rules out the newer ones', t => {
  const h = harness(t);
  const first = h.interject('X1');
  h.answer(first, 'started');
  h.start();
  h.user('X1');
  h.reply('x1-reply');
  h.end();
  const second = h.interject('X2');
  h.answer(second, 'started');
  assert.deepEqual([...h.start(), ...h.user('X2'), ...h.reply('x2-reply'), ...h.end()], []);
  const third = h.interject('X3');
  h.answer(third, 'started');
  assert.deepEqual([...h.start(), ...h.user('X3'), ...h.reply('x3-reply')], []);
  assert.deepEqual(h.settle(), [], 'X1 or X2 settled; X3 is still going');
  const settled = h.settle();
  assert.deepEqual(ends(settled).map(signal => signal.text), ['x1-reply', 'x2-reply']);
  assert.deepEqual(words(settled).map(signal => signal.content), ['x2-reply', 'x3-reply']);
  h.end();
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x3-reply']);
});

test('with three runs open and all past their end, only the third settle tells whose they were', t => {
  const h = harness(t);
  for (const name of ['X1', 'X2', 'X3']) {
    const id = h.interject(name);
    h.answer(id, 'started');
    h.start();
    h.user(name);
    h.reply(`${name.toLowerCase()}-reply`);
    h.end();
  }
  assert.deepEqual(h.settle(), []);
  assert.deepEqual(h.settle(), [], 'two settles out of three runs could be any two of them');
  const settled = h.settle();
  assert.deepEqual(ends(settled).map(signal => signal.text), ['x1-reply', 'x2-reply', 'x3-reply']);
});

test('a run already going when the send is written never ends it, even one pi started on its own', t => {
  const h = harness(t);
  const a = h.send('A');
  h.answer(a, 'started');
  h.start();
  h.reply('a-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['a-reply']);
  h.start();
  h.reply('woke');

  const b = h.send('B');
  assert.deepEqual(ends(h.settle()), []);
  h.answer(b, 'started');
  h.start();
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('a run pi goes on with (a Stop hook that blocks, a retry) starts again without an answer and settles once, all of it the send\'s', t => {
  const h = harness(t);
  const a = h.send('A');
  h.answer(a, 'started');
  h.start();
  h.reply('one-');
  h.start();
  h.reply('two');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['one-two']);

  const c = h.send('C');
  h.answer(c, 'started');
  h.start();
  h.reply('c-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['c-reply']);
});

test('an older run settling after the send\'s own run started does not end the send', t => {
  const h = harness(t);
  h.start();
  h.reply('woke');
  const b = h.send('B');
  h.answer(b, 'started');
  h.start();
  h.user('B');
  assert.deepEqual(words(h.reply('b-reply')).map(signal => signal.content), ['b-reply'],
    'the send\'s own run is not held behind a run that is not its');
  assert.deepEqual(ends(h.settle()), [], 'the older run settles first and is not the send\'s');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});

test('this window\'s abort of another prompt\'s run still ends the waiting send, with none of that run\'s words', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  h.start();
  h.user('X');
  h.answer(id, 'queued');
  h.reply('x-reply');
  h.runner.abort(h.proc);
  assert.deepEqual(ends(h.settle(true)).map(signal => [signal.type, signal.text]), [['done', '']]);
});

test('a send the hook blocks while another prompt\'s run is going fails alone; that run then passes through', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.answer(late, 'started');
  h.start();
  h.user('X');
  const blocked = h.answer(id, 'handled');
  assert.deepEqual(ends(blocked).map(signal => signal.type), ['failure']);
  h.reply('x-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['x-reply']);
});

test('an interjection pi rejects outright names no run', t => {
  const h = harness(t);
  const late = h.interject('X');
  const id = h.send('B');
  h.say({ type: 'response', command: 'prompt', id: late, success: false, error: 'nope' });
  h.answer(id, 'started');
  h.start();
  h.user('B');
  h.reply('b-reply');
  assert.deepEqual(ends(h.settle()).map(signal => signal.text), ['b-reply']);
});
