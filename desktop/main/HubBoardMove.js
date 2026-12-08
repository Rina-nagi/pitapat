'use strict';

const { createHash } = require('node:crypto');
const { fail } = require('../../kit/core/memory/MemoryMoveTransfer');

class HubBoardMove {
  constructor(hub, id, homeId, generation) { Object.assign(this, { hub, id, homeId, generation }); }

  current() { if (!this.hub._active(this.homeId, this.generation)) fail('disconnected'); }

  async ask(id, action, body) {
    this.current();
    const result = await this.hub.request(id, 'POST', `/api/home-move/board/${action}`, body);
    this.current();
    return result;
  }

  async mappings(device, epoch, batch) {
    let after = 0;
    for (;;) {
      const page = await this.ask(this.homeId, 'maps', { device, epoch, after });
      await this.ask(this.id, 'mapping', { epoch, batch, items: page.items });
      if (page.done) return;
      if (!Number.isSafeInteger(page.after) || page.after <= after) fail('invalid_export');
      after = page.after;
    }
  }

  async run() {
    const { manifest, epoch } = await this.ask(this.id, 'export', {});
    if (Object.values(manifest).every(row => row.count === 0)) return;
    const exported = await this.hub.request(this.id, 'POST', '/api/archive-move/export', { identityOnly: true });
    this.current();
    if (typeof exported.device !== 'string' || !exported.device) fail('source_changed');
    const device = exported.device, batch = createHash('sha256').update(JSON.stringify({ epoch, manifest })).digest('hex');
    for (const [table, expected] of Object.entries(manifest)) {
      let after = 0, count = 0;
      for (;;) {
        const page = await this.ask(this.id, 'export', { epoch, table, after });
        if (!Array.isArray(page.items) || page.items.length > 200) fail('invalid_export');
        if (page.items.length) await this.ask(this.homeId, 'import', { device, epoch, batch, table, items: page.items });
        count += page.items.length;
        if (page.done) break;
        if (!Number.isSafeInteger(page.after) || page.after <= after) fail('invalid_export');
        after = page.after;
      }
      if (count !== expected.count) fail('count_mismatch');
    }
    const received = await this.ask(this.homeId, 'finish', { device, epoch, batch, manifest });
    for (const [table, expected] of Object.entries(manifest)) {
      const total = received.totals?.[table];
      if (!Number.isSafeInteger(total?.imported) || total.imported < 0 || !Number.isSafeInteger(total.duplicate)
        || total.duplicate < 0 || total.imported + total.duplicate !== expected.count) fail('count_mismatch');
    }
    await this.mappings(device, epoch, batch);
    const result = await this.ask(this.id, 'commit', { epoch, batch, manifest });
    if (JSON.stringify(result.moved) !== JSON.stringify(manifest)) fail('count_mismatch');
  }
}

module.exports = HubBoardMove;
