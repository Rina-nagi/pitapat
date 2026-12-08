'use strict';

const MouseBodies = require('./mouse-bodies');

const HOME_LEASE_MS = 180000;
const MEMBER_LEASE_MS = 120000;
const HANDOFF_LIMIT = 512 * 1024;
const HANDOFF_UNREADABLE = 'home_handoff_unreadable';

class MouseRelay {
  constructor(bodies, store) {
    this.bodies = bodies;
    this.startedAt = Date.now();
    this.seen = () => 0;
    this.changed = () => {};
    this.invalid = new Set();
    store.db.exec('CREATE TABLE IF NOT EXISTS mouse_relay_active (mouse TEXT PRIMARY KEY, target TEXT, revision TEXT NOT NULL)');
    this._prepareHandoffs(store.db);
    this.q = {
      one: store.db.prepare('SELECT target, revision, handoff_scope, handoff_epoch, handoff FROM mouse_relay_active WHERE mouse = ?'),
      mice: store.db.prepare('SELECT mouse FROM mouse_relay_active WHERE target IS NOT NULL'),
      write: store.db.prepare(`INSERT INTO mouse_relay_active (mouse, target, revision, handoff_epoch, handoff_scope)
        VALUES (?, ?, lower(hex(randomblob(16))), lower(hex(randomblob(16))), lower(hex(randomblob(16))))
        ON CONFLICT(mouse) DO UPDATE SET target = excluded.target, revision = excluded.revision`),
      clear: store.db.prepare('UPDATE mouse_relay_active SET target = NULL, revision = lower(hex(randomblob(16))) WHERE mouse = ? AND target IS NOT NULL'),
      ensure: store.db.prepare(`INSERT OR IGNORE INTO mouse_relay_active (mouse, target, revision, handoff_epoch, handoff_scope)
        VALUES (?, NULL, '', lower(hex(randomblob(16))), lower(hex(randomblob(16))))`),
      clearHandoff: store.db.prepare('UPDATE mouse_relay_active SET handoff = NULL, handoff_epoch = lower(hex(randomblob(16))) WHERE mouse = ?'),
      clearRemovedHandoff: store.db.prepare('UPDATE mouse_relay_active SET handoff = NULL WHERE mouse = ?'),
      handoff: store.db.prepare(`UPDATE mouse_relay_active SET handoff = ? WHERE mouse = ? AND handoff_epoch = ?
        AND CASE WHEN handoff IS NULL OR handoff = ? THEN 1
          WHEN json_valid(handoff) THEN json_extract(handoff, '$.sinceId') < ? ELSE 0 END`),
    };
    const reconcile = mouse => {
      try { this.reconcile(mouse); }
      catch { this.bodies.say('warn', '身体登记已更新，旧活跃目标清理失败；挑窗仍以当前登记为准。'); }
    };
    const offChanged = bodies.onChanged(reconcile);
    const offRemoved = bodies.onRemoved(reconcile);
    this.detach = () => { offChanged(); offRemoved(); };
  }

