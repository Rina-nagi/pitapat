'use strict';

const { createHash } = require('node:crypto');
const MemoryMoveTransfer = require('../../kit/core/memory/MemoryMoveTransfer');
const { fail } = MemoryMoveTransfer;

class HubCustodyMove {
  constructor(hub, id, homeId, generation) { Object.assign(this, { hub, id, homeId, generation }); }

  current() { if (!this.hub._active(this.homeId, this.generation)) fail('disconnected'); }

  async ask(id, route, body) {
    this.current();
    const result = await this.hub.request(id, 'POST', route, body);
    this.current();
    return result;
  }

  source(action, body) { return this.ask(this.id, `/api/home-move/custody/${action}`, body); }

  async devices() {
    const known = new Map();
    let sourceDevice;
    for (const device of this.hub.devices()) {
      if (device.state !== 'ready') continue;
      try {
        const result = await this.ask(device.id, '/api/archive-move/export', { identityOnly: true });
        if (typeof result.device === 'string' && result.device) {
          known.set(createHash('sha256').update(result.device).digest('hex'), result.device);
          if (device.id === this.id) sourceDevice = result.device;
        }
      } catch { this.current(); }
    }
    return { known, sourceDevice };
  }

  async archive(device, scope, manifest) {
    let after = 0, sent = 0;
    for (;;) {
      const page = await this.source('export', { kind: 'archive', device, scope, after });
      if (!Array.isArray(page.rows) || page.rows.length > 200) fail('invalid_export');
      if (page.rows.length) {
        const result = await this.ask(this.homeId, '/api/archive-move/import', { device, rows: page.rows });
        new MemoryMoveTransfer({}).confirmed(result, page.rows.length);
        sent += page.rows.length;
      }
      if (page.done) break;
      if (!Number.isSafeInteger(page.after) || page.after <= after) fail('invalid_export');
      after = page.after;
    }
    if (sent !== manifest.count) fail('count_mismatch');
  }

  async memory(device, scope, manifest, origin) {
    if (!origin.device || typeof origin.epoch !== 'string') fail('invalid_export');
    const target = await this.ask(this.homeId, '/api/home-move/custody/target', { device, workspaceId: scope.workspaceId });
    await new MemoryMoveTransfer({ manifest, current: () => this.current(),
      page: after => this.source('export', { kind: 'memory', device, scope, after }),
      send: body => this.ask(this.homeId, `/api/agent/${encodeURIComponent(target.windowId)}/memory/move`, { ...body, device, origin }) }).run();
  }

  async run() {
    const scopes = await this.source('export', {});
    if (!scopes.archive.length && !scopes.memory.length) return;
    const { known, sourceDevice } = await this.devices();
    const origin = { device: sourceDevice, epoch: scopes.epoch }, unknown = new Map(), failures = [];
    let retained = 0;
    for (const kind of ['archive', 'memory']) {
      for (const scope of scopes[kind]) {
        const device = known.get(scope.partition);
        if (!device) { unknown.set(scope.partition, (unknown.get(scope.partition) ?? 0) + scope.count); continue; }
        try {
          const expected = await this.source('export', { kind, device, scope });
          await this[kind](device, scope, expected, origin);
          const result = await this.source('commit', { kind, device, scope, expected });
          if (result.moved !== expected.count) fail('count_mismatch');
        } catch (error) {
          this.current();
          const reason = error.backendCode || error.code || 'home_unreachable';
          if (reason === 'local_window_missing') retained += 1;
          else failures.push(reason);
        }
      }
    }
    if (unknown.size) {
      this.hub.logger(`代存搬迁有 ${unknown.size} 个分区没认出台号，各有 ${[...unknown.values()].join('、')} 条；原件保留着`);
      failures.push('unknown_partitions');
    }
    if (retained) this.hub.logger(`代存搬迁有 ${retained} 份在新家本机没有对应窗口；旧家原件保留，不再自动重试`);
    if (failures.length) fail(failures[0]);
    return retained ? 'local_window_missing' : null;
  }
}

module.exports = HubCustodyMove;
