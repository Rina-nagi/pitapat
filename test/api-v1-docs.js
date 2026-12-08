'use strict';

// npm run api-v1-docs：从口子名单、回包样子锁、实时流事件表、录到的请求样子生成 docs/api-v1/reference.zh-CN.md。
// 口子说明一律取名单里那一列，这里不手写；比对测试（api-v1-docs.test.js）拿同一个 render 重新生成一遍跟进版本的比。
const fs = require('node:fs');
const path = require('node:path');
const { readRoutes } = require('../src/lib/api-v1.js');
const shapes = require('./api-v1-shapes-lib.js');
const { readTable } = require('./api-v1-events-table.js');
const { requestKeys } = require('./api-v1-requests-lib.js');

const ROOT = path.join(__dirname, '..');
const SOURCES = Object.freeze({
  routes: path.join(ROOT, 'src', 'lib', 'api-v1-routes.tsv'),
  lock: path.join(ROOT, 'test', 'fixtures', 'api-v1-shapes.lock.json'),
  events: path.join(ROOT, 'src', 'lib', 'api-v1-events.tsv'),
  requests: path.join(ROOT, 'docs', 'api-v1', 'requests.json'),
});
const OUTPUT = path.join(ROOT, 'docs', 'api-v1', 'reference.zh-CN.md');
const VARIANT_NAMES = {
  '': '不带 limit、cursor',
  limit: '分页读（带 limit 或 cursor）',
  ids: '按编号读（带 ids、open 或 thread）',
  other: 'limit、cursor、ids、open、thread 都不带',
};

const code = text => `\`${text}\``;
const v1Path = route => route.replace(/^\/api\//, '/api/v1/');
const typesText = types => (types || []).join(' | ');
const cell = text => String(text).replace(/\|/g, '\\|');

function shapeLines(node, name, depth, out) {
  out.push(`${'  '.repeat(depth)}${name === null ? '' : `${name}: `}${typesText(node.t)}`);
  for (const key of Object.keys(node.f || {}).sort()) shapeLines(node.f[key], key, depth + 1, out);
  if (node.i) shapeLines(node.i, '[]', depth + 1, out);
  return out;
}

function block(lines) {
  return ['```text', ...lines, '```'];
}

function pathParams(route) {
  const names = route.split('/').filter(part => part.startsWith(':')).map(part => code(part.slice(1)));
  return names.length ? names.join('、') : '无';
}

function flagNotes(row) {
  const notes = [];
  if (row.flags.includes('keyed')) notes.push('回包样子里写成 `*` 的那一层是以编号为键的表，`*` 代表每一个键。');
  const idAny = row.flags.find(flag => flag.startsWith('id-any='));
  if (idAny) notes.push(`${code(idAny.slice('id-any='.length))} 可能是数字也可能是字符串，当不透明值、比较时转成字符串。`);
  return notes;
}

function responseLines(entry, locked) {
  if (!locked) return ['- 成功回：这种读法不录回包样子'];
  if (!entry) return ['- 成功回：回包样子还没录到'];
  if (entry.kind === 'json') return ['- 成功回（JSON）：', '', ...block(shapeLines(entry.shape, null, 0, [])), ''];
  if (entry.kind === 'stream') return [`- 成功回：实时流（${entry.contentType.join('、')}），事件见下面「实时流事件」`];
  const label = entry.kind === 'binary' ? '文件内容' : '空回包';
  return [`- 成功回：${label}，状态码 ${entry.status.join('、')}，内容类型 ${entry.contentType.join('、')}`];
}

function requestLines(asked) {
  if (!asked) return ['- 查询参数、正文、出错状态码：测试里没发过'];
  const lines = [`- 查询参数：${asked.query.length ? asked.query.map(code).join('、') : '测试里没带过'}`];
  if (asked.body) lines.push('- JSON 正文：', '', ...block(shapeLines(asked.body, null, 0, [])), '');
  else lines.push('- JSON 正文：测试里没带过');
  lines.push(`- 测试里见过的出错状态码：${asked.errors.length ? asked.errors.join('、') : '没见过'}`);
  return lines;
}

function keysOf(row) {
  const keys = requestKeys([row]);
  if (keys.length === 1) return [{ key: keys[0], title: null }];
  return keys.map(key => ({ key, title: VARIANT_NAMES[key.split('?')[1] || ''] }));
}

function routeSection(row, lock, requests) {
  const lines = [`### ${code(`${row.method} ${v1Path(row.path)}`)}`, '', row.description, '', `- 路径参数：${pathParams(row.path)}`];
  for (const note of flagNotes(row)) lines.push(`- ${note}`);
  const locked = new Set(shapes.expectedKeys([row]));
  for (const { key, title } of keysOf(row)) {
    if (title) lines.push('', `**${title}**`, '');
    lines.push(...requestLines(requests[key]), ...responseLines(lock[key], locked.has(key)));
  }
  return [...lines, ''];
}

function groupOf(row) {
  return row.path.split('/')[2];
}

function routeGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(groupOf(row))) groups.set(groupOf(row), []);
    groups.get(groupOf(row)).push(row);
  }
  return groups;
}

