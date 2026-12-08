const { decode } = require('./meeting-rows');
const { pageLimit, encodeCursor, decodeCursor } = require('./list-page');

function endedCursor(raw) {
  const cursor = decodeCursor(raw);
  if (!cursor || Object.keys(cursor).length !== 4 || cursor.kind !== 'meetings-ended' || cursor.v !== 1
      || typeof cursor.createdAt !== 'string' || !Number.isFinite(Date.parse(cursor.createdAt))
      || typeof cursor.id !== 'string' || !cursor.id) {
    throw Object.assign(new TypeError('invalid_cursor'), { code: 'invalid_cursor' });
  }
  return cursor;
}

function createMeetingPages(meetings) {
  const db = meetings.store.db;
  const current = db.prepare("SELECT * FROM meetings WHERE status != 'ended' ORDER BY created_at ASC, id ASC");
  const count = db.prepare("SELECT COUNT(*) AS total FROM meetings WHERE status = 'ended'");
  const latest = db.prepare("SELECT * FROM meetings WHERE status = 'ended' ORDER BY created_at DESC, id DESC LIMIT ?");
  const before = db.prepare(`SELECT * FROM meetings WHERE status = 'ended'
    AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`);
  return {
    list({ cursor, limit }) {
      const boundary = cursor === undefined ? null : endedCursor(cursor);
      const size = pageLimit(limit);
      const rows = boundary
        ? before.all(boundary.createdAt, boundary.createdAt, boundary.id, size + 1)
        : latest.all(size + 1);
      const ended = rows.slice(0, size);
      const last = ended.at(-1);
      return {
        meetings: [...(boundary ? [] : current.all()), ...ended].map(decode).map(room => meetings.view(room)),
        nextCursor: rows.length > size ? encodeCursor({ kind: 'meetings-ended', v: 1, createdAt: last.created_at, id: last.id }) : null,
        endedTotal: count.get().total,
      };
    },
    history(id, limit, beforeToken, query) {
      const room = meetings.require(id);
      const page = meetings.hub(id).historyPage(limit, beforeToken, query);
      if (!page) throw new TypeError('invalid_before');
      return { ...page, meeting: meetings.view(room) };
    },
  };
}

module.exports = { createMeetingPages };
