'use strict';

const path = require('node:path');
const { summaryBeforeDetails } = require('./handoff-file');

// 每种产物的节名表：节名一个字都不改，缺一节或顺序不对就算没写成。
const SECTION_TABLES = Object.freeze({
  'work-sections': Object.freeze([
    '## 正在做',
    '## 不属于哪件事的话',
    '## 手上还有',
    '## 想到但没深入的',
  ]),
});
const THREAD_LIST_LIMIT = 8000;

function withoutFrontmatter(text) {
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---\n', 4);
  return end === -1 ? text : text.slice(end + 5);
}

function compactDetails(fsImpl, compactFiles) {
  const file = compactFiles?.[0]?.file;
  if (!file) return '';
  try {
    const content = fsImpl.readFileSync(file, 'utf8');
    const heading = content.split('\n').findIndex(line => line.replace(/\r$/, '') === '## 手上的事·详情');
    return heading === -1 ? '' : content.split('\n').slice(heading).join('\n').trimEnd();
  } catch {
    return '';
  }
}

function oneLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim() || '未写';
}

function threadLine(row) {
  const goalHead = String(row?.goal_head || '').replace(/\s+/g, ' ').trim();
  const fullGoal = goalHead || String(row?.goal || '').replace(/\s+/g, ' ').trim();
  const goal = [...fullGoal].slice(0, 60).join('');
  const line = `- ${oneLine(row?.name)} · 主人 ${oneLine(row?.owner)}`;
  return goal ? `${line} · 目标 ${goal}` : line;
}

function threadSection(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const heading = '## 现在还开着的线（App 拉的）';
  const lines = rows.filter(row => !['done', '完成'].includes(row?.status)).map(threadLine);
  if (!lines.length) return '';
  const all = [heading, ...lines].join('\n');
  if (all.length <= THREAD_LIST_LIMIT) return all;
  const shown = [];
  for (const line of lines) {
    const remaining = lines.length - shown.length - 1;
    const footer = `还有 ${remaining} 条没列，用 thread_list。`;
    if ([heading, ...shown, line, footer].join('\n').length > THREAD_LIST_LIMIT) break;
    shown.push(line);
  }
  let result = [heading, ...shown, `还有 ${lines.length - shown.length} 条没列，用 thread_list。`].join('\n');
  while (result.length > THREAD_LIST_LIMIT && shown.length) {
    shown.pop();
    result = [heading, ...shown, `还有 ${lines.length - shown.length} 条没列，用 thread_list。`].join('\n');
  }
  return result;
}

function pendingSection(pendingLines) {
  const lines = (Array.isArray(pendingLines) ? pendingLines : [])
    .map(item => (typeof item === 'string' ? item : item?.line) || '')
    .map(line => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  return ['## 压缩块里待认领的归线', ...lines].join('\n');
}

function loadPrompt(fsImpl, { appRoot, product, threadTools, next, compactFiles, pendingLines, rows }) {
  const seat = path.join(appRoot, 'kit', 'seat');
  const note = fsImpl.readFileSync(path.join(seat, next ? 'handoff-prewrite-next-note.md'
    : threadTools ? 'handoff-prewrite-work-note.md' : 'handoff-prewrite-note.md'), 'utf8').trimEnd();
  const skill = withoutFrontmatter(fsImpl.readFileSync(path.join(seat, 'skills', product.skill, 'SKILL.md'), 'utf8')).trim();
  const details = product.pendingLines ? compactDetails(fsImpl, compactFiles) : '';
  const pending = product.pendingLines ? pendingSection(pendingLines) : '';
  return [note, skill, product.threadTools ? threadSection(rows) : '', details, pending]
    .filter(Boolean).join('\n\n') + '\n';
}

function fixPrompt(fsImpl, { appRoot, reason }) {
  const note = fsImpl.readFileSync(path.join(appRoot, 'kit', 'seat', 'handoff-prewrite-fix-note.md'), 'utf8');
  return `${note.trimEnd().replaceAll('{{reason}}', reason)}\n`;
}

function assistantText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('');
}

function stripOuterWorkFence(text, sections) {
  const lines = text.split('\n');
  const firstSection = lines.findIndex(line => line.replace(/\r$/, '') === sections[0]);
  const opening = firstSection - 1;
  let closing = lines.length - 1;
  while (closing >= 0 && !lines[closing].trim()) closing -= 1;
  if (opening >= 0 && lines[opening].trimStart().startsWith('```')
    && closing > opening && lines[closing].trim() === '```') {
    lines.splice(closing, 1);
    lines.splice(opening, 1);
  }
  return lines.join('\n');
}

function sectionsFor(product) {
  if (product.validation === 'text') return null;
  if (!Object.hasOwn(SECTION_TABLES, product.validation)) {
    throw new TypeError(`产物 ${product.name} 的 validation 没有节名表：${product.validation}`);
  }
  return SECTION_TABLES[product.validation];
}

function validate(message, product) {
  const sections = sectionsFor(product);
  const text = assistantText(message);
  if (!text.trim()) return { error: '没有文字', ...(message?.stopReason === 'stop' ? { fixable: true } : {}) };
  if (message?.stopReason === 'toolUse') return { error: '最后一条停在工具调用' };
  if (message?.stopReason === 'length') return { error: '最后一条被截断' };
  if (message?.stopReason !== 'stop') return { error: `最后一条以 ${message?.stopReason || '未知'} 结束` };
  if (!sections) return { text };
  const cleaned = stripOuterWorkFence(text, sections);
  const visible = summaryBeforeDetails(cleaned);
  const positions = sections.map(section => ({
    section,
    index: visible.split('\n').findIndex(line => line.replace(/\r$/, '') === section),
  }));
  const missing = positions.filter(item => item.index === -1).map(item => item.section);
  if (missing.length) return { error: `少了 ${missing.join('、')}`, fixable: true };
  if (positions.some((item, index) => index > 0 && item.index <= positions[index - 1].index)) {
    return { error: '节名顺序不对', fixable: true };
  }
  return { text: cleaned };
}

module.exports = { loadPrompt, fixPrompt, validate, threadSection, pendingSection };
