'use strict';

const { fail } = require('../../kit/core/memory/MemoryMoveTransfer');

class HubGroupMove {
  constructor(hub, id, homeId, generation) { Object.assign(this, { hub, id, homeId, generation }); }

  current() { if (!this.hub._active(this.homeId, this.generation)) fail('disconnected'); }

  async ask(id, action, body) {
    this.current();
    const result = await this.hub.request(id, 'POST', `/api/home-move/group/${action}`, body);
    this.current();
    return result;
  }

  async file(device, epoch, row, attachment) {
    let offset = 0, first;
    for (;;) {
      const page = await this.ask(this.id, 'file', { epoch, source: row.id, attachment, offset });
      if (page.missing) return { missing: true };
      first ??= page;
      if (page.digest !== first.digest || page.size !== first.size || page.offset !== offset) fail('source_changed');
      await this.ask(this.homeId, 'file-import', { device, epoch, source: row.id, attachment,
        digest: page.digest, offset, data: page.data });
      offset += Buffer.from(page.data, 'base64').length;
      if (page.done) {
        if (offset !== page.size) fail('count_mismatch');
        return { digest: page.digest, size: page.size };
      }
      if (offset <= page.offset) fail('invalid_export');
    }
  }

  async item(device, epoch, row) {
    const attachments = JSON.parse(row.metadata ?? '{}').attachments ?? [], files = [];
    for (let index = 0; index < attachments.length; index++) files.push(await this.file(device, epoch, row, index));
    return { row, files };
  }

  async send(device, epoch, items) {
    const result = await this.ask(this.homeId, 'import', { device, epoch, items });
    if (!Number.isSafeInteger(result.imported) || result.imported < 0 || !Number.isSafeInteger(result.duplicate)
      || result.duplicate < 0 || result.imported + result.duplicate !== items.length) fail('count_mismatch');
    return items.length;
  }

  async page(device, epoch, rows, failures, requestBytes) {
    const envelope = Buffer.byteLength(JSON.stringify({ device, epoch, items: [] }));
    let items = [], used = envelope, count = 0;
    for (const row of rows) {
      let item;
      try { item = await this.item(device, epoch, row); }
      catch (error) {
        this.current();
        failures.push(error.backendCode || error.code || 'attachment_unreadable');
        continue;
      }
      const size = Buffer.byteLength(JSON.stringify(item));
      if (items.length && used + size + 1 > requestBytes) {
        count += await this.send(device, epoch, items);
        items = []; used = envelope;
      }
      if (used + size > requestBytes) fail('row_too_large');
      used += size + (items.length ? 1 : 0);
      items.push(item);
    }
    if (items.length) count += await this.send(device, epoch, items);
    return count;
  }

  async run() {
    const { epoch, manifest, requestBytes } = await this.ask(this.id, 'export', {}), expected = manifest.messages;
    if (!expected?.count) return;
    if (!Number.isSafeInteger(requestBytes) || requestBytes < 1) fail('invalid_export');
    const exported = await this.hub.request(this.id, 'POST', '/api/archive-move/export', { identityOnly: true });
    this.current();
    if (typeof exported.device !== 'string' || !exported.device) fail('source_changed');
    let after = 0, count = 0;
    const failures = [];
    for (;;) {
      const page = await this.ask(this.id, 'export', { epoch, after });
      if (!Array.isArray(page.items) || page.items.length > 200) fail('invalid_export');
      count += await this.page(exported.device, epoch, page.items, failures, requestBytes);
      if (page.done) break;
      if (!Number.isSafeInteger(page.after) || page.after <= after) fail('invalid_export');
      after = page.after;
    }
    if (failures.length) fail(failures[0]);
    if (count !== expected.count) fail('count_mismatch');
    const result = await this.ask(this.id, 'commit', { epoch, manifest });
    if (result.moved !== count) fail('count_mismatch');
  }
}

module.exports = HubGroupMove;
