// order-detail-view.js — 工单详情回给鼠的样子：since 只挑新留言，旧的交审、退回、通过收起。
//
// 为了减少上下文占用，流转说明只保留最近一条全文：
// 三种流转各只有最新一条放全文，更早的留头一行加一句提示，要看全文带 full=1。

const { encodeCursor, decodeCursor } = require('./list-page');
const { parseOrderFlow } = require('./delivery-flow');

const FOLDED_HINT = '（旧版，加 full=1 看全文）';
const HEAD_MAX = 120;
const PAGE = 50;

function reviewKind(item) {
  if (!item) return null;
  if (item.status === 'submitted') return 'submitted';
  if (item.status === 'rejected') return 'rejected';
  return item.from === 'auditing' && item.status === 'accepted' ? 'passed' : null;
}

function headLine(comment) {
  const first = comment.split('\n').find((line) => line.trim()) || '';
  const trimmed = first.trim();
  return trimmed.length > HEAD_MAX ? `${trimmed.slice(0, HEAD_MAX)}…` : trimmed;
}

function foldEntry(item) {
  const head = headLine(item.comment);
  // 本来一行、没截的不收：头一行和整段去两头空白一样就原样给。
  if (head === item.comment.trim()) return item;
  return { ...item, comment: `${head}${FOLDED_HINT}` };
}

function foldTimeline(timeline, full) {
  if (full) return timeline;
  const newest = new Map();
  timeline.forEach((item, index) => {
    const kind = reviewKind(item);
    if (kind) newest.set(kind, index);
  });
  return timeline.map((item, index) => {
    const kind = reviewKind(item);
    if (!kind || newest.get(kind) === index || typeof item.comment !== 'string') return item;
    return foldEntry(item);
  });
}

function sinceOf(raw) {
  if (raw === undefined) return { since: undefined };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return { error: 'since 要是非负整数（留言号 agent_logs.id）' };
  return { since: Number(raw) };
}

function validBefore(kind, before) {
  if (kind !== 'logs') return Number.isInteger(before) && before >= 0;
  return Boolean(before) && typeof before === 'object' && !Array.isArray(before)
    && typeof before.ts === 'string' && Number.isInteger(before.id);
}

function cursorOf(raw, kind, orderId) {
  if (raw === undefined) return { cursor: null };
  const cursor = decodeCursor(raw);
  const valid = cursor && typeof cursor === 'object' && !Array.isArray(cursor)
    && cursor.order === orderId && cursor.kind === kind
    && validBefore(kind, cursor.before);
  return valid ? { cursor } : { error: { code: 'invalid_cursor' } };
}

function olderThan(log, before) {
  if (log.ts !== before.ts) return log.ts < before.ts;
  return Number(log?.id) < before.id;
}

function logsPage(logs, since, cursor, orderId) {
  if (since !== undefined) {
    const fresh = logs.filter((log) => Number(log?.id) > since);
    return { logs: fresh, logs_count: fresh.length, logs_cursor: null };
  }
  const older = cursor ? logs.filter((log) => olderThan(log, cursor.before)) : logs;
  const page = older.slice(-PAGE);
  return {
    logs: page,
    logs_count: logs.length,
    logs_cursor: older.length > PAGE
      ? encodeCursor({ order: orderId, kind: 'logs', before: { ts: page[0].ts, id: Number(page[0].id) } })
      : null,
  };
}

function timelinePage(timeline, cursor, orderId) {
  const end = Math.min(cursor ? cursor.before : timeline.length, timeline.length);
  const start = Math.max(0, end - PAGE);
  return {
    timeline: timeline.slice(start, end),
    timeline_count: timeline.length,
    timeline_cursor: start > 0 ? encodeCursor({ order: orderId, kind: 'timeline', before: start }) : null,
  };
}

function orderDetailView(timeline, logs, query = {}, orderId, deliveryFlow = null) {
  const since = sinceOf(query.since);
  if (since.error) return { error: { error: since.error } };
  if (since.since !== undefined && query.logs_cursor !== undefined) {
    return { error: { error: 'since 和 logs_cursor 只能带一个' } };
  }
  const logCursor = cursorOf(query.logs_cursor, 'logs', orderId);
  if (logCursor.error) return logCursor;
  const lineCursor = cursorOf(query.timeline_cursor, 'timeline', orderId);
  if (lineCursor.error) return lineCursor;
  const folded = foldTimeline(timeline, query.full === '1');
  return {
    delivery_flow: parseOrderFlow(deliveryFlow),
    ...timelinePage(folded, lineCursor.cursor, orderId),
    ...logsPage(logs, since.since, logCursor.cursor, orderId),
  };
}

module.exports = { orderDetailView };