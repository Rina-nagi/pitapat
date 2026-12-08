import messageCopyText from './messageCopyText.js';
import mainWindowFlow, { liveRoundMessage } from './mainWindowFlow.js';
import backgroundTaskGroups from './backgroundTaskGroups.js';

const timestamp = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const itemTimestamp = item => timestamp(item?.type === 'flow' ? item.ts : item?.startedAt);
const cutOrder = (left, right) => left.at - right.at || left.index - right.index;

function turnRange(message, index, conversation) {
  const items = message?.turn?.items;
  if (!Array.isArray(items) || message.timelineSegment) return null;
  const startedAt = timestamp(message.turn.startedAt || message.date);
  if (startedAt === null) return null;
  const itemTimes = items.map(itemTimestamp).filter(value => value !== null);
  const maxItemTime = itemTimes.length ? Math.max(...itemTimes) : null;
  const endedAt = maxItemTime !== null && maxItemTime >= startedAt ? maxItemTime : null;
  return endedAt !== null || conversation ? { index, message, items, startedAt, endedAt } : null;
}

function segmentTurn(turn, rows) {
  const byCut = new Map();
  for (const row of rows.sort(cutOrder)) {
    const group = byCut.get(row.cut) || [];
    group.push(row.message);
    byCut.set(row.cut, group);
  }
  const pieces = [], items = turn.items;
  let from = 0;
  for (let at = 0; at <= items.length; at++) {
    const incoming = byCut.get(at);
    if (!incoming) continue;
    if (at > from) pieces.push({ items: items.slice(from, at) });
    pieces.push(...incoming.map(message => ({ message })));
    from = at;
  }
  if (from < items.length) pieces.push({ items: items.slice(from) });
  const count = pieces.filter(piece => piece.items).length;
  let segment = 0;
  return pieces.map(piece => {
    if (piece.message) return piece.message;
    const index = segment++, final = index === count - 1;
    return {
      ...turn.message,
      id: `${turn.message.id}:timeline:${index}`,
      attachments: final ? turn.message.attachments : [],
      timelineSegment: { sourceId: turn.message.id, index, count, continuation: index > 0, final, ...(final ? { copyText: messageCopyText(turn.message) } : {}) },
      turn: { ...turn.message.turn, items: piece.items },
    };
  });
}

function turnEnd(turn, live) {
  const { durationMs } = turn.message.turn;
  const recordedEnd = Number.isFinite(durationMs) && durationMs > 0 ? turn.startedAt + durationMs : turn.endedAt;
  return turn.message.phase === 'streaming' && turn.message.id === live ? Infinity : Math.max(recordedEnd ?? -Infinity, turn.endedAt ?? -Infinity);
}

function backgroundCut(turn, at, live) {
  if (at < turn.startedAt || at > turnEnd(turn, live)) return -1;
  const cut = turn.items.findIndex(item => (itemTimestamp(item) ?? -Infinity) >= at);
  return cut < 0 ? turn.items.length : cut;
}

const isBackgroundAction = message => ['started', 'finished'].includes(message?.backgroundTask?.action);

function assignTailSeparators(turns, assigned, trailing, moved) {
  const tails = turns.flatMap(turn => {
    const cut = turn.items.length;
    const last = assigned.get(turn.index)?.filter(row => row.cut === cut && isBackgroundAction(row.message)).sort(cutOrder).at(-1);
    return last ? [{ turn, cut, last }] : [];
  }).sort((left, right) => right.turn.startedAt - left.turn.startedAt);
  for (const row of trailing) {
    const target = tails.find(({ turn, last }) => row.at >= (turn.endedAt ?? turn.startedAt) && cutOrder(row, last) < 0);
    if (!target) continue;
    assigned.get(target.turn.index).push({ ...row, cut: target.cut });
    moved.add(row.index);
  }
}

function appendRow(groups, index, row) {
  const rows = groups.get(index) || [];
  rows.push(row);
  groups.set(index, rows);
}

function assignRecordedRows(source, turns, { assigned, moved }) {
  const openers = new Map(), turnById = new Map(turns.map(turn => [turn.message.turn.id, turn]));
  source.forEach((message, index) => {
    if (!message?.executionTurnId || message.turn || message.timelineSegment || message.backgroundPlacement === 'standalone') return;
    const owner = turnById.get(message.executionTurnId);
    if (!owner) return;
    const at = timestamp(message.date) ?? owner.startedAt;
    const cut = at < owner.startedAt ? 0 : itemCut(owner, message, at, index);
    if (message.backgroundPlacement === 'opener' || (!message.backgroundPlacement && (cut === 0 || !owner.items.length))) appendRow(openers, owner.index, { message, index, at });
    else appendRow(assigned, owner.index, { message, index, at, cut: cut < 0 ? owner.items.length : cut });
    moved.add(index);
  });
  return openers;
}

