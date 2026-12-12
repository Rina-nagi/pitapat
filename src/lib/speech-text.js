'use strict';

const {
  ON_SCREEN, isBlank, fenceOpen, mayOpenFence, urlOfLine, mayBeUrlLine, firstPipe, cellsOf, isDelimiterRow, mayBeDelimiterRow, endsTable,
} = require('../../kit/reply-blocks.mjs');

const SPEECH = Object.freeze({ firstMin: 4, restMin: 20, inlineCodeMax: 16 });
const LINK = '这个链接';
const LONG_CODE = '这段代码';

const LINE_MARKS = /^\s{0,3}(?:>\s?)*\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)?/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const INLINE = /(`+)([^`]+?)\1(?!`)|!\[([^\]]*)\]\([^)]*\)|\[([^\]]+)\]\([^)]*\)|<(https?:\/\/[^\s>]+)>|(?:https?:\/\/|www\.)[^\s<>()（）「」『』，。、！？；：“”‘’"']+/gu;
const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}‍️⃣]/gu;
const MARKUP = /[*~`#<>[\]\\]/g;
const SPOKEN_END = /[。！？!?；;，,、：:…]$/;
const WORD = /[\p{L}\p{N}]/gu;

const STRONG_END = new Set(['。', '！', '？', '；', '…', '\n']);
const SOFT_END = new Set(['，', '、']);
const ASCII_END = new Set(['.', '!', '?', ';']);
const CLOSER = /[”’」』）)\]】"'*_~]/;
const ABBREVIATIONS = new Set(['eg', 'ie', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'prof', 'inc', 'ltd', 'jr', 'sr', 'st', 'no', 'fig', 'approx', 'cf', 'al']);

function lineAt(raw, index) {
  const start = raw.lastIndexOf('\n', index - 1) + 1;
  const newline = raw.indexOf('\n', index);
  return { start, end: newline < 0 ? raw.length : newline, complete: newline >= 0 };
}

function tableEnd(raw, delimiter, final) {
  let last = delimiter;
  while (last.complete) {
    const row = lineAt(raw, last.end + 1);
    const body = raw.slice(row.start, row.end);
    if (endsTable(body, row.complete || final)) return { end: last.end };
    if (!row.complete && !final) return { growing: true };
    last = row;
  }
  return final ? { end: last.end } : { growing: true };
}

// 一行带竖线，要看下一行是不是分隔行才知道是不是 GFM 表头。
function tableVerdict(raw, line, final) {
  if (!line.complete) return final ? 'prose' : 'wait';
  const next = lineAt(raw, line.end + 1);
  const delimiter = raw.slice(next.start, next.end);
  if (!next.complete && !final) return mayBeDelimiterRow(delimiter) ? 'wait' : 'prose';
  if (!isDelimiterRow(delimiter, cellsOf(raw.slice(line.start, line.end)).length)) return 'prose';
  return tableEnd(raw, next, final);
}

function cleanInline(text) {
  return text.replace(INLINE, (whole, ticks, code, alt, label, auto) => {
    if (ticks) return code.trim().length > SPEECH.inlineCodeMax ? ` ${LONG_CODE} ` : ` ${code.trim()} `;
    if (alt !== undefined) return alt;
    if (label !== undefined) return label;
    if (auto !== undefined) return ` ${LINK} `;
    return ` ${LINK}${/[.,;:!?]+$/.exec(whole)?.[0] ?? ''} `;
  }).replace(EMOJI, '').replace(/<br\s*\/?>/gi, ' ').replace(/(?<!\\)\|/g, ' ')
    .replace(/_/g, ' ').replace(MARKUP, '').replace(/\s+/g, ' ').trim();
}

function spoken(raw, start, end) {
  let words = '';
  for (let at = start; at < end;) {
    const line = lineAt(raw, at), stop = Math.min(line.end, end);
    let body = raw.slice(at, stop);
    if (at === line.start) body = RULE.test(body) ? '' : body.replace(LINE_MARKS, '').replace(/\s#+\s*$/, '');
    const piece = cleanInline(body);
    if (piece && words) words += SPOKEN_END.test(words) ? '' : (/\p{Script=Han}$/u.test(words) ? '，' : ', ');
    words += piece;
    at = stop + 1;
  }
  return words.match(WORD) ? words : '';
}

const wordCount = text => text.match(WORD)?.length ?? 0;

function isAbbreviation(raw, at) {
  const token = /([A-Za-z][A-Za-z.]*)$/.exec(raw.slice(Math.max(0, at - 12), at))?.[1] ?? '';
  return /^[a-z]$/i.test(token) || /^([a-z]\.)+[a-z]$/i.test(token) || ABBREVIATIONS.has(token.replaceAll('.', '').toLowerCase());
}

// 'end'：这里断；'wait'：要看到后面的字才知道；null：不是句末。
function endsAt(raw, at, limit, first, final) {
  const char = raw[at];
  if (STRONG_END.has(char) || (first && SOFT_END.has(char))) return 'end';
  if (!ASCII_END.has(char) && !(first && char === ',')) return null;
  let next = at + 1;
  while (next < limit && CLOSER.test(raw[next])) next++;
  if (next >= limit) return final ? 'end' : 'wait';
  if (!/\s/.test(raw[next])) return null;
  return char === '.' && isAbbreviation(raw, at) ? null : 'end';
}

function skipCode(raw, at, limit, final) {
  const run = /^`+/.exec(raw.slice(at, limit))[0];
  const line = lineAt(raw, at);
  const close = raw.slice(0, Math.min(line.end, limit)).indexOf(run, at + run.length);
  if (close > 0) return close + run.length - 1;
  return line.end < limit || final ? at + run.length - 1 : -1;
}

function nextBoundary(raw, cursor, limit, first, final) {
  const least = first ? SPEECH.firstMin : SPEECH.restMin;
  for (let at = cursor; at < limit; at++) {
    if (raw[at] === '`') {
      at = skipCode(raw, at, limit, final);
      if (at < 0) return -1;
      continue;
    }
    const verdict = endsAt(raw, at, limit, first, final);
    if (verdict === 'wait') return -1;
    if (!verdict) continue;
    let stop = at + 1;
    while (stop < limit && CLOSER.test(raw[stop])) stop++;
    if (wordCount(spoken(raw, cursor, stop)) >= least) return stop;
  }
  return -1;
}

