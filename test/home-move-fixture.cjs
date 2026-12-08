'use strict';

const assert = require('node:assert/strict');
const { connected } = require('./archive-move-fixture.cjs');
const HubBoardMove = require('../desktop/main/HubBoardMove');
const HubGroupMove = require('../desktop/main/HubGroupMove');

async function family(t, options) {
  const h = await connected(t, options);
  require('../src/lib/thread-asks').createThreadAsks({ store: h.peer.ctx.store, hold: {} });
  h.selection.save(state => { state.ports.local = { local: null, members: {} }; });
  return h;
}

function project(h, name = '共同项目', prefix = 'ORD') {
  return h.ctx.projectRegistry.create({ name, prefix });
}

function order(h, id, p, changes = {}) {
  h.ctx.store.order.create.run({ id, project_id: p.id, title: id, description: `合同 ${id}`,
    status: 'in_progress', assignee: '搬家鼠', repo: null, created_by: '搬家鼠', timeline: '[]' });
  for (const [key, value] of Object.entries(changes)) h.ctx.store.db.prepare(`UPDATE work_orders SET ${key} = ? WHERE id = ?`).run(value, id);
}

function thread(h, name, p, changes = {}) {
  h.ctx.store.db.prepare(`INSERT INTO threads(name, owner, space, status, goal, project) VALUES (?, '搬家鼠', 'public', 'discussing', ?, ?)`)
    .run(name, `接 ORD-001 ${name}`, p.id);
  for (const [key, value] of Object.entries(changes)) h.ctx.store.db.prepare(`UPDATE threads SET ${key} = ? WHERE name = ?`).run(value, name);
}

function group(h, content, ts, metadata = {}) {
  return Number(h.ctx.store.msg.insert.run('group', 'user', content, ts, JSON.stringify(metadata)).lastInsertRowid);
}

function board(h) { return new HubBoardMove(h.move, 'local', 'home', h.move.generation); }
function groups(h) { return new HubGroupMove(h.move, 'local', 'home', h.move.generation); }
async function post(h, route, body) {
  const result = await h.request('POST', `/api/home-move/${route}`, body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

module.exports = { family, project, order, thread, group, board, groups, post };
