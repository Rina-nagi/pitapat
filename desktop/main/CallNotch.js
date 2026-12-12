const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const unpackedPath = require('./unpackedPath');

const EXECUTABLE = unpackedPath(path.join(__dirname, '..', 'notch', 'dist', 'MousecrewNotch'));
const BUTTONS = new Set(['open', 'mute', 'retract', 'hangup']);
const QUIT_WAIT_MS = 2000;

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

class CallNotch {
  static launch({ platform, executable, spawn, onPress, onGone }) {
    if (platform !== 'darwin') return null;
    if (!fs.existsSync(executable)) {
      console.warn('[call-notch] helper is not built; the call uses the top capsule');
      return null;
    }
    return new CallNotch({ executable, spawn, onPress, onGone });
  }

  constructor({ executable, spawn, onPress, onGone }) {
    this.kind = 'notch';
    this.onPress = onPress;
    this.onGone = onGone;
    this.closing = false;
    this.done = false;
    this.quitTimer = null;
    this.child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('error', () => {});
    this.child.on('error', error => this.finish(`error ${error.code || 'unknown'}`));
    this.child.on('exit', (code, signal) => this.finish(`exit code=${code} signal=${signal}`));
    readline.createInterface({ input: this.child.stdout }).on('line', line => this.receive(parse(line)));
  }

  receive(message) {
    if (message?.event === 'button' && BUTTONS.has(message.id)) this.onPress(message.id);
    else if (message?.event === 'no-notch') console.warn('[call-notch] no notch on this screen; the call uses the top capsule');
  }

  finish(reason) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.quitTimer);
    if (this.closing) return;
    console.warn(`[call-notch] helper stopped (${reason}); the call uses the top capsule`);
    this.onGone();
  }

  send(message) {
    if (!this.done && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  state(summary) { this.send({ type: 'state', ...summary }); }

  avatar(png) { this.send({ type: 'avatar', png: png.toString('base64') }); }

  show() { this.send({ type: 'show' }); }

  hide() { this.send({ type: 'hide' }); }

  close() {
    this.closing = true;
    if (this.done) return;
    this.child.stdin.end();
    this.quitTimer = setTimeout(() => this.child.kill('SIGKILL'), QUIT_WAIT_MS);
    this.quitTimer.unref();
  }
}

CallNotch.EXECUTABLE = EXECUTABLE;

module.exports = CallNotch;
