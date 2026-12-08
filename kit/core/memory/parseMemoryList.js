'use strict';

// 旧小机照提示词列出来的清单，一行一条：日期、[类型]、正文、「原话」、#标签、⟨触发词⟩。
// 只认三种行首记号，别的行跳过并计数；返回 { items, skipped }，写不写由 memory-library 判。

const MARKERS = ['- ', '* ', '・'];
const DATE = /^(\d{4})(?:([-/.])(\d{1,2})(?:\2(\d{1,2}))?)?(?=\s|$)/;
const TYPE = /^\s*\[([^\]]*)\]/;
const TAG = /(?:^|\s)#(\S+)/g;
const ANGLE = /⟨([^⟨⟩]*)⟩|〈([^〈〉]*)〉/g;
const QUOTE = /「([^」]*)」/g;
const SPLIT = /[、,，]/;

const cleanup = (value) => (value === undefined ? '' : String(value).trim());
const squeeze = (value) => value.replace(/\s{2,}/g, ' ');
const words = (value) => cleanup(value).split(SPLIT).map(cleanup).filter(Boolean);

// 只剥字段、不碰引文：「」那一段由调用方切走，两边各剥各的。右边补一个占位字符，
// 免得紧贴 」 的 # 被当成行首标签。
function withoutFields(text) {
  const tags = [...text.matchAll(TAG)].map((match) => match[1]);
  const angles = [...text.matchAll(ANGLE)].map((match) => (match[1] !== undefined ? match[1] : match[2]));
  const cleaned = text.replace(TAG, ' ').replace(ANGLE, ' ');
  return { cleaned, tags, angles };
}

// 「」整对落在切字段认的一组 ⟨⟩ 或一个 #标签里，是触发词、标签自己的字，不是原话。标签没有收尾记号，「」可以收在它最末。
function insideField(quote, angles, tags) {
  const end = quote.index + quote[0].length;
  return angles.some((match) => quote.index > match.index && end < match.index + match[0].length)
    || tags.some((match) => quote.index > match.index && end <= match.index + match[0].length);
}

function parseLine(line) {
  const item = { triggers: [] };
  // 原话照格式写在正文后面；正文里也会有「」（取的名字、引的一句），所以取正文里最后一对。
  const angleSpans = [...line.matchAll(ANGLE)];
  const tagSpans = [...line.matchAll(TAG)];
  const quote = [...line.matchAll(QUOTE)].filter((match) => !insideField(match, angleSpans, tagSpans)).pop();
  let before = quote ? line.slice(0, quote.index) : line;

  const date = DATE.exec(before);
  if (date) {
    item.happenedAt = [date[1], date[3], date[4]].filter((part) => part !== undefined).join('-');
    before = before.slice(date[0].length);
  }

  const type = TYPE.exec(before);
  if (type) {
    const value = cleanup(type[1]);
    if (value) item.type = value;
    before = before.slice(type[0].length);
  }

  const head = withoutFields(before);
  let tail = { cleaned: '', tags: [], angles: [] };
  if (quote) {
    tail = withoutFields(`x${line.slice(quote.index + quote[0].length)}`);
    tail.cleaned = tail.cleaned.slice(1);
  }

  const tags = [...head.tags, ...tail.tags];
  if (tags.length) item.focus = tags[0];
  item.triggers = [...head.angles, ...tail.angles].flatMap(words);

  const quoted = quote ? cleanup(quote[1]) : '';
  if (quoted) item.quote = quoted;
  // 只压引文外的间隔；「」里的一字一词照原文留着。
  item.content = `${squeeze(head.cleaned)}${quote ? quote[0] : ''}${squeeze(tail.cleaned)}`.trim();
  return item;
}

function parseMemoryList(text) {
  const items = [];
  const indexes = [];
  const skipped = [];
  String(text === undefined || text === null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    const marker = MARKERS.find((candidate) => line.startsWith(candidate));
    if (!marker) {
      skipped.push({ line: index + 1, reason: 'not_item' });
      return;
    }
    items.push(parseLine(line.slice(marker.length)));
    indexes.push(index + 1);
  });
  return { items, indexes, skipped };
}

module.exports = parseMemoryList;