'use strict';

const crypto = require('node:crypto');
const MouseBodies = require('./mouse-bodies');
const MemoryRecallLog = require('./MemoryRecallLog');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');

class MouseBodiesOrigin {
  constructor({ bodies, store, archive, memory, say }) {
    Object.assign(this, { bodies, archive, memory, say });
    this.recalls = new MemoryRecallLog(store);
    store.db.exec(`CREATE TABLE IF NOT EXISTS mouse_origin_changes (
      mouse TEXT PRIMARY KEY, operation TEXT NOT NULL, result TEXT
    )`);
    this.q = {
      get: store.db.prepare('SELECT * FROM mouse_origin_changes WHERE mouse = ?'),
      pending: store.db.prepare('SELECT * FROM mouse_origin_changes WHERE result IS NULL ORDER BY mouse'),
      prepare: store.db.prepare(`INSERT INTO mouse_origin_changes VALUES (?, ?, NULL)
        ON CONFLICT(mouse) DO UPDATE SET operation = excluded.operation, result = NULL`),
      complete: store.db.prepare('UPDATE mouse_origin_changes SET result = ? WHERE mouse = ?'),
      discard: store.db.prepare('DELETE FROM mouse_origin_changes WHERE mouse = ? AND result IS NULL'),
    };
    this.resume();
  }

  operation(row) {
    try {
      const operation = JSON.parse(row.operation);
      if (operation.mouse !== row.mouse || !MouseBodies.validRecord(operation.record)
        || operation.record.mouse !== row.mouse || operation.record.origin.device !== null
        || operation.record.origin.workspaceId !== operation.workspaceId
        || !MouseBodies.validDevice(operation.device) || !/^backup:[a-f0-9-]{36}$/.test(operation.backup)
        || (operation.previous !== null && (!MouseBodies.validRecord(operation.previous)
          || operation.previous.mouse !== row.mouse))) throw new Error();
      return operation;
    } catch {
      throw Object.assign(new Error('原身迁移的补做记录读不了，未改动原数据，请修复后重试。'), { statusCode: 500 });
    }
  }

  resume() {
    for (const row of this.q.pending.all()) {
      try {
        const operation = this.operation(row);
        this.bodies.holdOrigin(operation.mouse, operation.previous);
        this.finish(operation);
      } catch (error) {
        this.say('warn', error.statusCode === 409 ? `原身迁移启动补做停止：${error.message}`
          : '原身迁移启动补做失败，原数据和补做记录已保留，请重试换原身。');
      }
    }
  }

  change(mouse, workspaceId, device) {
    const held = this.q.get.get(mouse);
    if (held) {
      const operation = this.operation(held);
      if (operation.workspaceId === workspaceId && operation.device === device) {
        if (held.result === null) return this.finish(operation);
        return this.replay(operation, held.result);
      }
      if (held.result === null) throw Object.assign(new Error('这只鼠还有另一笔原身迁移未完成，请先重试原请求。'), { statusCode: 409 });
    }
    const operation = { mouse, workspaceId, device, ...this.bodies.planOrigin(mouse, workspaceId, device),
      backup: `backup:${crypto.randomUUID()}` };
    this.q.prepare.run(mouse, JSON.stringify(operation));
    this.bodies.holdOrigin(mouse, operation.previous);
    return this.finish(operation);
  }

  replay(operation, encoded) {
    const current = this.bodies.registration(operation.mouse);
    if (current?.origin.device !== null || current.origin.workspaceId !== operation.workspaceId
      || !current.devices.some(body => body.device === operation.device))
      throw Object.assign(new Error('这笔换原身已被之后的登记替换，不能重放旧请求。'), { statusCode: 409 });
    let result;
    try { result = JSON.parse(encoded); }
    catch { throw Object.assign(new Error('原身迁移计数读不了，请修复补做记录后重试。'), { statusCode: 500 }); }
    this.bodies.announce(operation.mouse);
    return { mouse: MouseBodies.publicRecord(current), ...result };
  }

  finish(operation) {
    try {
      const result = this.bodies.commitOrigin(operation, () => this.archive.repository.transaction(() => {
        const counts = this.migrate(operation);
        this.q.complete.run(JSON.stringify(counts), operation.mouse);
        return counts;
      }));
      return { mouse: MouseBodies.publicRecord(operation.record), ...result };
    } catch (error) {
      if (error.statusCode === 409 && this.q.get.get(operation.mouse).result === null) {
        try { this.bodies.restoreOrigin(operation, () => this.q.discard.run(operation.mouse)); }
        catch { throw Object.assign(new Error('迁移前提已不符，但登记回退未能完成，记录已保留，请重试。'), { statusCode: 500 }); }
      }
      if (error.statusCode) throw error;
      throw Object.assign(new Error('原身迁移未能全部完成，记录已保留，请重试换原身。'), { statusCode: 500 });
    }
  }

  migrate(operation) {
    const target = { workspaceId: operation.workspaceId, partition: '' };
    const backup = { workspaceId: operation.workspaceId, partition: operation.backup };
    const source = conversationScope({ bridged: true, bridgedDevice: operation.device,
      workspaceIdentity: { id: operation.mouse } });
    const repository = this.archive.repository;
    const moved = {
      messages: repository.backupScope(target),
      memories: this.memory.repository.moveScope(target, backup),
      recalls: this.recalls.moveScope(target, backup),
    };
    const imported = {
      messages: repository.moveScope(source, target),
      memories: this.memory.repository.moveScope(source, target),
      recalls: this.recalls.moveScope(source, target),
    };
    return { moved, imported };
  }
}

module.exports = MouseBodiesOrigin;
