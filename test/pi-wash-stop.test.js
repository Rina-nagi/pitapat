const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PiWashStop, PiWashStopReader, gateFile, lineFile, sessionChangeFile, readGate, readWashLine, signalFrom } = require('../src/lib/pi-wash-stop');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stop: new PiWashStop(root, 'pi-window') };
}

test('PiWashStop removes a gate left by a crashed backend when the window is rebuilt', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-stop-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = gateFile(root, 'pi-window');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"session":"old","mode":"step"}\n');

  const stop = new PiWashStop(root, 'pi-window');
  assert.equal(stop.file, file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(stop.pending(), false);
});

test('PiWashStop arms the wash line before the crossing and a line-only stop still releases the window', t => {
  const { root, stop } = fixture(t);
  assert.equal(stop.line, lineFile(root, 'pi-window'));
  assert.equal(stop.armLine('session-a', 185000), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stop.line, 'utf8')), { session: 'session-a', tokens: 185000 });
  assert.deepEqual(readWashLine(stop.file, 'session-a'), { session: 'session-a', tokens: 185000 });
  assert.equal(readWashLine(stop.file, 'session-b'), null);
  assert.equal(stop.armLine('session-a', 185000), true);
  assert.equal(fs.existsSync(stop.line), true);
  assert.equal(stop.receive('session-b'), false);
  assert.equal(fs.existsSync(stop.line), true);
  assert.equal(stop.receive('session-a'), true);
  assert.equal(fs.existsSync(stop.line), false);
  assert.equal(stop.pending(), true);
});

test('PiWashStop keeps the wash line across turn ends and drops it with the session', t => {
  const { stop } = fixture(t);
  stop.armLine('session-a', 100000);
  stop.arm('session-a', 'step');
  assert.equal(stop.finishTurn(), false);
  assert.equal(fs.existsSync(stop.file), false);
  assert.equal(fs.existsSync(stop.line), true);
  stop.armLine('session-b', 100000);
  assert.deepEqual(readWashLine(stop.file, 'session-b'), { session: 'session-b', tokens: 100000 });
  stop.release();
  assert.equal(fs.existsSync(stop.line), false);
  assert.equal(stop.armLine('', 100000), false);
  assert.equal(stop.armLine('session-a', 0), false);
});

test('the reader answers only for the session whose number it was last told', t => {
  const { root, stop } = fixture(t);
  const reader = new PiWashStopReader(root, 'pi-window');
  assert.equal(reader.gate, stop.file);
  assert.equal(reader.armed('session-a'), false);
  assert.equal(reader.crossed('session-a'), false);
  stop.armLine('session-a', 100000);
  stop.arm('session-a', 'step');
  assert.equal(reader.armed('session-a'), true);
  assert.equal(reader.crossed('session-a'), false);
  assert.equal(reader.remember({ tokens: 100000 }), 100000);
  assert.equal(reader.crossed('session-a'), true);
  assert.equal(reader.crossed('session-b'), false);
  assert.equal(reader.remember({ tokens: Infinity }), null);
  assert.equal(reader.crossed('session-a'), false);
});

test('PiWashStop owns one atomic per-window gate and clears it at either turn boundary', t => {
  const { root, stop } = fixture(t);
  assert.equal(stop.file, gateFile(root, 'pi-window'));
  assert.equal(stop.arm('session-a', 'step'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stop.file, 'utf8')), {
    session: 'session-a', mode: 'step',
  });
  assert.equal(fs.existsSync(`${stop.file}.tmp`), false);
  assert.deepEqual(readGate(stop.file, 'session-a'), { session: 'session-a', mode: 'step' });
  assert.equal(readGate(stop.file, 'session-b'), null);
  assert.equal(stop.receive('session-a'), true);
  assert.equal(fs.existsSync(stop.file), false);
  assert.equal(stop.pending(), true);
  stop.release();

  stop.arm('session-a', 'compaction');
  assert.equal(stop.finishTurn(), false);
  assert.equal(fs.existsSync(stop.file), false);
  assert.equal(stop.receive('session-a'), false);
});

