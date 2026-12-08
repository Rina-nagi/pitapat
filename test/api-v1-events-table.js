'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EVENTS_FILE = path.join(__dirname, '..', 'src', 'lib', 'api-v1-events.tsv');
const COLUMNS = ['type', 'phase', 'required', 'optional', 'missing', 'note'];
const VALUE_TYPES = new Set(['string', 'number', 'boolean', 'object', 'array', 'null', 'any']);
const MISSING_BRANDS = new Set(['-', 'Brand:Claude', 'Brand:pi']);

function parseFields(cell) {
  if (cell === '-') return [];
  return cell.split(',').map(part => {
    const [name, type] = part.split(':');
    if (!VALUE_TYPES.has(type)) throw new Error(`类型名认不得：${type}`);
    return { name, type };
  });
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function parseRow(line, number, seen) {
  const columns = line.split('\t');
  check(columns.length === COLUMNS.length, `第 ${number} 行不是 ${COLUMNS.length} 栏：${line}`);
  const [type, phase, required, optional, missing, note] = columns;
  check(note.trim(), `第 ${number} 行没写说明`);
  check(MISSING_BRANDS.has(missing), `第 ${number} 行 missing 只许写 - / Brand:Claude / Brand:pi`);
  const key = `${type}\t${phase}`;
  check(!seen.has(key), `第 ${number} 行 type+phase 重复：${type}/${phase}`);
  seen.add(key);
  try {
    return { row: number, type, phase, required: parseFields(required), optional: parseFields(optional), missing, note };
  } catch (error) {
    throw new Error(`第 ${number} 行：${error.message}`);
  }
}

// 读表；少栏、类型名不认得、同一 type + phase 重复都在这里抛，报是第几行。表头前的 # 行原样留在 comments 里。
function readTable(file = EVENTS_FILE) {
  const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n').filter(line => line.length);
  const comments = lines.filter(line => line.startsWith('#')).map(line => line.replace(/^#\s?/, ''));
  const data = lines.filter(line => !line.startsWith('#'));
  check(data.shift() === COLUMNS.join('\t'), 'api-v1-events.tsv 表头栏目不对');
  const seen = new Set();
  return { comments, rows: data.map((line, index) => parseRow(line, index + 1, seen)) };
}

function loadTable(file = EVENTS_FILE) {
  return readTable(file).rows;
}

module.exports = { EVENTS_FILE, readTable, loadTable };