  _prepareHandoffs(db) {
    const columns = db.prepare('PRAGMA table_info(mouse_relay_active)').all();
    for (const name of ['handoff_epoch', 'handoff_scope', 'handoff']) {
      if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE mouse_relay_active ADD COLUMN ${name} TEXT`);
    }
    for (const name of ['handoff_epoch', 'handoff_scope']) {
      db.exec(`UPDATE mouse_relay_active SET ${name} = lower(hex(randomblob(16))) WHERE ${name} IS NULL`);
    }
  }

  static validHandoff(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).sort().join(',') === 'device,epoch,sinceId,text,windowId'
      && typeof value.text === 'string' && !!value.text.trim() && Buffer.byteLength(value.text) <= HANDOFF_LIMIT
      && (value.device === null || MouseBodies.validDevice(value.device))
      && typeof value.windowId === 'string' && value.windowId.length > 0 && value.windowId.length <= 512
      && typeof value.epoch === 'string' && /^[a-f0-9]{32}$/.test(value.epoch)
      && Number.isSafeInteger(value.sinceId) && value.sinceId >= 0;
  }

  handoffState(mouse) {
    if (!this.enabled(mouse)) return null;
    this.q.ensure.run(mouse);
    const row = this.q.one.get(mouse);
    return { epoch: row.handoff_epoch, scope: row.handoff_scope };
  }

  latestHandoff(mouse) {
    if (!this.enabled(mouse)) return null;
    return this._decodeHandoff(this.q.one.get(mouse));
  }

  _decodeHandoff(row) {
    if (!row?.handoff) return null;
    try {
      const value = JSON.parse(row.handoff);
      if (!MouseRelay.validHandoff(value) || value.epoch !== row.handoff_epoch) throw new Error('invalid_handoff');
      return value;
    } catch {
      this.bodies.say('warn', '家里的交接读不了，按没有处理。');
      return null;
    }
  }

  saveHandoff(mouse, value) {
    if (!MouseRelay.validHandoff(value)) throw Object.assign(new Error('交接格式或大小不对。'), { statusCode: 400 });
    const epoch = this.handoffState(mouse)?.epoch;
    if (epoch !== value.epoch || !this.bodies.view().contains(mouse, value.device)) return { stored: false, reason: 'stale_epoch' };
    const row = this.q.one.get(mouse), current = this._decodeHandoff(row);
    const unreadable = current ? null : row.handoff;
    const stored = this.q.handoff.run(JSON.stringify(value), mouse, epoch, unreadable, value.sinceId).changes === 1;
    return { stored, reason: stored ? null : 'newer_at_home' };
  }

  read(mouse) {
    const record = this.q.one.get(mouse);
    if (!record || record.target === null) return null;
    try {
      const row = JSON.parse(record.target);
      if (!row || Object.keys(row).sort().join(',') !== 'device,windowId'
        || !(row.device === null || MouseBodies.validDevice(row.device))
        || typeof row.windowId !== 'string' || !row.windowId) throw new Error();
      return row;
    } catch {
      if (!this.invalid.has(mouse)) this.bodies.say('warn', '跨设备活跃窗口记录读不了，按原身处理；原记录保留，请修复后重启后台。');
      this.invalid.add(mouse);
      return null;
    }
  }

  enabled(mouse) { return this.bodies.registration(mouse)?.crossDeviceRelay === true; }

  active(mouse) {
    if (!this.enabled(mouse)) return null;
    const origin = this.bodies.registration(mouse).origin;
    const held = this.read(mouse);
    if (!held) return { ...origin, windowId: null };
    if (!this.bodies.view().contains(mouse, held.device)) return { ...origin, windowId: null };
    if (held.device !== null && Date.now() - Math.max(this.startedAt, this.seen(held.device)) >= HOME_LEASE_MS) {
      this.q.clear.run(mouse);
      return { ...origin, windowId: null };
    }
    return held;
  }

  reconcile(mouse) {
    const held = this.read(mouse);
    if (held && (!this.enabled(mouse) || !this.bodies.view().contains(mouse, held.device))) this.q.clear.run(mouse);
    const handoff = this.latestHandoff(mouse);
    if (!this.enabled(mouse)) this.q.clearHandoff.run(mouse);
    else if (handoff && !this.bodies.view().contains(mouse, handoff.device)) this.q.clearRemovedHandoff.run(mouse);
  }

  setEnabled(mouse, enabled) {
    this.read(mouse);
    if (this.invalid.has(mouse)) throw Object.assign(new Error('跨设备活跃窗口记录读不了，未修改，请修复后重启后台。'), { statusCode: 503 });
    if (this.enabled(mouse) === enabled) return this.bodies.registration(mouse);
    if (enabled) this.q.clear.run(mouse);
    this.q.clearHandoff.run(mouse);
    return this.bodies.setRelay(mouse, enabled);
  }

  claim(window) {
    const mouse = window?.workspaceIdentity?.id;
    if (!mouse || window.side || !this.enabled(mouse)) return null;
    const device = window.bridged ? window.bridgedDevice : null;
    if (!this.bodies.view().contains(mouse, device)) return null;
    const previous = this.active(mouse);
    if (this.invalid.has(mouse)) throw Object.assign(new Error('跨设备活跃窗口记录读不了，私聊没有收下，请修复后重试。'), { statusCode: 503 });
    const target = { device, windowId: window.id };
    if (previous.device === device && previous.windowId === window.id) return null;
    this.q.write.run(mouse, JSON.stringify(target));
    return previous.device !== device ? { mouse, previous, target } : null;
  }

  notify(transfer) {
    if (!transfer) return;
    try { this.changed(transfer.mouse, transfer.previous, transfer.target); }
    catch { this.bodies.say('warn', '认领已保存，旧设备停窗通知失败；重连对账会继续停止。'); }
  }

  tick() {
    for (const { mouse } of this.q.mice.all()) this.active(mouse);
  }

  windows(mouse, manager) {
    const bodies = this.bodies.view();
    return manager.list().filter(window => !window.side && window.workspaceIdentity?.id === mouse
      && bodies.contains(mouse, window.bridged ? window.bridgedDevice : null));
  }

  projection(mouse, manager) {
    if (!this.enabled(mouse)) return null;
    const active = this.active(mouse);
    const handoff = this.handoffState(mouse);
    return { active, revision: this.q.one.get(mouse)?.revision || null,
      handoffEpoch: handoff.epoch, handoffScope: handoff.scope, windows: this.windows(mouse, manager).map(window => ({
      id: window.id, displayName: window.displayName, device: window.bridged ? window.bridgedDevice : null,
    })) };
  }
}

module.exports = { MouseRelay, HOME_LEASE_MS, MEMBER_LEASE_MS, HANDOFF_LIMIT, HANDOFF_UNREADABLE };
