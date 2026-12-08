const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class TelegramConfig {
  constructor(file) {
    this.file = file || null;
    this.windows = new Map();
    if (!this.file || !fs.existsSync(this.file)) return;
    const document = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!document || typeof document !== 'object' || Array.isArray(document)
        || !document.windows || typeof document.windows !== 'object'
        || Array.isArray(document.windows)) {
      throw new Error('telegram config must contain a windows object');
    }
    for (const [id, entry] of Object.entries(document.windows)) {
      const validChatId = entry?.chatId === null || entry?.chatId === undefined
        || (typeof entry.chatId === 'number' && Number.isSafeInteger(entry.chatId))
        || (typeof entry.chatId === 'string' && /^-?\d+$/.test(entry.chatId));
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)
          || typeof entry.token !== 'string' || !entry.token || entry.token.length > 512
          || typeof entry.username !== 'string' || !/^[A-Za-z0-9_]{5,32}$/.test(entry.username)
          || !validChatId
          || (entry.offset !== null && entry.offset !== undefined
            && (!Number.isSafeInteger(entry.offset) || entry.offset < 0))) {
        throw new Error(`telegram config for window "${id}" is invalid`);
      }
      this.windows.set(id, {
        token: entry.token,
        username: entry.username,
        chatId: entry.chatId ?? null,
        offset: entry.offset ?? null,
      });
    }
    fs.chmodSync(this.file, 0o600);
  }

  get available() { return !!this.file; }

  get(id) {
    const value = this.windows.get(id);
    return value ? { ...value } : null;
  }

  entries() {
    return [...this.windows.entries()].map(([id, value]) => [id, { ...value }]);
  }

  ownerOf(token, except = null) {
    for (const [id, value] of this.windows) {
      if (id !== except && value.token === token) return id;
    }
    return null;
  }

  set(id, value) {
    if (!this.file) throw new Error('telegram integration is unavailable');
    const next = new Map(this.windows);
    next.set(id, { ...value });
    this._write(next);
    this.windows = next;
  }

  delete(id) {
    if (!this.file) throw new Error('telegram integration is unavailable');
    if (!this.windows.has(id)) return false;
    const next = new Map(this.windows);
    next.delete(id);
    this._write(next);
    this.windows = next;
    return true;
  }

  _write(windows) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = path.join(
      path.dirname(this.file),
      `.${path.basename(this.file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    const document = { windows: Object.fromEntries(windows) };
    try {
      fs.writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, this.file);
      fs.chmodSync(this.file, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
  }
}

module.exports = TelegramConfig;