function fieldsText(fields) {
  return fields.length ? fields.map(field => `${code(field.name)} ${field.type}`).join('、') : '—';
}

function eventSection(table) {
  const lines = ['## 实时流事件', '', '`GET /api/v1/agents/events` 上承诺不改的事件。**表外的 type、行里没列的字段一律可能变**，拿到了别依赖它。', ''];
  lines.push('事件表自己的说明（原样）：', '', ...table.comments.map(line => `> ${line}`), '');
  lines.push('| 事件 | 阶段 | 一定有的字段 | 可能有的字段 | 哪家不发 | 说明 |', '| --- | --- | --- | --- | --- | --- |');
  for (const row of table.rows) {
    const missing = row.missing === '-' ? '—' : row.missing.replace('Brand:', '');
    lines.push(`| ${code(row.type)} | ${row.phase === '-' ? '—' : row.phase} | ${fieldsText(row.required)} | ${fieldsText(row.optional)} | ${missing} | ${cell(row.note)} |`);
  }
  return [...lines, ''];
}

function listSection(title, keys) {
  return [`## ${title}`, '', ...(keys.length ? keys.map(key => `- ${code(key)}`) : ['无']), ''];
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function load(sources) {
  return {
    rows: readRoutes(sources.routes),
    lock: readJson(sources.lock),
    table: readTable(sources.events),
    requests: readJson(sources.requests),
  };
}

function gaps({ rows, lock, requests }) {
  const keys = shapes.expectedKeys(rows);
  return { unsent: keys.filter(key => !requests[key]), unlocked: keys.filter(key => !lock[key]) };
}

function render(sources = SOURCES) {
  const data = load(sources);
  const { unsent, unlocked } = gaps(data);
  const lines = [
    '<!-- 生成的文件，别手改：改了名单、锁、事件表或重录了请求样子以后跑 npm run api-v1-docs。 -->',
    '# 接口 v1 参考',
    '',
    '> **v1 还会改，不保证兼容。** 口子、字段、类型在以后的版本里都可能删、改名、改类型。按版本号走：接的是哪个版本的后台，就以那个版本源码里的这份参考为准；升级以后照新版本的对一遍。',
    '',
    '从代码生成：口子和说明来自 `src/lib/api-v1-routes.tsv`，成功回什么来自 `test/fixtures/api-v1-shapes.lock.json`，要带什么、见过哪些出错码来自 `docs/api-v1/requests.json`（跑根测试时录的，只有名字和类型，没有值），实时流事件来自 `src/lib/api-v1-events.tsv`。',
    '',
    '怎么拿钥匙、怎么连、出错怎么回、哪些字段要当不透明值，看 [怎么接](connect.zh-CN.md)。',
    '',
    `口子 ${data.rows.length} 个。按读法分开算，回包样子还没录到的 ${unlocked.length} 个、测试里没发过请求的 ${unsent.length} 个，列在最后。`,
    '',
    '「测试里没带过」「没见过」只说明根测试里没出现过，不等于这个口子不收、不会出错。',
    '',
    '「成功回」列的是测试里见过的字段合在一起，不是每次都全有：有的字段只在某些情况下才带，这次回包里没有就是这次没有；在的时候就是写的那个类型。',
    '',
  ];
  for (const [group, rows] of routeGroups(data.rows)) {
    lines.push(`## ${group}`, '');
    for (const row of rows) lines.push(...routeSection(row, data.lock, data.requests));
  }
  lines.push(...eventSection(data.table), ...listSection('测试里没发过请求的口子', unsent), ...listSection('回包样子还没录到的口子', unlocked));
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

function write() {
  const text = render();
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, text);
  const { unsent, unlocked } = gaps(load(SOURCES));
  console.log(`写文档：${path.relative(ROOT, OUTPUT)}`);
  console.log(`测试里没发过请求的口子 ${unsent.length} 个：${unsent.join(', ') || '无'}`);
  console.log(`回包样子还没录到的口子 ${unlocked.length} 个：${unlocked.join(', ') || '无'}`);
}

if (require.main === module) write();

module.exports = { SOURCES, OUTPUT, keysOf, render, write };
