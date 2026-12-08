'use strict';

const fs = require('node:fs');

const MAX_OPENED_FILES = 200;

function cursorError() {
  return Object.assign(new TypeError('cursor must be null or a { mtimeMs, path } position'), {
    code: 'invalid_cursor',
  });
}

function positionOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw cursorError();
  const { mtimeMs, path } = value;
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw cursorError();
  if (typeof path !== 'string' || path.length === 0) throw cursorError();
  return { mtimeMs, path };
}

function newerFirst(left, right) {
  if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

module.exports = function pageSessionFiles(files, inspect, { cursor = null, limit, maxOpened = MAX_OPENED_FILES } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
  if (!Number.isInteger(maxOpened) || maxOpened < 1) throw new TypeError('maxOpened must be a positive integer');
  const after = cursor === null ? null : positionOf(cursor);

  const dated = [];
  for (const path of files) {
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (after && newerFirst({ mtimeMs, path }, after) <= 0) continue;
    dated.push({ mtimeMs, path });
  }
  dated.sort(newerFirst);

  const items = [];
  let skippedFiles = 0;
  let opened = 0;
  let last = -1;
  for (let index = 0; index < dated.length; index += 1) {
    if (items.length >= limit || opened >= maxOpened) break;
    opened += 1;
    last = index;
    let item;
    try {
      item = inspect(dated[index].path);
    } catch {
      skippedFiles += 1;
      continue;
    }
    if (item) items.push(item);
    else if (item === undefined) skippedFiles += 1;
  }

  const next = last >= 0 && last < dated.length - 1 ? dated[last] : null;
  return {
    items,
    skippedFiles,
    nextCursor: next && { mtimeMs: next.mtimeMs, path: next.path },
  };
};