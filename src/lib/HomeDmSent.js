'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_AGE_MS = 12 * 60 * 60 * 1000;

class HomeDmSent {
  constructor(directory, say) {
    this.file = path.join(directory, 'home-dm-sent.json');
    this.say = say;
    this.state = this._load();
    this.stopped = false;
  }

  stop() { this.stopped = true; }

  record(mouse, windowId) {
    if (this.stopped) return { ok: true, recorded: false, reason: 'bridge_stopped' };
    const next = { ...this.state, [mouse]: { windowId, sentAt: Date.now() } };
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
      this.state = next;
      return { ok: true, recorded: true };
    } catch {
      try { fs.unlinkSync(temporary); } catch {}
      this.say('warn', '私聊发信窗口记录写入失败，未更新记录');
      return { ok: true, recorded: false, reason: 'write_failed' };
    }
  }

  windowFor(windows) {
    const mouse = windows[0]?.workspaceIdentity?.id;
    const sent = Object.hasOwn(this.state, mouse) ? this.state[mouse] : null;
    if (!sent || Date.now() - sent.sentAt > MAX_AGE_MS) return null;
    return windows.find(window => window.id === sent.windowId) || null;
  }

  _load() {
    try {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!state || typeof state !== 'object' || Array.isArray(state)
          || Object.values(state).some(sent => !sent || typeof sent !== 'object'
            || Array.isArray(sent) || Object.keys(sent).length !== 2
            || typeof sent.windowId !== 'string' || !sent.windowId
            || !Number.isFinite(sent.sentAt) || sent.sentAt < 0)) {
        throw new Error('invalid_dm_sent');
      }
      return state;
    } catch (error) {
      if (error.code !== 'ENOENT') this.say('warn', '私聊发信窗口记录不可读，按没有记录处理');
      return {};
    }
  }
}

module.exports = HomeDmSent;