test('PiWashStop takes a stop from the session whose request is the only record left', t => {
  const { stop } = fixture(t);
  fs.mkdirSync(path.dirname(stop.line), { recursive: true });
  fs.writeFileSync(stop.line, '{"session":"session-a","tokens":185000}\n');
  assert.equal(stop.receive('session-b'), false);
  assert.equal(stop.pending(), false);
  assert.equal(stop.receive('session-a'), true);
  assert.equal(fs.existsSync(stop.line), false);
  assert.equal(stop.pending(), true);
});

test('PiWashStop holds ordinary work through a switched session and inserts its opening first', t => {
  const { stop } = fixture(t);
  stop.arm('session-a', 'step');
  stop.receive('session-a');
  const queue = [];
  const ordinary = { message: 'queued', opts: { source: 'dm' } };
  stop.enqueue(queue, ordinary);
  assert.equal(stop.canArchive(queue.length), true);
  assert.equal(stop.holdingQueue(), true);
  const token = Symbol('wash');
  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(stop.endSessionChange(token, 'local-b', 'session-b', { opening: true }), true);
  const opening = { message: 'continue', opts: { source: 'background', caller: 'wash' } };
  stop.enqueue(queue, opening);
  assert.deepEqual(queue, [opening, ordinary]);
  assert.equal(stop.holdingQueue(), false);
});

test('PiWashStop releases queued work in a switched session when no opening is coming', t => {
  const { stop } = fixture(t);
  stop.arm('session-a', 'step');
  stop.receive('session-a');
  const token = Symbol('manual');
  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(stop.endSessionChange(token, 'local-b', 'session-b'), false);
  assert.equal(stop.holdingQueue(), false);
});

test('PiWashStop releases queued work immediately when the session did not switch', t => {
  const { stop } = fixture(t);
  stop.arm('session-a', 'step');
  stop.receive('session-a');
  const token = Symbol('wash');
  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(stop.endSessionChange(token, 'local-a', 'session-a'), false);
  assert.equal(stop.holdingQueue(), false);
});

test('the session-change marker lives exactly from begin to end and names the changing session', t => {
  const { root, stop } = fixture(t);
  const marker = sessionChangeFile(root, 'pi-window');
  const token = Symbol('wash');
  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(fs.existsSync(marker), true, 'begin writes the marker even when nothing was stopped');
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { session: 'session-a' });
  stop.endSessionChange(token, 'local-a', 'session-a');
  assert.equal(fs.existsSync(marker), false, 'end removes it');

  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(fs.existsSync(marker), true);
  stop.release();
  assert.equal(fs.existsSync(marker), true,
    'a release from the restarting subprocess keeps the marker: the same session still writes the handoff');
  stop.endSessionChange(token, 'local-a', 'session-a');
  assert.equal(fs.existsSync(marker), false, 'the end of that same session change still removes it');

  stop.beginSessionChange(token, 'local-a', 'session-a');
  assert.equal(fs.existsSync(marker), true);
  const rebuilt = new PiWashStop(root, 'pi-window');
  assert.equal(fs.existsSync(marker), false, 'rebuilding the window removes a leftover marker');
  assert.equal(rebuilt.pending(), false);
});

test('a session change that never began writes no marker when the session id is missing', t => {
  const { root, stop } = fixture(t);
  stop.beginSessionChange(Symbol('wash'), 'local-a', null);
  assert.equal(fs.existsSync(sessionChangeFile(root, 'pi-window')), false);
});

test('wash-stop notifications accept only the internal stop contract', () => {
  const event = message => ({ type: 'extension_ui_request', method: 'notify', message });
  assert.deepEqual(signalFrom(event('mousecrew-wash-stop:{"phase":"stop","turnIndex":4}')), {
    type: 'wash-stop', phase: 'stop', turnIndex: 4, session: null,
  });
  assert.deepEqual(signalFrom(event('mousecrew-wash-stop:{"phase":"stop","turnIndex":4,"session":"s-a"}')), {
    type: 'wash-stop', phase: 'stop', turnIndex: 4, session: 's-a',
  });
  assert.equal(signalFrom(event('mousecrew-wash-stop:{"phase":"stop","turnIndex":4,"session":5}')).session, null);
  for (const message of [
    'mousecrew-wash-stop:{"phase":"other","turnIndex":4}',
    'mousecrew-wash-stop:{"phase":"stop","turnIndex":-1}',
    'mousecrew-wash-stop:{"phase":"stop"}',
    'mousecrew-wash-stop:nope',
  ]) assert.equal(signalFrom(event(message)), null);
});
