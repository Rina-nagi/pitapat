/*
 * Adapted from Paseo (Apache-2.0), which adapts Visual Studio Code terminal local-link parsing (MIT).
 * Copyright (c) Microsoft Corporation.
 * Modified for Pitapat. The Paseo and Visual Studio Code license texts are in desktop/renderer/third-party-vendored.txt.
 */

import { relativeMessagePathLooksLikeFile } from './messagePath.js';

export const MAX_LINE_LENGTH = 2_000;
export const MAX_LINK_LENGTH = 500;
const MAX_LINKS_PER_LINE = 10;
const trailingSentencePunctuation = /[.,;:]+$/;
const fullWidthPathBoundaries = '。，；：！？（）「」『』【】';
const fullWidthSentencePunctuation = new RegExp(`[${fullWidthPathBoundaries}]`, 'u');

const linkSuffixRegex = generateLinkSuffixRegex();

function generateLinkSuffixRegex() {
  let rowIndex = 0, colIndex = 0, rowEndIndex = 0, colEndIndex = 0;
  const row = () => `(?<row${rowIndex++}>\\d+)`;
  const col = () => `(?<col${colIndex++}>\\d+)`;
  const rowEnd = () => `(?<rowEnd${rowEndIndex++}>\\d+)`;
  const colEnd = () => `(?<colEnd${colEndIndex++}>\\d+)`;
  const clauses = [
    `(?::|#| |['"],|, )${row()}([:.]${col()}(?:-(?:${rowEnd()}\\.)?${colEnd()})?)?`,
    `['"]?(?:,? |: ?| on )lines? ${row()}(?:-${rowEnd()})?(?:,? (?:col(?:umn)?|characters?) ${col()}(?:-${colEnd()})?)?`,
    `:? ?[\\[\\(]${row()}(?:(?:, ?|:)${col()})?[\\]\\)]`,
  ];
  return new RegExp(`(${clauses.join('|').replace(/ /g, '[\\u00A0 ]')})`, 'g');
}

function suffixFrom(match) {
  const groups = match?.groups;
  if (!groups || match.length < 1) return null;
  const optional = value => value === undefined ? undefined : parseInt(value, 10);
  return {
    row: optional(groups.row0 || groups.row1 || groups.row2),
    col: optional(groups.col0 || groups.col1 || groups.col2),
    rowEnd: optional(groups.rowEnd0 || groups.rowEnd1 || groups.rowEnd2),
    colEnd: optional(groups.colEnd0 || groups.colEnd1 || groups.colEnd2),
    range: { index: match.index, text: match[0] },
  };
}

function detectSuffixes(line) {
  const results = [];
  linkSuffixRegex.lastIndex = 0;
  let match;
  while ((match = linkSuffixRegex.exec(line)) !== null) {
    const suffix = suffixFrom(match);
    if (!suffix) break;
    results.push(suffix);
  }
  return results;
}

const linkWithSuffixPathCharacters = new RegExp(`(?<path>(?:file:\\/\\/\\/)?[^\\s|<>\\[({${fullWidthPathBoundaries}][^\\s|<>${fullWidthPathBoundaries}]*)$`, 'u');
const pathPrefix = '(?:\\.\\.?|\\~|file:\/\/)';
const pathSeparator = '\\/';
const excludedPathCharacters = `[^\\0<>\\?\\s!\`&*()'":;\\\\${fullWidthPathBoundaries}]`;
const excludedStartPathCharacters = `[^\\0<>\\?\\s!\`&*()\\[\\]'":;\\\\${fullWidthPathBoundaries}]`;
const unixLocalLinkClause = `(?:(?:${pathPrefix}|(?:${excludedStartPathCharacters}${excludedPathCharacters}*))?(?:${pathSeparator}(?:${excludedPathCharacters})+)+)`;
const winDrivePrefix = '(?:\\\\\\\\\\?\\\\|file:\/\/\/)?[a-zA-Z]:';
const winOtherPathPrefix = '\\.\\.?|\\~';
const winPathSeparator = '(?:\\\\|\\/)';
const winExcludedPathCharacters = '[^\\0<>\\?\\|\\/\\s!`&*()\'":;]';
const winExcludedStartPathCharacters = '[^\\0<>\\?\\|\\/\\s!`&*()\\[\\]\'":;]';
const winLocalLinkClause = `(?:(?:(?:${winDrivePrefix}|${winOtherPathPrefix})|(?:${winExcludedStartPathCharacters}${winExcludedPathCharacters}*))?(?:${winPathSeparator}(?:${winExcludedPathCharacters})+)+)`;

