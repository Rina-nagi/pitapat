const fs = require('node:fs');

function statSignature(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

class HomeWakeFailures {
  constructor(say) {
    this.say = say;
    this.reported = new Map();
  }

  report(scope, signature, level, text, meta = { kind: 'home-wake' }) {
    if (this.reported.get(scope) === signature) return;
    this.reported.set(scope, signature);
    this.say(level, text, meta);
  }

  clear(scope) { this.reported.delete(scope); }

  errorReason(error, fallback) {
    const reason = error?.code || error?.message || fallback;
    const cause = error?.cause?.code || error?.cause?.message;
    return cause ? `${reason}:${cause}` : reason;
  }

  delivery(scope, error, agent, windowId, started) {
    const reason = this.errorReason(error, 'send_failed');
    const text = started ? '拍醒已开始，后续发送失败' : '拍醒投递失败，待递保留';
    this.report(scope, reason, 'warn', `${text}：${agent}（${reason}）`,
      { agent: windowId, kind: 'home-wake' });
  }

  persist(scope, error, text, file = null) {
    const reason = this.errorReason(error, 'state_write_failed');
    const signature = file ? this.fileSignature(file, reason) : reason;
    this.report(scope, signature, 'warn', `${text}（${reason}）`);
  }

  clearDeliveries(keys) {
    for (const key of keys) this.clear(`delivery:${key}`);
  }

  signature(stat, reason) { return `${statSignature(stat)}:${reason}`; }

  fileSignature(file, reason) {
    try { return this.signature(fs.lstatSync(file), reason); } catch { return reason; }
  }

  unsupported(name, stat, reason) {
    this.report(`file:${name}:unsupported`, this.signature(stat, reason), 'warn',
      `拍醒文件不处理：${name}（${reason}）`);
    this.clear(`file:${name}:read`);
    return null;
  }

  retainFiles(names) {
    const present = new Set(names);
    for (const scope of this.reported.keys()) {
      if (!scope.startsWith('file:')) continue;
      const end = scope.lastIndexOf(':');
      if (end > 5 && !present.has(scope.slice(5, end))) this.reported.delete(scope);
    }
  }
}

module.exports = HomeWakeFailures;
