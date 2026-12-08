'use strict';

const { MEMBER_LEASE_MS } = require('./mouse-relay');

class MouseRelayProjection {
  constructor() {
    this.records = new Map();
    this.confirmedAt = null;
  }

  update(value, origins) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.values(value).some(row => !row || !row.active
        || !(row.active.device === null || typeof row.active.device === 'string')
        || !(row.active.windowId === null || typeof row.active.windowId === 'string')
        || !(row.revision === null || typeof row.revision === 'string' && /^[a-f0-9]{32}$/.test(row.revision))
        || !Array.isArray(row.windows) || row.windows.some(window => typeof window?.id !== 'string'
          || typeof window.displayName !== 'string'
          || !(window.device === null || typeof window.device === 'string')))) throw new Error('invalid_relay_projection');
    const transferred = Object.entries(value).filter(([mouse, row]) => this.records.has(mouse)
      && this.records.get(mouse).revision !== row.revision).map(([mouse]) => mouse);
    const records = new Map(Object.entries(value).map(([mouse, row]) => [mouse, structuredClone(row)]));
    for (const [mouse, held] of this.records) {
      if (!records.has(mouse) && !origins.has(mouse)) records.set(mouse, { ...held, revoked: true });
    }
    this.records = records;
    this.confirmedAt = Date.now();
    return transferred;
  }

  read(mouse) {
    const held = this.records.get(mouse);
    if (!held) return null;
    return { ...held, expired: held.revoked === true || this.confirmedAt === null
      || Date.now() - this.confirmedAt >= MEMBER_LEASE_MS };
  }
}

module.exports = MouseRelayProjection;
