'use strict';

const orderReferencePattern = require('./order-reference-pattern');

const TEXT_COLUMNS = Object.freeze({
  projects: ['description'], work_orders: ['title', 'description', 'pause_reason'],
  agent_logs: ['detail'], threads: ['goal', 'next', 'blocked_by', 'needs_human', 'snapshot', 'settled'],
  thread_plan: ['text'], thread_log: ['what'], thread_asks: ['text', 'reply_text', 'closed_decision'],
  map_items: ['text'],
});
const JSON_COLUMNS = Object.freeze({ work_orders: ['timeline'], agent_logs: ['detail'] });
const BODY_KEYS = new Set(['comment', 'detail', 'text', 'content', 'title', 'description', 'reason', 'note',
  'what', 'reply_text', 'closed_decision']);

class BoardMoveReferences {
  constructor(maps) {
    this.maps = maps;
    this.pattern = new RegExp(`「[^「」]*」|${orderReferencePattern.words()}`, 'gi');
  }

  order(value) {
    const id = value.toUpperCase(), target = this.maps.work_orders?.[id];
    return target !== undefined && target !== id ? target : value;
  }

  text(value) {
    return value.replace(this.pattern, found => {
      if (!found.startsWith('「')) return this.order(found);
      const name = found.slice(1, -1), target = this.maps.threads?.[name];
      if (target !== undefined && target !== name) return `「${target}」`;
      return found.replace(new RegExp(orderReferencePattern.words(), 'gi'), id => this.order(id));
    });
  }

  mention(value) {
    if (typeof value === 'string') return this.order(value);
    if (!value || typeof value !== 'object' || typeof value.mouseTarget === 'boolean') return value;
    const result = { ...value };
    for (const key of ['order_id', 'orderId']) if (typeof value[key] === 'string')
      result[key] = this.order(value[key]);
    return result;
  }

  groupMetadata(metadata) {
    const result = { ...metadata, noDispatch: true };
    for (const key of ['order_id', 'orderId']) if (typeof metadata?.[key] === 'string')
      result[key] = this.order(metadata[key]);
    if (Array.isArray(metadata?.mentions)) result.mentions = metadata.mentions.map(value => this.mention(value));
    return result;
  }

  value(value) {
    if (Array.isArray(value)) return value.map(item => this.value(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, BODY_KEYS.has(key) && typeof item === 'string' ? this.text(item) : this.value(item)]));
    return value;
  }

  rowText(table, source) {
    const { __move_id, ...row } = source;
    for (const key of TEXT_COLUMNS[table] ?? []) {
      if (typeof row[key] === 'string') row[key] = this.text(row[key]);
    }
    for (const key of JSON_COLUMNS[table] ?? []) {
      if (typeof source[key] !== 'string') continue;
      try {
        const parsed = JSON.parse(source[key]);
        if (parsed && typeof parsed === 'object') row[key] = JSON.stringify(this.value(parsed));
      } catch {}
    }
    return row;
  }

  row(table, source) {
    const row = this.rowText(table, source);
    const map = (field, entity, numeric = false) => {
      const target = this.maps[entity]?.[source[field]];
      if (target !== undefined) row[field] = numeric ? Number(target) : target;
    };
    if (table === 'projects') map('id', 'projects');
    if (table === 'work_orders') {
      map('id', table); map('project_id', 'projects'); map('parent_order_id', table); map('blocked_by', table); map('thread', 'threads');
    }
    if (['agent_logs', 'order_revisions'].includes(table)) map(table === 'agent_logs' ? 'work_order_id' : 'order_id', 'work_orders');
    if (table === 'threads') {
      map('name', table); map('prev', table); map('parent', table); map('project', 'projects'); map('map_item', 'map_items', true);
    }
    if (['thread_plan', 'thread_log'].includes(table)) { map('thread_name', 'threads'); map('order_id', 'work_orders'); }
    if (table === 'thread_asks') { map('thread', 'threads'); map('order_id', 'work_orders'); }
    if (table === 'map_items') { map('id', table, true); map('parent_id', table, true); map('project', 'projects'); }
    if (table === 'project_repos') map('project_id', 'projects');
    if (['agent_logs', 'thread_log', 'thread_asks'].includes(table)) delete row.id;
    return row;
  }
}

module.exports = BoardMoveReferences;
