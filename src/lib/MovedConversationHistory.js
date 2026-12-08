'use strict';

const archiveMessage = require('../../kit/core/conversationArchive/ArchiveMessage');
const { sourceAnchor } = require('./home-dm-history-cursor');
const historyOrder = require('./history-order');

class MovedConversationHistory {
  static originalId(row) {
    let value;
    try { value = JSON.parse(row.metadata)?.conversationArchive?.messageId; } catch {}
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  static entry(row, window) {
    const origin = row.window_json ? { ...window, ...JSON.parse(row.window_json) } : window;
    return archiveMessage(row, origin).entry;
  }

  static hasAnchor(db, channel, edge) {
    return !!db.prepare(`SELECT 1 FROM messages WHERE channel = ? AND ts = ? AND id = ?
      UNION ALL SELECT 1 FROM conversation_moved_messages
      WHERE source_id = ? AND json_extract(message_json, '$.channel') = ?
        AND json_extract(message_json, '$.ts') = ? LIMIT 1`)
      .get(channel, edge.ts, edge.id, edge.id, channel, edge.ts);
  }

  static version(db, channel) {
    const where = channel === null ? '' : "WHERE json_extract(message_json, '$.channel') = ?";
    return db.prepare(`SELECT source_id FROM conversation_moved_messages ${where} ORDER BY source_id DESC LIMIT 1`)
      .get(...(channel === null ? [] : [channel]))?.source_id ?? 0;
  }

  static originals(db, window, ids) {
    if (!ids.length) return [];
    const rows = db.prepare(`SELECT m.*, o.window_json FROM messages m
      LEFT JOIN conversation_message_origins o ON o.message_id = m.id
      WHERE m.channel = ? AND m.id IN (${ids.map(() => '?').join(',')})`)
      .all(`dm-${window.id}`, ...ids);
    return rows.map(row => MovedConversationHistory.entry(row, window)).filter(Boolean);
  }

  static sourceIds(db, device, ids) {
    if (!ids.length) return new Map();
    const rows = db.prepare(`SELECT message_id, MIN(source_id) AS source_id FROM conversation_device_imports
      WHERE source_device = ? AND message_id IN (${ids.map(() => '?').join(',')}) GROUP BY message_id`)
      .all(device, ...ids);
    return new Map(rows.map(row => [row.message_id, row.source_id]));
  }

  static nativePage(db, { device, windowId, channel, before, limit, after, forward, match }) {
    if (before?.id > 0 && !db.prepare(`SELECT 1 FROM messages m WHERE m.channel = ? AND m.ts = ? AND m.id = ? AND ${match.sql}`)
      .get(channel, before.ts, before.id, ...match.params)) return null;
    const direction = historyOrder(forward);
    const read = (boundary, values, count) => db.prepare(`SELECT m.id, m.content, m.metadata, m.role, m.ts FROM messages m
      WHERE m.channel = ? AND ${boundary} AND ${match.sql} AND NOT EXISTS (SELECT 1 FROM conversation_device_imports c
        WHERE c.source_device = ? AND c.message_id = m.id AND c.source_id > ?
          AND json_extract(c.projection, '$[2]') = ?)
      ORDER BY m.ts ${direction.order}, m.id ${direction.order} LIMIT ?`)
      .all(channel, ...values, ...match.params, device, after, windowId, count);
    let rows;
    if (before === null) rows = read('1', [], limit + 1);
    else {
      rows = read(`m.ts = ? AND m.id ${direction.operator} ?`, [before.ts, before.id], limit + 1);
      if (rows.length <= limit) rows.push(...read(`m.ts ${direction.operator} ?`, [before.ts], limit + 1 - rows.length));
    }
    const messages = direction.chronological(rows.slice(0, limit));
    return { messages, [direction.more]: rows.length > limit ? direction.far(messages) : null };
  }

  static sourcePage(db, { device, windowId, channel, before, limit, after, native, forward, match }) {
    const at = "json_extract(c.projection, '$[0]')";
    const direction = historyOrder(forward);
    const read = (boundary, values, count) => db.prepare(`SELECT m.id, m.content, m.metadata, m.role,
      ${at} AS ts, c.source_id AS sourceId FROM conversation_device_imports c
      JOIN messages m ON m.id = c.message_id
      WHERE c.source_device = ? AND json_extract(c.projection, '$[2]') = ?
        AND c.source_id > ? AND ${boundary} AND ${match.sql} AND m.channel = ?
        AND (? IS NULL OR json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata ELSE '{}' END,
          '$.conversationArchive.messageId') IS NOT NULL OR m.id > ? OR (m.ts, m.id) ${direction.operator} (?, ?))
      ORDER BY ${at} ${direction.order}, c.source_id ${direction.order}, c.message_id ${direction.order} LIMIT ?`)
      .all(device, windowId, after, ...values, ...match.params, channel,
        native?.f ?? null, native?.f ?? 0, native?.s.ts ?? '', native?.s.id ?? 0, count);
    let rows;
    if (before === null) rows = read('1', [], limit + 1);
    else {
      rows = read(`${at} = ? AND (c.source_id, c.message_id) ${direction.operator} (?, ?)`,
        [before.ts, before.id, before.homeId], limit + 1);
      if (rows.length <= limit) rows.push(...read(`${at} ${direction.operator} ?`, [before.ts], limit + 1 - rows.length));
    }
    const messages = direction.chronological(rows.slice(0, limit)), edge = direction.far(messages);
    return { messages, [direction.more]: rows.length > limit
      ? sourceAnchor(edge.ts, edge.sourceId, edge.id) : null };
  }
}

MovedConversationHistory.SOURCE_HEADER = 'x-mousecrew-history-source';
MovedConversationHistory.SOURCE_VERSION = '1';
module.exports = MovedConversationHistory;
