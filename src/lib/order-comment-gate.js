'use strict';

const { overLimit } = require('./order-body-limits');
const { commentAskProblem } = require('./ask-words');
const { rulingClash } = require('./delivery-header');
const { ownerOf } = require('./wake-freshness');
const { orderWakeAddress } = require('./order-hold');
const bus = require('./event-bus');

function checkComment({
  order, identity, workspace, dispatcher, logs,
  agent_name, action, detail, to, humanAuth, sourceWindowId,
}) {
  const logAction = action || 'comment';
  if (!humanAuth && logAction === 'comment') {
    const over = overLimit('留言', detail, order.id);
    if (over) return { ok: false, status: 400, body: over };
  }
  let named = [];
  if (to !== undefined) {
    if (logAction !== 'comment') return { ok: false, status: 400, body: { error: '只有留言能带 to' } };
    if (!Array.isArray(to) || !to.length || to.some(name => typeof name !== 'string' || !name.trim())) {
      return { ok: false, status: 400, body: { error: 'to 必须是非空名字数组' } };
    }
    const recipients = commentRecipients(order, identity, workspace, to, sourceWindowId);
    if (!recipients.ok) return recipients;
    named = recipients.named;
  }
  if (logAction === 'comment') {
    const ask = commentAskProblem({
      text: detail, to, author: agent_name || 'unknown', order, identity, workspace, dispatcher,
    });
    if (ask) return { ok: false, status: 400, body: ask };
    const clash = rulingClash({
      logs, detail, author: agent_name || 'unknown', dispatcher, sameMouse: identity.sameMouse,
    });
    if (clash) return { ok: false, status: 409, body: clash };
  }
  return { ok: true, named };
}

function commentRecipients(order, identity, workspace, to, sourceWindowId) {
  const resolved = to.map(name => {
    const address = sourceWindowId && orderWakeAddress(order, name, identity, workspace, true);
    const id = address?.id || identity.normalizeAgentId(name);
    return { name, id, address };
  });
  const unknown = resolved.filter(item => sourceWindowId ? !item.address : !workspace.get(item.id));
  if (unknown.length) return { ok: false, status: 400, body: { error: `认不出的收件人：${unknown.map(item => item.name).join('、')}` } };
  const others = sourceWindowId ? resolved.filter(item => item.address.windowId !== sourceWindowId) : resolved;
  if (!others.length) return { ok: false, status: 400,
    body: { error: `点名的 ${to.join('、')} 就是你这扇窗口自己，没人会被叫到` } };
  const named = new Map();
  for (const item of others) {
    const key = item.address?.windowId || item.id;
    if (!named.has(key)) named.set(key, item);
  }
  return { ok: true, named: [...named.values()] };
}

function notifyComment({ order, identity, workspace, wake, sendNotice, named, actor, detail, sourceWindowId }) {
  const actorName = identity.displayNameOf(identity.normalizeAgentId(actor));
  const line = String(detail || '').split(/\r?\n/, 1)[0].trim().slice(0, 120) || '没写内容';
  const text = `单上有新留言（${actorName}）：${line}。用 order_show 看全文（可能不止这一条）。`;
  const title = '工单有新留言';
  const options = { pushToPhone: false };
  for (const item of named) {
    if (!sourceWindowId && identity.sameMouse(actor, item.id)) continue;
    try { sendNotice(order, item.id, text, title, actor, null, { ...options, address: item.address }); }
    catch (error) { logNoticeError(order, error); }
  }
  if (sourceWindowId && named.length) return;
  const owner = ownerOf(order);
  if (!owner) return;
  const address = sourceWindowId && orderWakeAddress(order, owner, identity, workspace);
  const self = sourceWindowId ? address?.windowId === sourceWindowId
    : identity.sameMouse(actor, owner) || named.some(item => identity.sameMouse(item.id, owner));
  if (!self) wake(order, owner, text, title, actor, { ...options, address });
}

function logNoticeError(order, error) {
  process.stderr.write(`工单留言叫人 ${order.id} 出错：${error.message}\n`);
}

function writeOrderLog({ store, order, identity, workspace, wake, sendNotice, dispatcher,
  agent_name, action, detail, to, humanAuth, sourceWindowId }) {
  const gate = checkComment({ order, identity, workspace, dispatcher, logs: store.log.byOrder.all(order.id),
    agent_name, action, detail, to, humanAuth, sourceWindowId });
  if (!gate.ok) return gate;
  const actor = agent_name || 'unknown';
  const logAction = action || 'comment';
  store.log.insert.run(order.id, actor, logAction, detail || '');
  bus.emit('group:broadcast', { type: 'order_update', order_id: order.id, what: 'log' });
  if (logAction === 'comment') {
    try { notifyComment({ order, identity, workspace, wake, sendNotice, named: gate.named, actor, detail, sourceWindowId }); }
    catch (error) { logNoticeError(order, error); }
  }
  return { ok: true };
}

module.exports = { writeOrderLog };
