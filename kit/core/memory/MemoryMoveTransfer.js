'use strict';

class MemoryMoveTransfer {
  static LIMIT = 200;

  static positive(value) {
    return Number.isSafeInteger(value) && value > 0;
  }

  static fail(code) {
    throw Object.assign(new Error(code), { code });
  }

  constructor({ manifest, page, send, current }) {
    Object.assign(this, { manifest, page, send, current });
  }

  confirmed(result, count) {
    if (!Number.isSafeInteger(result?.imported) || result.imported < 0
        || !Number.isSafeInteger(result?.duplicate) || result.duplicate < 0
        || result.imported + result.duplicate !== count) MemoryMoveTransfer.fail('count_mismatch');
  }

  async run() {
    if (!this.manifest.count) return;
    for (const phase of ['receive', 'resolve']) {
      let after = 0, sent = 0;
      for (;;) {
        this.current();
        const batch = await this.page(after);
        this.current();
        if (!Array.isArray(batch.items) || batch.items.length > MemoryMoveTransfer.LIMIT) MemoryMoveTransfer.fail('invalid_export');
        if (batch.items.length) {
          const result = await this.send({ phase, batch: this.manifest.digest, items: batch.items });
          this.current();
          this.confirmed(result, batch.items.length);
          sent += batch.items.length;
        }
        if (batch.done) break;
        if (!MemoryMoveTransfer.positive(batch.after) || batch.after <= after) MemoryMoveTransfer.fail('invalid_export');
        after = batch.after;
      }
      if (sent !== this.manifest.count) MemoryMoveTransfer.fail('count_mismatch');
    }
    this.current();
  }
}

module.exports = MemoryMoveTransfer;
