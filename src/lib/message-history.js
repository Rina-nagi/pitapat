'use strict';

const { decodeCursor, encodeCursor } = require('./list-page');

function historyError(code) {
  throw Object.assign(new TypeError(code), { code });
}

function historyOptions(query) {
  const modes = ['before', 'around', 'after'].filter(key => query[key] !== undefined && query[key] !== null);
  if (modes.length > 1 || modes.some(key => typeof query[key] !== 'string' && typeof query[key] !== 'number')
    || (query.around !== undefined || query.after !== undefined) && query.localSessionId !== undefined) {
    historyError('invalid_query');
  }
  const options = { before: query.before, around: query.around, after: query.after, limit: query.limit };
  if (query.sinceId !== undefined) {
    const value = query.sinceId;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))
      || !Number.isSafeInteger(Number(value)) || Number(value) < 0) historyError('invalid_query');
    options.sinceId = Number(value);
  }
  return options;
}

function createHistoryPager({ db }) {
  const fields = 'id, content, metadata, ts, role';
  const scope = "channel = ? AND (? IS NULL OR json_extract(metadata, '$.localSessionId') = ?)";
  function prepare(sql) {
    const statement = db.prepare(sql);
    let bounded;
    return { all(args, sinceId) {
      if (sinceId === undefined) return statement.all(...args);
      bounded ??= db.prepare(`WITH eligible AS MATERIALIZED (
        SELECT channel, ${fields} FROM messages INDEXED BY conversation_move_channel_id WHERE channel = ? AND id > ?
      ) ${sql.replace('FROM messages', 'FROM eligible')}`);
      return bounded.all(args[0], sinceId, ...args);
    } };
  }
  const latest = prepare(`SELECT ${fields} FROM messages WHERE ${scope} ORDER BY ts DESC, id DESC LIMIT ?`);
  const oldest = prepare(`SELECT ${fields} FROM messages WHERE ${scope} ORDER BY ts ASC, id ASC LIMIT ?`);
  const direction = (operator, order) => ({
    same: prepare(`SELECT ${fields} FROM messages WHERE ${scope}
      AND ts = ? AND id ${operator} ? ORDER BY id ${order} LIMIT ?`),
    rest: prepare(`SELECT ${fields} FROM messages WHERE ${scope}
      AND ts ${operator} ? ORDER BY ts ${order}, id ${order} LIMIT ?`),
  });
  const before = direction('<', 'DESC'), after = direction('>', 'ASC');
  const anchor = db.prepare(`SELECT ${fields} FROM messages WHERE ${scope} AND id = ? LIMIT 1`);

  function rowsAt(statements, channel, sessionId, cursor, limit, sinceId) {
    const args = [channel, sessionId, sessionId, cursor.ts];
    const rows = statements.same.all([...args, cursor.id, limit], sinceId);
    return rows.length === limit ? rows : [...rows, ...statements.rest.all([...args, limit - rows.length], sinceId)];
  }

  function slice({ channel, sessionId, edge, limit, forward, sinceId }) {
    return edge ? rowsAt(forward ? after : before, channel, sessionId, edge, limit, sinceId)
      : (forward ? oldest : latest).all([channel, sessionId, sessionId, limit], sinceId);
  }

  function encode(row, channel, sessionId) {
    return encodeCursor({ v: 1, c: channel, s: sessionId, ts: row.ts, id: row.id });
  }

  function decode(raw, channel, sessionId) {
    const p = decodeCursor(raw);
    if (!p || typeof p !== 'object' || p.v !== 1 || p.c !== channel) return null;
    if ((p.s ?? null) !== (sessionId ?? null) || typeof p.ts !== 'string') return null;
    if (!Number.isInteger(p.id) || p.id < 1) return null;
    const row = anchor.get(channel, sessionId, sessionId, p.id);
    return row && row.ts === p.ts ? p : null;
  }

  function forward(channel, sessionId, cursor, limit, sinceId) {
    const rows = slice({ channel, sessionId, edge: cursor, limit: limit + 1, forward: true, sinceId });
    const messages = rows.slice(0, limit);
    return { messages, newer: rows.length > limit ? encode(messages.at(-1), channel, sessionId) : null };
  }

  function backward(channel, sessionId, cursor, limit, sinceId) {
    const rows = slice({ channel, sessionId, edge: cursor, limit: limit + 1, forward: false, sinceId });
    const messages = rows.slice(0, limit).reverse();
    return { messages, older: rows.length > limit ? encode(messages[0], channel, sessionId) : null };
  }

  function centered(channel, id, limit, sinceId) {
    const target = anchor.get(channel, null, null, id);
    if (!target || sinceId !== undefined && target.id <= sinceId) historyError('message_not_found');
    const left = backward(channel, null, target, limit, sinceId), right = forward(channel, null, target, limit, sinceId);
    return { messages: [...left.messages, target, ...right.messages], older: left.older, newer: right.newer, target: target.id };
  }

  /** 通道页旧在前；游标只认仍在同通道/会话内的行，before/after 互通。 */
  function page({ channel, sessionId = null, limit, before: rawBefore, around, after: rawAfter, sinceId: rawSinceId }) {
    const { sinceId } = historyOptions({ before: rawBefore, around, after: rawAfter, sinceId: rawSinceId,
      ...(sessionId === null ? {} : { localSessionId: sessionId }) });
    const directional = around !== undefined || rawAfter !== undefined;
    const capped = Math.min(Math.max(parseInt(limit, 10) || (directional ? 25 : 50), 1), directional ? 100 : 200);
    if (around !== undefined) {
      if (!/^\d+$/.test(String(around)) || !Number.isSafeInteger(Number(around)) || Number(around) < 1) historyError('message_not_found');
      return centered(channel, Number(around), capped, sinceId);
    }
    if (rawAfter !== undefined) {
      const cursor = decode(rawAfter, channel, sessionId);
      if (!cursor) historyError('invalid_after');
      return forward(channel, sessionId, cursor, capped, sinceId);
    }
    const cursor = rawBefore === undefined || rawBefore === null ? null : decode(rawBefore, channel, sessionId);
    if (rawBefore !== undefined && rawBefore !== null && !cursor) return null;
    return backward(channel, sessionId, cursor, capped, sinceId);
  }

  return { page, slice, row: (channel, id) => anchor.get(channel, null, null, id),
    cursorFor: (row, channel, sessionId = null) => encode(row, channel, sessionId) };
}

module.exports = { createHistoryPager, historyOptions };