// 吐出去的每一项带它盖住的原文起止（JS 字符串下标），一项接一项、不重不漏。
class SpeechText {
  constructor(emit) {
    this.emit = emit;
    this.raw = '';
    this.cursor = 0;
    this.decided = 0;
    this.spoke = false;
    this.held = null;
    this.settled = -1;
  }

  write(text) {
    this.raw += text;
    this.advance('stream');
  }

  flush() { this.advance('flush'); }

  end() {
    this.advance('end');
    return this.cursor < this.raw.length ? { start: this.cursor, end: this.raw.length } : null;
  }

  advance(mode) {
    while (this.decided < this.raw.length && this.classify(mode) === 'next');
    const final = mode !== 'stream';
    this.speakProse(final);
    if (final || (this.held && spoken(this.raw, this.cursor, this.decided))) this.releaseHeld();
  }

  classify(mode) {
    const line = lineAt(this.raw, this.decided);
    const body = this.raw.slice(line.start, line.end);
    if (this.decided === line.start) {
      const opened = this.lineBlock(line, body, mode);
      if (opened) return opened;
    }
    const pipe = this.settled === line.start ? -1 : firstPipe(body);
    if (pipe >= 0) {
      const table = this.tableAt(line, pipe, mode);
      if (table) return table;
    }
    this.decided = line.complete ? line.end + 1 : line.end;
    return line.complete ? 'next' : 'wait';
  }

  lineBlock(line, body, mode) {
    const final = mode !== 'stream';
    if (!line.complete && !final && (isBlank(body) || mayOpenFence(body) || mayBeUrlLine(body))) return 'wait';
    const close = fenceOpen(body)?.close;
    if (close) return this.codeBlock(line, close, mode);
    if ((line.complete || final) && urlOfLine(body)) return this.block(line.start, line.end);
    return null;
  }

  codeBlock(line, close, mode) {
    for (let at = line.complete ? line.end + 1 : this.raw.length; at < this.raw.length;) {
      const next = lineAt(this.raw, at);
      if ((next.complete || mode !== 'stream') && close.test(this.raw.slice(next.start, next.end))) return this.block(line.start, next.end);
      if (!next.complete) break;
      at = next.end + 1;
    }
    if (mode === 'end') return this.block(line.start, this.raw.length);
    this.speakProse(true, line.start);
    return 'wait';
  }

  tableAt(line, pipe, mode) {
    const verdict = tableVerdict(this.raw, line, mode !== 'stream');
    if (verdict === 'prose') {
      this.settled = line.start;
      return null;
    }
    if (verdict === 'wait') {
      this.decided = line.start + pipe;
      return 'wait';
    }
    if (verdict.growing) {
      this.speakProse(true, line.start);
      this.decided = Math.max(this.cursor, line.start);
      return 'wait';
    }
    return this.block(line.start, verdict.end);
  }

  // 块之前攒着的字先当一句念掉；同一行表头竖线之前还没念的字算进这一块。
  block(lineStart, end) {
    this.speakProse(true, lineStart);
    if (this.held) this.held.end = end;
    else this.held = { start: this.cursor, end };
    this.cursor = end;
    this.decided = this.raw[end] === '\n' ? end + 1 : end;
    return 'next';
  }

  speakProse(force, limit = this.decided) {
    for (let stop; (stop = nextBoundary(this.raw, this.cursor, limit, !this.spoke, force)) >= 0;) this.say(stop);
    if (force && this.cursor < limit) {
      const text = spoken(this.raw, this.cursor, limit);
      if (text) this.say(limit, text);
    }
  }

  say(end, text = spoken(this.raw, this.cursor, end)) {
    this.releaseHeld();
    this.emit({ text, start: this.cursor, end });
    this.cursor = end;
    this.spoke = true;
  }

  releaseHeld() {
    if (!this.held) return;
    this.emit({ text: ON_SCREEN, start: this.held.start, end: this.held.end });
    this.held = null;
    this.spoke = true;
  }
}

module.exports = SpeechText;
module.exports.SPEECH = SPEECH;
module.exports.ON_SCREEN = ON_SCREEN;
