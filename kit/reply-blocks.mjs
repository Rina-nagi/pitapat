// Speech and the call's reply bubble must cut one reply into the same blocks (a sentence said for a block has to
// cover exactly the card shown for it), so both read these rules and keep only their own walk over the text.

export const ON_SCREEN = '发在屏幕上了';

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const URL_LINE = /^\s*<?(https?:\/\/[^\s<>]+)>?\s*$/;
const DELIMITER_CELL = /^:?-+:?$/;
const MAY_DELIMIT = /^[\s|:-]*$/;
const BLOCK_START = /^ {0,3}(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d{1,9}[.)]\s)/;
const BLANK = /^\s*$/;

export const isBlank = body => BLANK.test(body);

// CommonMark: a backtick fence whose info string holds a backtick is inline code, not a fence.
export function fenceOpen(body) {
  const open = FENCE.exec(body);
  if (!open || (open[1][0] === '`' && open[2].includes('`'))) return null;
  const mark = open[1];
  return { mark, info: open[2], close: new RegExp(`^ {0,3}\\${mark[0]}{${mark.length},}\\s*$`) };
}

// A reply's last, still-growing line of only fence characters may yet become an opening or a closing fence.
export const mayOpenFence = body => /^ {0,3}(`{1,2}|~{1,2})$/.test(body);
export const mayCloseFence = (body, mark) => new RegExp(`^ {0,3}\\${mark[0]}+$`).test(body);

export const urlOfLine = body => URL_LINE.exec(body)?.[1] ?? null;

export function mayBeUrlLine(body) {
  const text = body.replace(/^\s*<?/, '');
  return text !== '' && ('https://'.startsWith(text) || 'http://'.startsWith(text) || /^https?:\/\/[^\s<>]*>?$/.test(text));
}

export function firstPipe(body) {
  for (let at = 0; at < body.length; at++) {
    if (body[at] === '\\') { at++; continue; }
    if (body[at] === '|') return at;
    if (body[at] !== '`') continue;
    const run = /^`+/.exec(body.slice(at))[0], close = body.indexOf(run, at + run.length);
    if (close > 0 && body[close + run.length] !== '`') at = close + run.length - 1;
    else at += run.length - 1;
  }
  return -1;
}

// Escaped pipes stay escaped in the cells; only a display turns `\|` back into `|`.
export function cellsOf(row) {
  const body = row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return body.split(/(?<!\\)\|/).map(cell => cell.trim());
}

export function isDelimiterRow(body, count) {
  const cells = cellsOf(body);
  return cells.length === count && cells.every(cell => DELIMITER_CELL.test(cell));
}

export const mayBeDelimiterRow = body => MAY_DELIMIT.test(body);

// A blank line ends a table only once it is known to stay blank (the line is finished, or the reply is).
export const endsTable = (body, lineDone = true) => (lineDone && BLANK.test(body)) || FENCE.test(body) || BLOCK_START.test(body);
