'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BoardMoveReferences = require('../src/lib/BoardMoveReferences');
const homeOrderReference = require('../src/lib/homeOrderReference');

const maps = { work_orders: { 'ORD-012': 'ORD-050', 'ORD-050': 'ORD-051', 'ORD-007': 'ORD-007' },
  threads: { '陪伴': '陪伴 (1)', '陪伴 (1)': '陪伴 (2)', 'ORD-012 讨论': 'ORD-012 讨论 (1)', '示例甲': '示例甲 (1)' },
  projects: { old: 'new' }, map_items: { 1: '10', 2: '11' } };

test('自由文字一次换完，单号忽略大小写，线名只认「」里的整段', () => {
  const refs = new BoardMoveReferences(maps);
  assert.equal(refs.text('接 ORD-012 和 ORD-050，ord-007 没撞'), '接 ORD-050 和 ORD-051，ord-007 没撞', '写 12 的变 50');
  assert.equal(refs.text('「陪伴 (1)」然后「陪伴」'), '「陪伴 (2)」然后「陪伴 (1)」');
  assert.equal(refs.text('在「ORD-012 讨论」里接 ORD-012'), '在「ORD-012 讨论 (1)」里接 ORD-050');
  assert.equal(refs.text('陪伴与「陪伴里几个模型轮着聊」'), '陪伴与「陪伴里几个模型轮着聊」', '更长线名原样');
  assert.equal(refs.text('XXORD-012 ORD-012extra ORD-0123'), 'XXORD-012 ORD-012extra ORD-0123');
  assert.equal(refs.text('接 ord-012 和 ORD-012'), '接 ORD-050 和 ORD-050', '小写号换成新号');
  assert.deepEqual(homeOrderReference({ content: 'XXORD-012 ORD-012extra 接 ord-012 ORD-050' }, ['ORD']).mentions, ['ORD-012', 'ORD-050']);
  assert.deepEqual(refs.groupMetadata({ order_id: 'ord-012', mentions: ['ord-050', { orderId: 'ord-012' },
    { mouseTarget: true, orderId: 'ord-012' }], sender: '示例甲' }),
  { order_id: 'ORD-050', mentions: ['ORD-051', { orderId: 'ORD-050' }, { mouseTarget: true, orderId: 'ord-012' }], sender: '示例甲', noDispatch: true });
});

test('只换白名单列与 JSON 正文键，结构引用映射，人名和接收人原样', () => {
  const refs = new BoardMoveReferences(maps), text = '接 ord-012「陪伴」';
  const tables = { projects: ['description'], work_orders: ['title', 'description', 'pause_reason'], agent_logs: ['detail'],
    threads: ['goal', 'next', 'blocked_by', 'snapshot', 'needs_human', 'settled'], thread_plan: ['text'],
    thread_log: ['what'], thread_asks: ['text', 'reply_text', 'closed_decision'], map_items: ['text'] };
  for (const [table, fields] of Object.entries(tables)) for (const field of fields)
    assert.equal(refs.row(table, { __move_id: 1, [field]: text })[field], '接 ORD-050「陪伴 (1)」', `${table}.${field}`);
  const timeline = [{ comment: text, actor: '示例甲', assignee: 'ORD-012', id: 'ORD-012',
    nested: { note: text, agent_name: '示例甲' }, other: text }];
  const result = refs.row('work_orders', { __move_id: 1, id: 'ORD-012', parent_order_id: 'ORD-050', blocked_by: 'ORD-012',
    project_id: 'old', thread: '陪伴', timeline: JSON.stringify(timeline), assignee: 'ORD-012', created_by: '示例甲',
    git_branch: 'work/ORD-012', repo: '/repo/ORD-012', commit_hash: 'ORD-012' });
  assert.equal(result.id, 'ORD-050'); assert.equal(result.parent_order_id, 'ORD-051'); assert.equal(result.blocked_by, 'ORD-050');
  assert.equal(result.project_id, 'new'); assert.equal(result.thread, '陪伴 (1)');
  assert.equal(result.assignee, 'ORD-012', 'assignee 不变'); assert.equal(result.created_by, '示例甲');
  assert.deepEqual(JSON.parse(result.timeline), [{ ...timeline[0], comment: '接 ORD-050「陪伴 (1)」',
    nested: { ...timeline[0].nested, note: '接 ORD-050「陪伴 (1)」' } }]);
  assert.equal(result.git_branch, 'work/ORD-012'); assert.equal(result.repo, '/repo/ORD-012');
  assert.equal(refs.row('map_items', { __move_id: 2, id: 2, parent_id: 1, project: 'old' }).parent_id, 10);
  const ask = refs.row('thread_asks', { __move_id: 1, id: 1, thread: '陪伴', order_id: 'ORD-012', reply_text: text,
    asked_by: '示例甲', reply_cc: '["ORD-012","陪伴"]' });
  assert.equal(ask.thread, '陪伴 (1)'); assert.equal(ask.order_id, 'ORD-050'); assert.ok(!Object.hasOwn(ask, 'id'));
  assert.equal(ask.asked_by, '示例甲'); assert.equal(ask.reply_cc, '["ORD-012","陪伴"]');
  assert.equal(refs.row('agent_logs', { detail: JSON.stringify(text) }).detail,
    JSON.stringify('接 ORD-050「陪伴 (1)」'), '引号包住的留言仍按正文换引用');
  assert.deepEqual(JSON.parse(refs.row('agent_logs', { detail: JSON.stringify({ detail: text, actor: 'ORD-012' }) }).detail),
    { detail: '接 ORD-050「陪伴 (1)」', actor: 'ORD-012' }, '结构化 JSON 只换正文键');
});
