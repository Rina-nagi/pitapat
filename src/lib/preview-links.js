// preview-links.js — HTML 预览的临时地址表。
// 内存里一张表，重启就没了（界面重开标签时会再要一个）。地址十分钟有效、可以反复打开；
// id 本身就是要打开它的钥匙（GET /preview/<id> 不带令牌），所以 id 必须不可猜：128 位随机。

const crypto = require('node:crypto');

const PREVIEW_TTL_MS = 10 * 60 * 1000;

class PreviewLinks {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.entries = new Map();
  }

  create({ location, path: filePath }) {
    this.sweepExpired();
    const id = crypto.randomBytes(16).toString('hex');
    const expiresAtMs = this.now() + PREVIEW_TTL_MS;
    this.entries.set(id, { location, path: filePath, expiresAtMs });
    return { id, url: `/preview/${id}`, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  // 过期记录的回收不指望「旧 id 被再点一次」——正常用户用完就走，旧条目会永远积着。
  // 每次发新地址时顺手扫一遍（表很小，一次 O(n) 可忽略）；不起常驻定时器。
  sweepExpired() {
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAtMs) this.entries.delete(id);
    }
  }

  // 命中回 entry；不认识、或过期，都回 null（过期顺手从表里清掉）。
  get(id) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(id);
      return null;
    }
    return entry;
  }
}

PreviewLinks.TTL_MS = PREVIEW_TTL_MS;

module.exports = PreviewLinks;
