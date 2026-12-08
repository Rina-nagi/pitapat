'use strict';

const assert = require('node:assert/strict');
const orderReferencePattern = require('../src/lib/order-reference-pattern');

const TABLES = ['projects', 'project_repos', 'work_orders', 'agent_logs', 'order_revisions',
  'threads', 'thread_plan', 'thread_log', 'thread_asks', 'map_items', 'messages'];
const COLUMNS = {
  projects: ['description'], work_orders: ['id', 'project_id', 'parent_order_id', 'thread', 'blocked_by', 'title', 'description', 'pause_reason', 'timeline'],
  agent_logs: ['work_order_id', 'detail'], order_revisions: ['order_id'],
  threads: ['name', 'parent', 'prev', 'goal', 'next', 'blocked_by', 'needs_human', 'snapshot', 'settled'],
  thread_plan: ['thread_name', 'order_id', 'text'], thread_log: ['thread_name', 'what'],
  thread_asks: ['thread', 'order_id', 'text', 'reply_text', 'closed_decision'], map_items: ['text'],
  messages: ['content', 'metadata'],
};
const JSON_TEXT = new Set(['comment', 'detail', 'text', 'content', 'title', 'description', 'reason', 'note',
  'what', 'reply_text', 'closed_decision', 'order_id', 'orderId', 'mentions']);

function jsonText(value, selected = false) {
  if (typeof value === 'string') return selected ? value : '';
  if (Array.isArray(value)) return value.map(item => jsonText(item, selected)).join('\n');
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => jsonText(item, JSON_TEXT.has(key))).join('\n');
  return '';
}

function snapshot(store) {
  return Object.fromEntries(TABLES.map(table => [table, store.db.prepare(`SELECT * FROM ${table}`).all().map(row => JSON.stringify(row))]));
}

function assertReferences(rows, changed) {
  for (const [table, records] of Object.entries(rows)) for (const row of records) {
    if (table === 'agent_logs' && row.action === 'moved') continue;
    for (const column of COLUMNS[table] ?? []) {
      let value = row[column];
      if (typeof value !== 'string') continue;
      if (['timeline', 'detail', 'metadata'].includes(column)) {
        try {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed === 'object') value = jsonText(parsed);
        } catch {}
      }
      for (const match of value.matchAll(new RegExp(orderReferencePattern.words(), 'gi')))
        assert.ok(!changed.has(match[0].toUpperCase()), `${table}.${column} still refers to ${match[0]}`);
    }
  }
}

function audit(store, original, changedIds) {
  const changed = new Set(changedIds), imported = {};
  assert.throws(() => assertReferences({ work_orders: [{ description: `接 ${changedIds[0]}` }] }, changed), /still refers to/,
    '扫描先拿已知旧号作正对照');
  assert.throws(() => assertReferences({ agent_logs: [{ detail: JSON.stringify(`接 ${changedIds[0]}`) }] }, changed), /still refers to/,
    '被引号包住的正文仍是业务引用');
  for (const table of TABLES) {
    imported[table] = store.db.prepare(`SELECT * FROM ${table}`).all().filter(row => !original[table].includes(JSON.stringify(row)));
  }
  assertReferences(imported, changed);
}

module.exports = { snapshot, audit };
