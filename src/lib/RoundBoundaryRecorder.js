'use strict';

const roundBoundary = require('./round-boundary');

// json_extract 碰到读不了的 JSON 整条查询抛错。json_valid 的 10 只放过 JSON5 文本和严格合格的 JSONB；
// 带 4 的粗查会放过 json_extract 读不了的 BLOB（比如 X'2c0000'）。
// SQLite 只在查询里的表达式和建索引时一字不差才用索引，所以两处都拼这一个常量。
const TURN_OF_ROW = `CASE WHEN json_valid(metadata, 10)
  THEN COALESCE(json_extract(metadata, '$.executionTurnId'), json_extract(metadata, '$.turn.id')) END`;
const TURN_INDEX = 'messages_round_turn';
// 老库头一回建要几秒、整条主线程停住；开机等 /healthz 只给 15 秒（desktop/main/ServerProcess.js），放到那以后。
const INDEX_DELAY_MS = 60_000;

class RoundBoundaryRecorder {
  static TURN_INDEX = TURN_INDEX;
  static INDEX_DELAY_MS = INDEX_DELAY_MS;

  constructor({ manager, store }) {
    this.manager = manager;
    this.store = store;
    this.pending = new WeakMap();
    this.update = store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ? AND metadata = ?');
    this.firstRow = store.db.prepare(`SELECT id, metadata FROM messages WHERE channel = ? AND ${TURN_OF_ROW} = ?
      ORDER BY id LIMIT 1`);
    const indexTimer = setTimeout(() => this.buildIndex(), INDEX_DELAY_MS);
    indexTimer.unref?.();
    manager.once('manager:destroy', () => clearTimeout(indexTimer));
    manager.on('log', event => {
      if (event.kind !== 'turn-start' || event.source === 'dm' || !event.turnId) return;
      try { this.begin(event.agent, event.turnId); }
      catch (error) { this.report(event.agent, error); }
    });
    manager.on('state', event => {
      if (['busy', 'starting'].includes(event.state)) return;
      for (const record of this.records(event.agent)?.values() || []) {
        queueMicrotask(() => this.complete(event.agent, record));
      }
    });
  }

  buildIndex() {
    try {
      this.store.db.exec(`CREATE INDEX IF NOT EXISTS ${TURN_INDEX} ON messages(channel, ${TURN_OF_ROW})`);
    } catch (error) {
      this.manager.emit('log', { kind: 'retract-boundary', message: `撤回切点的索引没建成：${error.message}` });
    }
  }

  report(agent, error) {
    const code = ['session_missing', 'session_denied'].includes(error.code) ? error.code : 'session_unrecognized';
    this.manager.emit('log', { agent, kind: 'retract-boundary', message: `无法记录这一轮的撤回切点：code=${code}` });
  }

  records(id) {
    const cfg = this.manager.get(id);
    if (cfg?.transport !== 'local') return null;
    return this.pending.get(this.manager.runtime(id));
  }

  begin(id, turnId) {
    const runtime = this.manager.runtime(id);
    const marker = roundBoundary.capture(runtime);
    if (!marker) return;
    const startedAt = runtime.readTurnSnapshot()?.startedAt || new Date().toISOString();
    Object.assign(marker, { turnId, startedAt,
      startedAfterMessageId: this.store.msg.latestId.get(`dm-${id}`).id,
      queuedMessageIds: runtime.queuedDirectMessageIds(), preceding: [] });
    const record = { marker, localSessionId: runtime.localSessionId };
    const pending = this.pending.get(runtime) || new Map();
    pending.set(turnId, record);
    this.pending.set(runtime, pending);
    queueMicrotask(() => {
      if (pending.get(turnId) !== record) return;
      try { this.bindFirstRow(id, record); }
      catch (error) { this.report(id, error); pending.delete(turnId); }
    });
  }

  complete(id, record) {
    const pending = this.records(id);
    const turnId = record.marker.turnId;
    if (pending?.get(turnId) !== record) return;
    try { this.bindFirstRow(id, record); }
    catch (error) { this.report(id, error); }
    finally { pending.delete(turnId); }
  }

  decorate(id, serialized) {
    const pending = this.records(id);
    if (!pending?.size) return serialized;
    const data = JSON.parse(serialized);
    const record = pending.get(data.executionTurnId || data.turn?.id);
    if (!record) return serialized;
    return JSON.stringify({ ...data, localSessionId: record.localSessionId, retractBoundary: record.marker });
  }

  written(id, serialized) {
    const pending = this.records(id);
    if (!pending?.size) return;
    const turnId = JSON.parse(serialized).retractBoundary?.turnId;
    const record = pending.get(turnId);
    if (!record) return;
    pending.delete(turnId);
  }

  bindFirstRow(id, record) {
    const row = this.firstRow.get(`dm-${id}`, record.marker.turnId);
    if (!row) return false;
    const serialized = this.decorate(id, row.metadata);
    if (this.update.run(serialized, row.id, row.metadata).changes !== 1) throw new Error('round opening changed');
    this.written(id, serialized);
    return true;
  }

}

module.exports = RoundBoundaryRecorder;