function trimPathPrefix(path, startIndex, suffix) {
  const prefixMatch = path.match(/^(?<prefix>['"]+)/);
  if (!prefixMatch?.groups?.prefix) return { path, startIndex };
  const prefix = { index: startIndex, text: prefixMatch.groups.prefix };
  const trimmed = path.slice(prefix.text.length);
  if (!trimmed.trim()) return null;
  const suffixQuote = suffix.range.text[0];
  const trim = prefix.text.length > 1 && /['"]/.test(suffixQuote || '') && prefix.text.at(-1) === suffixQuote ? prefix.text.length - 1 : 0;
  if (!trim) return { path: trimmed, startIndex, prefix };
  prefix.index += trim;
  prefix.text = prefix.text.at(-1);
  return { path: trimmed, startIndex: startIndex + trim, prefix };
}

function detectLinksForSuffix(line, suffix) {
  const beforeSuffix = line.slice(0, suffix.range.index);
  const possible = beforeSuffix.match(linkWithSuffixPathCharacters);
  if (!possible?.groups?.path || possible.index === undefined) return [];
  const candidate = trimPathPrefix(possible.groups.path, possible.index, suffix);
  if (!candidate) return [];
  const pathIndex = candidate.startIndex + (candidate.prefix?.text.length || 0);
  const links = [{ path: { index: pathIndex, text: candidate.path }, prefix: candidate.prefix, suffix }];
  for (const match of candidate.path.matchAll(/(?<bracket>[[(])/g)) {
    const bracket = match.groups?.bracket;
    if (!bracket || [']', ')'].includes(candidate.path[match.index + bracket.length])) continue;
    links.push({ path: { index: pathIndex + match.index + 1, text: candidate.path.slice(match.index + bracket.length) }, prefix: candidate.prefix, suffix });
  }
  return links;
}

function detectPathsNoSuffix(line, clause) {
  const results = [], regex = new RegExp(clause, 'g');
  let match;
  while ((match = regex.exec(line)) !== null) {
    let text = match[0], index = match.index;
    if (!text) break;
    if (((line.startsWith('--- a/') || line.startsWith('+++ b/')) && index === 4) || (line.startsWith('diff --git') && (text.startsWith('a/') || text.startsWith('b/')))) {
      text = text.slice(2); index += 2;
    }
    results.push({ path: { index, text } });
  }
  return results;
}

const drivePathPrefix = /^(?:file:\/\/\/)?[a-zA-Z]:[\\/]/;

function parsedLinks(line) {
  const links = [];
  for (const suffix of detectSuffixes(line)) links.push(...detectLinksForSuffix(line, suffix));
  // 两条扫描会在同一条盘符路径上给出两种读法：`c:/notes/b.md` 里 Unix 那条只认到 `/notes/b.md`，`file:///D:/c.md` 里只认到 `file:///D`。
  // 重叠时把完整的盘符那条丢掉，路径就整条都不剩，所以以盘符开头（`file:///D:/…` 也算）的 Windows 结果先收；其余仍按 Unix 先、Windows 后。
  const winCandidates = detectPathsNoSuffix(line, winLocalLinkClause);
  const ordered = [
    ...winCandidates.filter(candidate => drivePathPrefix.test(candidate.path.text)),
    ...detectPathsNoSuffix(line, unixLocalLinkClause),
    ...winCandidates.filter(candidate => !drivePathPrefix.test(candidate.path.text)),
  ];
  for (const candidate of ordered) {
    const start = candidate.path.index, end = start + candidate.path.text.length;
    const conflict = links.some(existing => {
      const existingStart = existing.path.index;
      const existingEnd = existing.suffix ? existing.suffix.range.index + existing.suffix.range.text.length : existing.path.index + existing.path.text.length;
      return start < existingEnd && end > existingStart;
    });
    if (!conflict) links.push(candidate);
  }
  return links.sort((left, right) => left.path.index - right.path.index);
}

function absoluteTerminalPath(path) {
  return path.startsWith('/') || path.startsWith('~/') || /^file:\/\/\//i.test(path) || /^[A-Za-z]:[\\/]/.test(path);
}

function normalizedPath(parsed, line) {
  let path = parsed.path.text;
  const fullWidth = path.search(fullWidthSentencePunctuation);
  if (fullWidth >= 0) path = path.slice(0, fullWidth);
  path = path.replace(trailingSentencePunctuation, '');
  if (!path || path.length > MAX_LINK_LENGTH) return null;
  const before = line.slice(0, parsed.path.index);
  if (/(?:https?|[A-Za-z][A-Za-z0-9+.-]*):$/i.test(before) && !/^file:/i.test(path)) return null;
  if (!absoluteTerminalPath(path) && !relativeMessagePathLooksLikeFile(path)) return null;
  return path;
}

export function detectTerminalPathLinks(line) {
  if (typeof line !== 'string' || !line || line.length > MAX_LINE_LENGTH) return [];
  const candidates = [];
  for (const parsed of parsedLinks(line)) {
    const path = normalizedPath(parsed, line);
    if (!path) continue;
    const start = parsed.prefix?.index ?? parsed.path.index;
    const pathEnd = parsed.path.index + path.length;
    const end = parsed.suffix ? parsed.suffix.range.index + parsed.suffix.range.text.length : pathEnd;
    candidates.push({ start, end, path, absolute: absoluteTerminalPath(path), ...(parsed.suffix?.row ? { line: parsed.suffix.row } : {}) });
  }
  const selected = [];
  for (const candidate of candidates.sort((left, right) => Number(right.absolute) - Number(left.absolute) || (left.end - left.start) - (right.end - right.start) || left.start - right.start)) {
    if (selected.some(existing => candidate.start < existing.end && candidate.end > existing.start)) continue;
    selected.push(candidate);
  }
  return selected
    .sort((left, right) => left.start - right.start)
    .slice(0, MAX_LINKS_PER_LINE)
    .map(({ absolute, ...link }) => link);
}

export function terminalPathSegments(text, resolve) {
  const value = String(text ?? '');
  if (typeof resolve !== 'function') return [{ text: value }];
  const segments = [];
  const append = segment => {
    if (!segment.target && segments.length && !segments.at(-1).target) segments.at(-1).text += segment.text;
    else segments.push(segment);
  };
  for (const part of value.split(/(\r\n?|\n)/)) {
    if (/^\r\n?$|^\n$/.test(part)) { append({ text: part }); continue; }
    let cursor = 0;
    for (const link of detectTerminalPathLinks(part)) {
      const target = resolve(link.path, link.line);
      if (!target) continue;
      if (link.start > cursor) append({ text: part.slice(cursor, link.start) });
      append({ text: part.slice(link.start, link.end), target });
      cursor = link.end;
    }
    if (cursor < part.length || !part.length) append({ text: part.slice(cursor) });
  }
  return segments.length ? segments : [{ text: value }];
}
