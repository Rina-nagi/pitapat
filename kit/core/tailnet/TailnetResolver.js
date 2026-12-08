const { execFile: childExecFile } = require('node:child_process');
const { findCommand, run } = require('./TailscaleCommand');
const isTailnetName = require('./isTailnetName');
const tailnetAddress = require('./tailnetAddress');

function key(hostname) {
  return String(hostname).replace(/\.+$/, '').toLowerCase();
}

// Asks the local Tailscale for the 100.x behind one tailnet name. Answers are
// held for a while because every bridged request passes through here, and
// dropped as soon as a connection to that address fails, so a device that moved
// is asked about again instead of keeping a dead address.
class TailnetResolver {
  constructor({ commandPath = null, execFile = childExecFile, pathEnv = process.env.PATH,
    env = process.env, ttlMs = 60000, failureTtlMs = 5000, now = Date.now } = {}) {
    this.commandPath = commandPath;
    this.execFile = execFile;
    this.pathEnv = pathEnv;
    this.env = env;
    this.ttlMs = ttlMs;
    this.failureTtlMs = failureTtlMs;
    this.now = now;
    this.answers = new Map();
  }

  async resolve(hostname) {
    if (!isTailnetName(hostname)) return { address: null };
    const name = key(hostname);
    const cached = this.answers.get(name);
    if (cached && cached.until > this.now()) return cached.answer;
    const answer = await this.ask(name);
    this.answers.set(name, { answer, until: this.now() + (answer.address ? this.ttlMs : this.failureTtlMs) });
    return answer;
  }

  async ask(name) {
    try {
      this.commandPathResolved = findCommand(this);
      if (!this.commandPathResolved) return { code: 'tailnet_not_installed' };
      const status = JSON.parse(await run(this, ['status', '--json']));
      const answer = tailnetAddress(status, name);
      if (!answer || answer.code) return { code: answer?.code || 'tailnet_not_found' };
      return { address: answer.address, family: answer.family };
    } catch {
      return { code: 'tailnet_error' };
    }
  }

  forget(hostname) {
    if (isTailnetName(hostname)) this.answers.delete(key(hostname));
  }
}

module.exports = TailnetResolver;