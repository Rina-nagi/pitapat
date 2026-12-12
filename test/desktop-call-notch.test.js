const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const CallNotch = require('../desktop/main/CallNotch');

const FAKE_HELPER = `
const readline = require('node:readline');
const mode = process.argv[1];
const say = message => process.stdout.write(JSON.stringify(message) + '\\n');
say({ event: 'ready', notch: true });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  say({ event: 'seen', message });
  if (message.type === 'show') { say({ event: 'button', id: 'self-destruct' }); say({ event: 'button', id: 'mute' }); }
  if (message.type === 'state' && message.phase === 'crash') process.exit(3);
}).on('close', () => { if (mode !== 'stubborn') process.exit(0); });
if (mode === 'stubborn') setInterval(() => {}, 1000);
`;

function launch(t, mode = 'normal') {
  const pressed = [], gone = [], seen = [];
  const notch = CallNotch.launch({
    platform: 'darwin', executable: process.execPath,
    spawn: (_executable, _args, options) => childProcess.spawn(process.execPath, ['-e', FAKE_HELPER, mode], options),
    onPress: id => pressed.push(id), onGone: () => gone.push(true),
  });
  notch.child.stdout.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.event === 'seen') seen.push(message.message);
    }
  });
  t.after(() => notch.child.kill('SIGKILL'));
  return { notch, pressed, gone, seen };
}

const until = async (check, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('there is no notch helper off the Mac or when it was not built', t => {
  t.mock.method(console, 'warn', () => {});
  const spawn = () => assert.fail('must not start a helper');
  assert.equal(CallNotch.launch({ platform: 'win32', executable: process.execPath, spawn }), null);
  assert.equal(CallNotch.launch({ platform: 'linux', executable: process.execPath, spawn }), null);
  assert.equal(CallNotch.launch({ platform: 'darwin', executable: '/nonexistent/MousecrewNotch', spawn }), null);
});

test('the helper receives state, avatar, show and hide as lines and only known buttons come back', async t => {
  const { notch, pressed, seen } = launch(t);
  notch.state({ phase: 'listening', muted: false });
  notch.avatar(Buffer.from([1, 2, 3]));
  notch.show();
  notch.hide();
  await until(() => seen.length === 4 && pressed.length === 1);
  assert.deepEqual(seen, [{ type: 'state', phase: 'listening', muted: false }, { type: 'avatar', png: 'AQID' }, { type: 'show' }, { type: 'hide' }]);
  assert.deepEqual(pressed, ['mute']);
});

test('a helper that crashes is reported gone once and later messages are dropped', async t => {
  t.mock.method(console, 'warn', () => {});
  const { notch, gone } = launch(t);
  notch.state({ phase: 'crash' });
  await once(notch.child, 'exit');
  await until(() => gone.length === 1);
  notch.show();
  notch.close();
  assert.equal(gone.length, 1);
});

test('closing ends the helper through its stdin without reporting it gone', async t => {
  const { notch, gone } = launch(t);
  const exited = once(notch.child, 'exit');
  notch.close();
  const [code] = await exited;
  assert.equal(code, 0);
  assert.equal(gone.length, 0);
});

test('a helper that ignores its closed stdin is killed after the quit wait', { timeout: 10000 }, async t => {
  const { notch, gone } = launch(t, 'stubborn');
  await new Promise(resolve => notch.child.stdout.once('data', resolve));
  const exited = once(notch.child, 'exit');
  notch.close();
  const [, signal] = await exited;
  assert.equal(signal, 'SIGKILL');
  assert.equal(gone.length, 0);
});
