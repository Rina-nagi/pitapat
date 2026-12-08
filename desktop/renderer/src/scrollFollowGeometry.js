import { Component, useRef } from 'react';

export class ChatScrollCommit extends Component {
  getSnapshotBeforeUpdate() { return this.props.capture?.() ?? null; }
  componentDidUpdate(_props, _state, apply) { apply?.(); }
  render() { return this.props.children; }
}

export function maxScrollTop(node) {
  return Math.max(0, node.scrollHeight - node.clientHeight);
}

export function isScrollInBounds(node) {
  const max = maxScrollTop(node);
  return node.scrollTop >= 0 && node.scrollTop <= max + 1;
}

export function isAtBottom(node, tolerance = 1) {
  return maxScrollTop(node) - node.scrollTop <= tolerance;
}

export const segmentIndexOf = message => message?.timelineSegment?.index ?? 0;

export function findAnchor(messages, rowIdOf, id, seg) {
  const candidates = [];
  for (const message of messages) {
    if (rowIdOf(message) === id) candidates.push(message);
  }
  if (!candidates.length) return null;
  const target = seg ?? 0;
  return candidates.find(message => segmentIndexOf(message) === target)
    ?? candidates[Math.min(target, candidates.length - 1)];
}

function firstVisibleIndex(rows, top) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (rows[middle].getBoundingClientRect().bottom <= top) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

function captureRowAnchor(row, top, bottom) {
  const anchor = { row, offset: row.getBoundingClientRect().top - top };
  const sourceId = row.getAttribute('data-chat-source-id');
  const id = row.getAttribute('data-chat-message-id');
  if (sourceId === null && id === null) return anchor;
  const contents = row.querySelectorAll('[data-turn-item]');
  const content = contents[firstVisibleIndex(contents, top)];
  return {
    ...anchor,
    sourceId,
    id,
    content: content && content.getBoundingClientRect().top < bottom
      ? { row: content, id: content.getAttribute('data-turn-item'), offset: content.getBoundingClientRect().top - top }
      : null,
  };
}

export function visibleRows(node, selector) {
  const top = node.getBoundingClientRect().top;
  const bottom = top + node.clientHeight;
  const rows = node.querySelectorAll(selector);
  const visible = [];
  for (let index = firstVisibleIndex(rows, top); index < rows.length; index++) {
    const row = rows[index];
    const rect = row.getBoundingClientRect();
    if (rect.top >= bottom) break;
    if (rect.bottom > top) visible.push(captureRowAnchor(row, top, bottom));
  }
  return visible;
}

export function topVisibleMessage(node, messages, domIdOf) {
  const top = node.getBoundingClientRect().top;
  for (const el of node.querySelectorAll('[data-chat-message-id]')) {
    if (el.getBoundingClientRect().bottom <= top + 1) continue;
    const domId = el.getAttribute('data-chat-message-id');
    const message = messages.find(item => String(domIdOf(item)) === domId);
    if (message) return { message, el };
  }
  return null;
}

export function visibleMessageIds(node, messages, domIdOf, rowIdOf) {
  const top = node.getBoundingClientRect().top;
  const bottom = top + node.clientHeight;
  const ids = [];
  for (const el of node.querySelectorAll('[data-chat-message-id]')) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= top || rect.top >= bottom) continue;
    const message = messages.find(item => String(domIdOf(item)) === el.getAttribute('data-chat-message-id'));
    const id = message ? rowIdOf(message) : null;
    if (id != null) ids.push(id);
  }
  return ids;
}

export function restoreRow(node, row, offset) {
  const delta = row.getBoundingClientRect().top - node.getBoundingClientRect().top - offset;
  if (Math.abs(delta) > 0.5) {
    node.scrollTop += delta;
    return node.scrollTop;
  }
  return null;
}

function findTurnContent(candidates, contentId) {
  for (const candidate of candidates) {
    const items = candidate.querySelectorAll('[data-turn-item]');
    for (const item of items) {
      if (item.getAttribute('data-turn-item') === contentId) return item;
    }
  }
  return null;
}

