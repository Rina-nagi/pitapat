const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { AgentManager } = require('../src/lib/agent-manager');
const { LogBook } = require('../src/lib/logbook');
const { normalizeAgent } = require('../src/config');
const { temporaryRoot, cleanEnv } = require('./server-cli-fixture.cjs');

// Real pi against a local fake model. An interjection that reaches pi as its turn
// ends is held past the settle and run on its own afterwards: its answer must be a
// turn of its own, and the next message must get only its own answer.

const PI_CLI = path.resolve(__dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const ROUNDS = 3;
const SETTLE_DELAY_MS = 1500;

function text(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function respond(res, id, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk',
    model: 'late-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  emit({ role: 'assistant', content }, null);
  emit({}, 'stop');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'late-model', choices: [],
    usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function waitFor(read, label, milliseconds = 15000, seen = () => '') {
  const deadline = Date.now() + milliseconds;
  let last;
  for (;;) {
    if (Date.now() >= deadline) {
      assert.fail(`timed out after ${milliseconds}ms waiting for ${label}; last read ${JSON.stringify(last)} ${seen()}`);
    }
    last = await read();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function within(promise, label, f, milliseconds = 15000) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no ${label} within ${milliseconds}ms ${f.seen()}`)), milliseconds);
  });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

async function fixture(t, { settleDelayMs = 0, gated = false } = {}) {
  const { root, home } = temporaryRoot(t);
  const agentDir = path.join(root, 'agent');
  const workDir = path.join(root, 'work');
  for (const directory of [agentDir, workDir]) fs.mkdirSync(directory);
  const settling = path.join(workDir, 'settling');
  const extension = path.join(workDir, 'late-settle.cjs');
  const mark = name => path.join(workDir, `gate-${name}`);
  fs.writeFileSync(extension, `const fs = require('node:fs');
const path = require('node:path');
const mark = name => path.join(${JSON.stringify(workDir)}, 'gate-' + name);
const gate = async name => { while (!fs.existsSync(mark(name))) await new Promise(resolve => setTimeout(resolve, 10)); };
let settles = 0;
module.exports = pi => {
  pi.on('agent_settled', async () => {
    const settle = ++settles;
    if (${gated} && settle > 1) {
      fs.writeFileSync(mark('settling-' + settle), 'yes');
      await gate('settle-go-' + settle);
      fs.writeFileSync(mark('settled-' + settle), 'yes');
    }
    if (!${settleDelayMs}) return;
    fs.writeFileSync(${JSON.stringify(settling)}, 'yes');
    await new Promise(resolve => setTimeout(resolve, ${settleDelayMs}));
    fs.rmSync(${JSON.stringify(settling)}, { force: true });
  });
  pi.on('input', ${gated ? 'async ' : ''}event => {
    const text = String(event.text || '');
    if (text.includes('CASE-BLOCK')) return { action: 'handled' };
    const round = ${gated} && text.match(/CASE-INTERJECT-CROSS-(\\d+)/)?.[1];
    if (round) { fs.writeFileSync(mark('input-held-' + round), 'yes'); return gate('input-go-' + round).then(() => undefined); }
    return undefined;
  });
};
`);
  const requests = [];
  const held = new Map();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => raw += chunk);
    req.on('end', () => {
      const last = JSON.parse(raw).messages.filter(message => message.role === 'user').map(text).at(-1) || '';
      requests.push(last);
      const id = `late-${requests.length}`;
      const key = ['HOLD', 'NEXT'].find(name => last.includes(`CASE-${name}`));
      if (key && held.has(key)) { held.get(key).push(() => respond(res, id, `${key.toLowerCase()}-done`)); return; }
      respond(res, id, last.includes('CASE-INTERJECT') ? 'interject-done' : 'model-done');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: {
    fixture: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions',
      apiKey: 'fake-key', models: [{ id: 'late-model', contextWindow: 200000, maxTokens: 20000 }] },
  } }));
  const env = cleanEnv(home, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1' });
  const config = normalizeAgent({
    id: 'main', runner: 'pi', transport: 'local', workDir, permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: false }, turnHardMs: 60000,
    pi: { provider: 'fixture', model: 'late-model', sessionDir: path.join(root, 'main-sessions'),
      command: [process.execPath, PI_CLI], extensions: [extension], args: ['--no-skills'], env },
  });
  const spawned = [];
  const logbook = new LogBook(path.join(root, 'logs'));
  const manager = new AgentManager([config], { dataDir: path.join(root, 'data'), logbook, spawn(command, args, options) {
    const child = spawn(command, args, options);
    spawned.push({ child, closed: new Promise(resolve => child.once('close', resolve)) });
    return child;
  } });
  const runtime = manager.runtime('main');
  const dones = [];
  runtime.on('done', event => dones.push(event.text));
  t.after(async () => {
    try {
      for (const list of held.values()) for (const release of list.splice(0)) release();
      await manager.destroyAll();
      for (const { child, closed } of spawned) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'pi exit', 10000);
        await closed;
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      logbook.close();
    }
  });
  assert.equal((await runtime.send('CASE-WARM', { source: 'dm', caller: 'dm' })).text, 'model-done');
  return {
    runtime, requests, dones,
    settling: () => fs.existsSync(settling),
    marked: name => fs.existsSync(mark(name)),
    open: name => fs.writeFileSync(mark(name), 'yes'),
    unsolicited: () => logbook.query({ agent: 'main', q: 'unsolicited' }).entries.length,
    hold(key) { held.set(key, []); },
    release(key) { const list = held.get(key) || []; held.delete(key); for (const release of list.splice(0)) release(); },
    heldCount(key) { return (held.get(key) || []).length; },
    seen: () => `(state ${runtime.state}, dones ${JSON.stringify(dones)}, last requests ${JSON.stringify(requests.slice(-3))})`,
  };
}

const DM = { source: 'dm', caller: 'dm' };

// Returns once the interjection is in, with the turn it was sent into still open.
async function turnWithInterjection(f, n, when) {
  f.hold('HOLD');
  const turn = f.runtime.send(`CASE-HOLD-${n}`, DM);
  await waitFor(() => f.heldCount('HOLD') > 0, 'held model request', 15000, f.seen);
  let interjection;
  if (when === 'during') interjection = f.runtime.interject(`CASE-INTERJECT-${n}`, DM);
  f.release('HOLD');
  if (when === 'at-end') interjection = f.runtime.interject(`CASE-INTERJECT-${n}`, DM);
  if (when === 'while-settling') {
    await waitFor(() => f.settling(), 'pi inside its settle', 15000, f.seen);
    interjection = f.runtime.interject(`CASE-INTERJECT-${n}`, DM);
  }
  assert.ok(interjection, 'the interjection was accepted');
  return { turn, interjection };
}

async function nextOnlyGetsItsOwn(f, n, when) {
  const { turn, interjection } = await turnWithInterjection(f, n, when);
  await within(turn, `round ${n} first turn's end`, f);
  f.hold('NEXT');
  const next = f.runtime.send(`CASE-NEXT-${n}`, DM);
  let early = null;
  next.then(value => { early = early || value; }, error => { early = early || { error: error.message }; });
  await waitFor(() => f.heldCount('NEXT') > 0 || early, 'the next message reaching the model', 15000, f.seen);
  assert.equal(early, null, `round ${n}: the next message ended before its own model request: ${JSON.stringify(early)}`);
  f.release('NEXT');
  assert.equal((await within(next, `round ${n} next message's end`, f)).text, 'next-done', `round ${n}`);
  assert.equal((await within(interjection, `round ${n} interjection's settle`, f)).delivered, true, `round ${n}`);
}

test('an interjection that reaches pi mid-reply is answered inside that turn', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  for (let n = 1; n <= ROUNDS; n++) await nextOnlyGetsItsOwn(f, n, 'during');
  assert.equal(f.dones.filter(done => done === 'interject-done').length, 0);
  assert.equal(f.unsolicited(), 0);
});

// Whether pi still takes it inside the ending turn or runs it after the settle is
// pi's timing; either way its answer is in exactly one turn that is not the next one.
function answeredOnce(f) {
  const answers = f.dones.filter(done => done.includes('interject-done'));
  assert.equal(answers.length, ROUNDS, JSON.stringify(f.dones));
  assert.ok(answers.every(done => done === 'interject-done' || done === 'hold-doneinterject-done'), JSON.stringify(answers));
}

test('an interjection that reaches pi as its turn ends is answered once, and the next message gets only its own reply', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  for (let n = 1; n <= ROUNDS; n++) await nextOnlyGetsItsOwn(f, n, 'at-end');
  answeredOnce(f);
  assert.equal(f.unsolicited(), 0);
});

test('an interjection that reaches pi as its turn ends, with nothing sent after it, is answered and not discarded', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  for (let n = 1; n <= ROUNDS; n++) {
    const { turn, interjection } = await turnWithInterjection(f, n, 'at-end');
    await within(turn, `round ${n} turn's end`, f);
    assert.equal((await within(interjection, `round ${n} interjection's settle`, f)).delivered, true);
    await waitFor(() => f.dones.filter(done => done.includes('interject-done')).length === n, `round ${n} interjection answer`, 15000, f.seen);
  }
  answeredOnce(f);
  assert.equal(f.unsolicited(), 0);
  await waitFor(() => f.runtime.state === 'idle', 'the window idle again', 15000, f.seen);
});

test('a settle pi drags out (an extension in agent_settled) does not end the next message', { timeout: 120000 }, async t => {
  const f = await fixture(t, { settleDelayMs: SETTLE_DELAY_MS });
  for (let n = 1; n <= ROUNDS; n++) await nextOnlyGetsItsOwn(f, n, 'while-settling');
  assert.equal(f.dones.filter(done => done === 'interject-done').length, ROUNDS);
  assert.equal(f.unsolicited(), 0);
});

test('a dragged-out settle plus a next message the input hook blocks: the block fails alone, the late answer stays its own', { timeout: 120000 }, async t => {
  const f = await fixture(t, { settleDelayMs: SETTLE_DELAY_MS });
  const { turn, interjection } = await turnWithInterjection(f, 1, 'while-settling');
  await within(turn, "first turn's end", f);
  await assert.rejects(within(f.runtime.send('CASE-BLOCK-NEXT', DM), "blocked message's end", f), /工作区 Hook 拦下了这条消息/);
  assert.equal((await within(interjection, "interjection's settle", f)).delivered, true);
  await waitFor(() => f.dones.includes('interject-done'), 'the late answer', 15000, f.seen);
  assert.equal(f.requests.some(last => last.includes('CASE-BLOCK')), false);
  assert.equal(f.unsolicited(), 0);
});

// The interjection's input hook is still running when the turn ends; pi lets it
// out while the turn's settle is held, sees nothing running and starts its run
// then, so that run answers and is settling too before the turn's settle comes out.
// Both runs are past their end, so the first settle out could be either's: odd
// rounds let the turn's out first, even rounds the interjection's.
test('an interjection pi runs while its turn still settles is answered in a turn of its own, and the turn keeps its own words', { timeout: 120000 }, async t => {
  const f = await fixture(t, { gated: true });
  for (let n = 1; n <= ROUNDS; n++) {
    const turnSettle = 2 * n;
    const ownSettle = 2 * n + 1;
    f.hold('HOLD');
    const turn = f.runtime.send(`CASE-HOLD-${n}`, DM);
    await waitFor(() => f.heldCount('HOLD') > 0, `round ${n} held model request`, 15000, f.seen);
    const interjection = f.runtime.interject(`CASE-INTERJECT-CROSS-${n}`, DM);
    assert.ok(interjection, 'the interjection was accepted');
    await waitFor(() => f.marked(`input-held-${n}`), `round ${n} interjection inside its input hook`, 15000, f.seen);
    f.release('HOLD');
    await waitFor(() => f.marked(`settling-${turnSettle}`), `round ${n} turn inside its settle`, 15000, f.seen);
    f.open(`input-go-${n}`);
    await waitFor(() => f.marked(`settling-${ownSettle}`), `round ${n} interjection run settling before the turn's settle came out`, 15000, f.seen);
    let ended = false;
    turn.then(() => { ended = true; }, () => { ended = true; });
    const [first, second] = n % 2 ? [turnSettle, ownSettle] : [ownSettle, turnSettle];
    f.open(`settle-go-${first}`);
    await waitFor(() => f.marked(`settled-${first}`), `round ${n} first settle out`, 15000, f.seen);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(ended, false, `round ${n}: the first settle could be the interjection run's, so the turn does not end on it`);
    f.open(`settle-go-${second}`);
    assert.equal((await within(turn, `round ${n} turn's end`, f)).text, 'hold-done', `round ${n}: the turn keeps its own words alone`);
    const answered = await within(interjection, `round ${n} interjection's settle`, f);
    assert.equal(answered.delivered, true, `round ${n}`);
    assert.equal(answered.followup, true, `round ${n}: answered in a turn of its own`);
    await waitFor(() => f.dones.filter(done => done === 'interject-done').length === n, `round ${n} interjection answer`, 15000, f.seen);
  }
  assert.deepEqual(f.dones, ['model-done', ...Array.from({ length: ROUNDS }, () => ['hold-done', 'interject-done']).flat()]);
  assert.equal(f.unsolicited(), 0);
  await waitFor(() => f.runtime.state === 'idle', 'the window idle again', 15000, f.seen);
});
