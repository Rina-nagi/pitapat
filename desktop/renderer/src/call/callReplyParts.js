import {
  ON_SCREEN, isBlank, fenceOpen, mayOpenFence, mayCloseFence, urlOfLine, firstPipe, cellsOf, isDelimiterRow, mayBeDelimiterRow, endsTable,
} from '../../../../kit/reply-blocks.mjs';

const INLINE = /(`+)([^`\n]+?)\1(?!`)|\*\*([^*\n]+?)\*\*/g;

function linesOf(text, growing) {
  const lines = [];
  for (let start = 0; start <= text.length;) {
    const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline;
    lines.push({ start, end, open: growing && newline < 0 });
    if (newline < 0) break;
    start = newline + 1;
  }
  return lines;
}

function codeAt(text, lines, index) {
  const open = fenceOpen(text.slice(lines[index].start, lines[index].end));
  if (!open) return null;
  const { mark, close } = open;
  let at = index + 1;
  while (at < lines.length && !close.test(text.slice(lines[at].start, lines[at].end))) at++;
  const closed = at < lines.length, bodyLines = lines.slice(index + 1, closed ? at : lines.length);
  const lastBody = bodyLines.at(-1);
  if (!closed && lastBody?.open && mayCloseFence(text.slice(lastBody.start, lastBody.end), mark)) bodyLines.pop();
  const code = bodyLines.length ? text.slice(bodyLines[0].start, bodyLines.at(-1).end) : '';
  const end = closed ? lines[at].end : Math.max(lines[index].end, bodyLines.at(-1)?.end ?? 0);
  return { part: { kind: 'code', start: lines[index].start, end, lang: open.info.trim().split(/\s+/)[0] || '', code, closed }, next: closed ? at + 1 : lines.length };
}

const bodyOf = (text, line) => text.slice(line.start, line.end);

const shownCells = row => cellsOf(row).map(cell => cell.replaceAll('\\|', '|'));
const fitted = (cells, count) => Array.from({ length: count }, (_, column) => cells[column] ?? '');

function rowsAfter(text, lines, from, count) {
  let at = from;
  while (at < lines.length && !endsTable(bodyOf(text, lines[at]))) at++;
  return { rows: lines.slice(from, at).map(line => fitted(shownCells(bodyOf(text, line)), count)), next: at };
}

// A line with a pipe is a GFM table head only once the next line turns out to be its delimiter row, so while the reply
// still grows the line is held from its pipe on; speech moving past the pipe means the reply settled it as words.
function tableAt(text, lines, index, spokenTo) {
  const line = lines[index], pipe = firstPipe(bodyOf(text, line));
  if (pipe < 0) return null;
  const head = shownCells(bodyOf(text, line)), next = lines[index + 1], following = next && bodyOf(text, next);
  const table = (end, rows, after) => ({ part: { kind: 'table', start: line.start, end, head, rows }, next: after });
  if (next && isDelimiterRow(following, head.length)) {
    const body = rowsAfter(text, lines, index + 2, head.length);
    return table(lines[body.next - 1].end, body.rows, body.next);
  }
  const unsettled = line.open || (next?.open && mayBeDelimiterRow(following));
  if (!unsettled || spokenTo > line.start + pipe) return null;
  if (following) return table(next.end, [], index + 2);
  return { held: { start: line.start, end: line.start + pipe, open: true }, next: lines.length };
}

function urlAt(text, lines, index) {
  const url = urlOfLine(text.slice(lines[index].start, lines[index].end));
  return url && { part: { kind: 'url', start: lines[index].start, end: lines[index].end, url }, next: index + 1 };
}

function inlineSpans(text, start, end) {
  const spans = [];
  let plain = start;
  for (const match of text.slice(start, end).matchAll(INLINE)) {
    const from = start + match.index, to = from + match[0].length, marker = match[1]?.length ?? 2;
    if (from > plain) spans.push({ kind: 'plain', start: plain, end: from, from: plain, to: from });
    spans.push({ kind: match[1] ? 'code' : 'strong', start: from, end: to, from: from + marker, to: to - marker });
    plain = to;
  }
  if (end > plain) spans.push({ kind: 'plain', start: plain, end, from: plain, to: end });
  return spans;
}

function proseOf(text, lines) {
  const kept = lines.filter(line => !(line.open && mayOpenFence(text.slice(line.start, line.end))));
  const first = kept.findIndex(line => !isBlank(text.slice(line.start, line.end)));
  if (first < 0) return null;
  const last = kept.findLastIndex(line => !isBlank(text.slice(line.start, line.end)));
  const start = kept[first].start, end = kept[last].end;
  return { kind: 'text', start, end, spans: inlineSpans(text, start, end) };
}

// A reply that was cut off, stopped, failed or is not being spoken will not grow, so nothing in it waits for more text.
export const growingReply = turn => Number.isInteger(turn.spokenTo) && !turn.interrupted && !turn.stopped && !turn.error;

export function replyParts(text, spokenTo, growing) {
  const lines = linesOf(text, growing), parts = [];
  let index = 0, prose = [];
  const flush = () => { const part = proseOf(text, prose); if (part) parts.push(part); prose = []; };
  while (index < lines.length) {
    const block = codeAt(text, lines, index) ?? tableAt(text, lines, index, spokenTo) ?? urlAt(text, lines, index);
    if (!block) { prose.push(lines[index++]); continue; }
    if (block.held) { prose.push(block.held); break; }
    flush();
    parts.push(block.part);
    index = block.next;
  }
  flush();
  return parts;
}

// A block is said as one sentence ending at its end, so a position inside a block (words said before a table head
// was known to be one) has not reached the block yet.
export function spokenAt(parts, spokenTo) {
  if (!Number.isInteger(spokenTo)) return null;
  const inside = parts.find(part => part.kind !== 'text' && part.start < spokenTo && spokenTo < part.end);
  return inside ? inside.start : Math.max(0, spokenTo);
}

function captionPieces(text, parts) {
  const pieces = [];
  let previous = null;
  for (const part of parts) {
    const card = part.kind !== 'text';
    if (card && previous && previous.kind !== 'text') { pieces.at(-1).to = part.end; previous = part; continue; }
    if (previous) pieces.push({ from: previous.end, to: part.start, shown: text.slice(previous.end, part.start), exact: true });
    if (card) pieces.push({ from: part.start, to: part.end, shown: ON_SCREEN, exact: false });
    else for (const span of part.spans) pieces.push(...spanPieces(text, span));
    previous = part;
  }
  return pieces;
}

function spanPieces(text, span) {
  const inner = { from: span.from, to: span.to, shown: text.slice(span.from, span.to), exact: true };
  if (span.kind === 'plain') return [inner];
  return [{ from: span.start, to: span.from, shown: '', exact: false }, inner, { from: span.to, to: span.end, shown: '', exact: false }];
}

export function replyCaption(turn) {
  const { text, spokenTo } = turn, parts = replyParts(text, spokenTo, growingReply(turn)), pieces = captionPieces(text, parts), at = spokenAt(parts, spokenTo);
  let shown = '', spoken = at == null ? null : 0;
  for (const piece of pieces) {
    if (at != null && at > piece.from) spoken += at >= piece.to || !piece.exact ? piece.shown.length : at - piece.from;
    shown += piece.shown;
  }
  return { text: shown, spokenTo: spoken };
}