function currentRowAnchor(node, saved) {
  if (saved.content && node.contains(saved.content.row)) return saved.content;
  if (!saved.content && node.contains(saved.row)) return saved;
  const candidates = saved.sourceId == null
    ? []
    : [...node.querySelectorAll('[data-chat-source-id]')].filter(row => row.getAttribute('data-chat-source-id') === saved.sourceId);
  if (saved.content) {
    const content = findTurnContent(candidates, saved.content.id);
    if (content) return { row: content, offset: saved.content.offset };
  }
  if (node.contains(saved.row)) return saved;
  const bySource = candidates.find(candidate => candidate.getAttribute('data-chat-message-id') === saved.id) ?? candidates[0];
  if (bySource) return { row: bySource, offset: saved.offset };
  if (saved.id != null) {
    const byId = [...node.querySelectorAll('[data-chat-message-id]')].find(row => row.getAttribute('data-chat-message-id') === saved.id);
    if (byId) return { row: byId, offset: saved.offset };
  }
  return null;
}

export function resolveVisibleAnchor(node, rows) {
  for (const saved of rows) {
    const anchor = currentRowAnchor(node, saved);
    if (anchor) return anchor;
  }
  return null;
}

export function restoreVisibleRows(node, rows, resetOnAnchorLoss = false) {
  const anchor = resolveVisibleAnchor(node, rows);
  if (anchor) return restoreRow(node, anchor.row, anchor.offset);
  if (resetOnAnchorLoss && rows.length && node.scrollTop !== 0) {
    node.scrollTop = 0;
    return 0;
  }
  return null;
}

function sizeReadingTail(node, target, previousRoom) {
  const viewport = node.clientHeight;
  const measured = node.scrollHeight;
  let content = measured - previousRoom;
  if (target > 0 && measured === viewport) {
    node.style.paddingBlockEnd = `${viewport}px`;
    content = node.scrollHeight - viewport;
  }
  const needed = target > 0 ? Math.max(0, Math.ceil(target + viewport - content)) : 0;
  node.style.paddingBlockEnd = needed ? `${needed}px` : '';
  return needed;
}

export function useOutputReadingTail(resetOnAnchorLoss = false) {
  const tail = useRef({ prepending: false, room: 0 }).current;
  const clear = node => {
    if (tail.room && node) node.style.paddingBlockEnd = '';
    tail.room = 0;
    tail.prepending = false;
  };
  const restoreRows = (node, rows) => {
    if (!tail.prepending && !tail.room) return restoreVisibleRows(node, rows, resetOnAnchorLoss);
    const before = node.scrollTop;
    const anchor = resolveVisibleAnchor(node, rows);
    const target = anchor ? before + anchor.row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset : 0;
    tail.room = sizeReadingTail(node, target, tail.room);
    tail.prepending = false;
    restoreVisibleRows(node, rows, resetOnAnchorLoss);
    return before !== node.scrollTop ? node.scrollTop : null;
  };
  return { clear, restoreRows, hasRoom: () => tail.room > 0, preservePrepend: () => { tail.prepending = true; } };
}

const OUTPUT_ROWS = '[data-message-id]';
const outputRowId = row => row.getAttribute('data-message-id');

export function restoreOutputPosition(node, position) {
  if (position.following === false) {
    const rows = new Map([...node.querySelectorAll(OUTPUT_ROWS)].map(row => [outputRowId(row), row]));
    const anchor = (position.rows || []).find(({ id }) => rows.has(id));
    if (anchor) restoreRow(node, rows.get(anchor.id), anchor.offset);
    else if (typeof position.top === 'number') node.scrollTop = position.top;
  }
  node.scrollLeft = position.left ?? 0;
}

export function saveOutputPosition(node, position, following) {
  const rows = following ? [] : visibleRows(node, OUTPUT_ROWS).map(({ row, offset }) => ({ id: outputRowId(row), offset }));
  Object.assign(position, { top: node.scrollTop, left: node.scrollLeft, following, rows });
}