function assignTimelineRows(source, turns, conversation, live) {
  const assigned = new Map(), moved = new Set(), trailing = [];
  for (let index = 0; index < source.length; index++) {
    const message = source[index];
    if (message?.turn || message?.timelineSegment || (conversation && (message?.executionTurnId || message?.backgroundPlacement))) continue;
    const at = timestamp(message?.date);
    if (at === null) continue;
    const background = conversation && isBackgroundAction(message);
    let target = null;
    for (const turn of turns) {
      const cut = background ? backgroundCut(turn, at, live) : timelineCut(turn, message, at, index);
      if (cut < 0) continue;
      if (!target || turn.startedAt > target.turn.startedAt) target = { turn, cut };
    }
    if (!target) {
      if (conversation && !background) trailing.push({ message, index, at });
      continue;
    }
    appendRow(assigned, target.turn.index, { message, index, at, cut: target.cut });
    moved.add(index);
  }
  if (trailing.length) assignTailSeparators(turns, assigned, trailing, moved);
  return { assigned, moved };
}

function timelineCut(turn, message, at, index) {
  if (turn.endedAt === null || at < turn.startedAt || at > turn.endedAt) return -1;
  return itemCut(turn, message, at, index);
}

function itemCut(turn, message, at, index) {
  return turn.items.findIndex(item => {
    const itemAt = itemTimestamp(item);
    return itemAt !== null && (message.washResult && index > turn.index ? itemAt > at : itemAt >= at);
  });
}

function backgroundItem(message) {
  return { id: message.id, type: 'background-action', events: message.backgroundTaskGroup || [message.backgroundTask] };
}

function foldBackgroundActions(turn, rows) {
  const items = [], inserts = new Map(), separators = [];
  for (const row of rows.sort((left, right) => left.cut - right.cut || cutOrder(left, right))) {
    const at = inserts.get(row.cut) || [];
    at.push(row);
    inserts.set(row.cut, at);
  }
  for (let cut = 0; cut <= turn.items.length; cut++) {
    let actions = [];
    const flush = () => {
      items.push(...backgroundTaskGroups(actions).map(backgroundItem));
      actions = [];
    };
    for (const row of inserts.get(cut) || []) {
      if (isBackgroundAction(row.message)) actions.push(row.message);
      else { flush(); separators.push({ ...row, cut: items.length }); }
    }
    flush();
    if (cut < turn.items.length) items.push(turn.items[cut]);
  }
  return { turn: { ...turn, items }, rows: separators };
}

function projectTurn(turn, rows, conversation, laterRows) {
  const folded = conversation && rows.some(row => isBackgroundAction(row.message)) ? foldBackgroundActions(turn, rows) : { turn, rows };
  const whole = { ...turn.message, turn: { ...turn.message.turn, items: folded.turn.items } };
  if (turn.message.mainWindowReply) return [...[...folded.rows, ...laterRows].sort(cutOrder).map(row => row.message), whole];
  return folded.rows.length ? segmentTurn(folded.turn, folded.rows) : [whole];
}

function laterRowsInTurn(source, turnAt, turn, moved, live) {
  const rows = [], end = turnEnd(turn, live);
  for (let index = turn.index + 1; index < source.length && !turnAt.has(index); index++) {
    const at = timestamp(source[index]?.date);
    if (moved.has(index) || at === null || at < turn.startedAt || at > end) continue;
    rows.push({ message: source[index], index, at });
    moved.add(index);
  }
  return rows;
}

function projectTimeline(messages, mainWindowNames, conversation, active) {
  const input = Array.isArray(messages) ? messages : [];
  const source = mainWindowNames ? mainWindowFlow(input, mainWindowNames)
    : conversation ? input : input.filter(message => message?.delivery !== 'background' || message.savedKey);
  const turns = source.map((message, index) => turnRange(message, index, conversation)).filter(Boolean);
  const live = liveRoundMessage(source, active)?.id;
  const placements = assignTimelineRows(source, turns, conversation, live);
  const openers = conversation ? assignRecordedRows(source, turns, placements) : new Map();
  const { assigned, moved } = placements;
  const result = [], turnAt = new Map(turns.map(turn => [turn.index, turn]));
  for (let index = 0; index < source.length; index++) {
    if (moved.has(index)) continue;
    const turn = turnAt.get(index), rows = assigned.get(index) || [];
    const laterRows = turn?.message.mainWindowReply ? laterRowsInTurn(source, turnAt, turn, moved, live) : [];
    for (const { message } of (openers.get(index) || []).sort(cutOrder)) result.push(message);
    if (rows.length || laterRows.length) result.push(...projectTurn(turn, rows, conversation, laterRows));
    else result.push(source[index]);
  }
  return result;
}

export default function messageTimeline(messages, mainWindowNames) {
  return projectTimeline(messages, mainWindowNames, false);
}

export function conversationMessageTimeline(messages, mainWindowNames, active) {
  return projectTimeline(messages, mainWindowNames, true, active);
}
