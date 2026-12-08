'use strict';

const TEXT_FIELDS = ['title', 'focus', 'type', 'happenedAt', 'quote'];
const WORD_FIELDS = ['triggers', 'aliases'];
const LABELS = { title: '标题', focus: '焦点', type: '类型', happenedAt: '发生时间', quote: '原话', triggers: '触发词', aliases: '别名' };

function unknown() {
  return Object.assign(new Error('认不出这份文件，酒馆世界书请到「酒馆世界书」那档。'), { code: 'unknown_format' });
}

function entryOf(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { reason: 'not_object' };
  if (typeof row.content !== 'string' || !row.content.trim()) return { reason: 'content_required' };
  const item = { content: row.content };
  for (const field of TEXT_FIELDS) {
    if (row[field] === undefined || row[field] === null) continue;
    if (typeof row[field] !== 'string') return { reason: 'invalid_field', detail: `「${LABELS[field]}」要是文本。` };
    item[field] = row[field];
  }
  for (const field of WORD_FIELDS) {
    if (row[field] === undefined) continue;
    if (!Array.isArray(row[field]) || row[field].some(word => typeof word !== 'string')) {
      return { reason: 'invalid_field', detail: `「${LABELS[field]}」要是文本列表。` };
    }
    item[field] = [...row[field]];
  }
  return { item };
}

function arrayLines(source) {
  const lines = [];
  let depth = 0, line = 1, quoted = false, escaped = false, next = false;
  for (const char of source) {
    if (char === '\n') line += 1;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (depth === 1 && next && !/\s/.test(char) && char !== ']') { lines.push(line); next = false; }
    if (char === '"') quoted = true;
    else if (char === '[' || char === '{') { depth += 1; if (depth === 1) next = true; }
    else if (char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 1) next = true;
  }
  return lines;
}

function parseMemoryEntries(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const items = [], indexes = [], skipped = [];
  const add = (row, line) => {
    const parsed = entryOf(row);
    if (parsed.item) { items.push(parsed.item); indexes.push(line); }
    else skipped.push({ line, ...parsed });
  };
  let whole;
  try { whole = JSON.parse(source); } catch {}
  if (Array.isArray(whole)) {
    const lines = arrayLines(source);
    whole.forEach((row, index) => add(row, lines[index]));
  } else {
    if (whole && !whole.content && (whole.entries || whole.character_book || whole.data?.character_book)) throw unknown();
    let objectLines = 0;
    source.split(/\r?\n/).forEach((line, index) => {
      if (!line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch { skipped.push({ line: index + 1, reason: 'invalid_json' }); return; }
      if (row && typeof row === 'object' && !Array.isArray(row)) objectLines += 1;
      add(row, index + 1);
    });
    if (!objectLines) throw unknown();
  }
  return { items, indexes, skipped };
}

module.exports = parseMemoryEntries;
