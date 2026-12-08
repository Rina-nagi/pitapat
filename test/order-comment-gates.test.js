const { assert, boot, newOrder, place, test } = require('./routes-helpers.cjs');

const emoji = '🍉';
const CJK = '甲';
const WORKSPACE_REVIEW = { deliveryFlow: { review: 'auditor', merge: 'auditor', after_merge: 'none' } };

function logsOf(ctx, id) {
  return ctx.store.log.byOrder.all(id);
}

function header(body, overrides = {}) {
  return {
    delivery: { tier: '中', types: ['普通'], handled_to: '无', ...overrides },
    comment: body,
  };
}

async function dispatched(t, { assignee = 'backend', dispatcher = 'auditor', config = {} } = {}) {
  const { call, ctx } = await boot(t, undefined, config);
  const id = await newOrder(call, { assignee });
  assert.equal((await call('POST', `/api/orders/${id}/dispatch`, { actor: dispatcher })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/accept`, { actor: assignee })).status, 200);
  return { call, ctx, id, assignee, dispatcher };
}

test('留言 600 字放过、601 字拒在门外；人写的不限', async (t) => {
  const { call, ctx, id } = await dispatched(t);
  const window = ctx.scopedTokens.create('backend');
  const before = logsOf(ctx, id).length;

  const exact = await call('POST', `/api/orders/${id}/logs`, { action: 'comment', detail: CJK.repeat(600) }, { token: window });
  assert.equal(exact.status, 200, JSON.stringify(exact.body));
  assert.equal(logsOf(ctx, id).length, before + 1);

  const padded = await call('POST', `/api/orders/${id}/logs`, { action: 'comment', detail: `  \n${CJK.repeat(600)}\t  ` }, { token: window });
  assert.equal(padded.status, 200, JSON.stringify(padded.body));

  const emojiLine = await call('POST', `/api/orders/${id}/logs`, { action: 'comment', detail: emoji.repeat(600) }, { token: window });
  assert.equal(emojiLine.status, 200, JSON.stringify(emojiLine.body));

  const afterOk = logsOf(ctx, id).length;
  const tooLong = await call('POST', `/api/orders/${id}/logs`, { action: 'comment', detail: CJK.repeat(601) }, { token: window });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.kind, '留言');
  assert.equal(tooLong.body.max, 600);
  assert.equal(tooLong.body.length, 601);
  assert.match(tooLong.body.error, /601 字/);
  assert.match(tooLong.body.error, new RegExp(`~/order-archive/${id}/`));
  assert.equal(logsOf(ctx, id).length, afterOk, '拒掉的那条不落库');

  const human = await call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail: CJK.repeat(601) });
  assert.equal(human.status, 200, '人写的不限');
});

test('交审 1500、退回 1000、通过 600：等于上限照常跳格，多 1 字单不跳格', async (t) => {
  const { call, ctx, id } = await dispatched(t, { config: WORKSPACE_REVIEW });
  const backendWindow = ctx.scopedTokens.create('backend');
  const auditorWindow = ctx.scopedTokens.create('auditor');
  const noteAt = (length) => { const text = CJK.repeat(length); assert.equal([...text].length, length); return text; };

  const submitTooLong = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', ...header(''), comment: noteAt(1501),
  }, { token: backendWindow });
  assert.equal(submitTooLong.status, 400);
  assert.equal(submitTooLong.body.kind, '交审');
  assert.equal(submitTooLong.body.max, 1500);
  assert.equal(ctx.store.order.getById.get(id).status, 'in_progress', '单不跳格');

  const submitExact = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', ...header(''), comment: noteAt(1500),
  }, { token: backendWindow });
  assert.equal(submitExact.status, 200, JSON.stringify(submitExact.body.problems || submitExact.body));
  assert.equal(ctx.store.order.getById.get(id).status, 'submitted');

  const rejectTooLong = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'rejected', actor: 'auditor', comment: CJK.repeat(1001),
  }, { token: auditorWindow });
  assert.equal(rejectTooLong.status, 400);
  assert.equal(rejectTooLong.body.kind, '退回');
  const stillSubmitted = ctx.store.order.getById.get(id);
  assert.equal(stillSubmitted.status, 'submitted', '退回被拒也不跳格');
  assert.equal(stillSubmitted.audit_revision, 0, '没冻结、没动 audit_revision');

  const rejectExact = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'rejected', actor: 'auditor', comment: CJK.repeat(1000),
  }, { token: auditorWindow });
  assert.equal(rejectExact.status, 200, JSON.stringify(rejectExact.body));
  assert.equal(ctx.store.order.getById.get(id).status, 'rejected');

  place(ctx, id, 'auditing');
  const passTooLong = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'accepted', actor: 'auditor', comment: CJK.repeat(601), audit_revision: 0,
  }, { token: auditorWindow });
  assert.equal(passTooLong.status, 400);
  assert.equal(passTooLong.body.kind, '通过');
  assert.equal(ctx.store.order.getById.get(id).status, 'auditing');

  const passExact = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'accepted', actor: 'auditor', comment: CJK.repeat(600), audit_revision: 0,
  }, { token: auditorWindow });
  assert.equal(passExact.status, 200, JSON.stringify(passExact.body));
  assert.equal(ctx.store.order.getById.get(id).status, 'accepted');

  const { call: call2, ctx: ctx2, id: cancelId } = await dispatched(t, { config: WORKSPACE_REVIEW });
  const cancel = await call2('POST', `/api/orders/${cancelId}/transition`, {
    to_status: 'closed', comment: CJK.repeat(900), cancelled: true,
  }, { token: ctx2.scopedTokens.create('backend') });
  assert.equal(cancel.status, 200, '撤单理由不限字');
});

test('负责人写了要人回的话却没点名：拒；带 to、派单人自己写、自建自做都放过', async (t) => {
  const { call, ctx, id, dispatcher } = await dispatched(t);
  const before = logsOf(ctx, id).length;
  const line = '这一步超出合同，请裁';

  const refused = await call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail: line });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.word, '超出合同');
  assert.match(refused.body.error, new RegExp(dispatcher));
  assert.equal(logsOf(ctx, id).length, before, '拒掉的这条不落库');

  const named = await call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail: line, to: [dispatcher] });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.equal(logsOf(ctx, id).length, before + 1);

  const dispatcherAsks = await call('POST', `/api/orders/${id}/logs`, { agent_name: dispatcher, action: 'comment', detail: '请你裁一下这张单往哪走' });
  assert.equal(dispatcherAsks.status, 200, '派单人自己写的不用点名');

  const solo = await boot(t);
  const soloId = await newOrder(solo.call, { assignee: 'backend' });
  solo.ctx.store.db.prepare('UPDATE work_orders SET status = ?, created_by = ? WHERE id = ?').run('in_progress', 'backend', soloId);
  const selfMade = await solo.call('POST', `/api/orders/${soloId}/logs`, { agent_name: 'backend', action: 'comment', detail: '请裁' });
  assert.equal(selfMade.status, 200, '没有派单人的单不查');
});

test('派单的人在单上落撞号的 C：拒；别人写、号不连着都不算撞', async (t) => {
  const { call, ctx, id, dispatcher } = await dispatched(t);

  assert.equal((await call('POST', `/api/orders/${id}/logs`, { agent_name: dispatcher, action: 'comment', detail: 'C-001 先按 A 做' })).status, 200);
  const first = logsOf(ctx, id).find(log => log.agent_name === dispatcher);

  const clash = await call('POST', `/api/orders/${id}/logs`, { agent_name: dispatcher, action: 'comment', detail: '# C-001 再说一遍' });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.existing.ruling, 'C-001');
  assert.equal(clash.body.existing.id, first.id);
  assert.match(clash.body.error, /C-002/);
  assert.match(clash.body.error, new RegExp(`#${first.id}`));

  const windowDispatched = ctx.scopedTokens.create(dispatcher);
  const otherWindow = await call('POST', `/api/orders/${id}/logs`, { action: 'comment', detail: '**C-001** 另一扇窗又落一次' }, { token: windowDispatched });
  assert.equal(otherWindow.status, 409, '派单人的另一扇窗也算同一只鼠');

  assert.equal((await call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail: 'C-001 引用一下' })).status, 200);
  assert.equal((await call('POST', `/api/orders/${id}/logs`, { agent_name: dispatcher, action: 'comment', detail: 'C-003 跳号不算撞' })).status, 200);
  assert.equal(logsOf(ctx, id).filter(log => /^\s*(?:\*\*|#+\s*)?C-001/.test(String(log.detail))).length, 2);
});

test('负责人交审里写了要人回的话：抬头问题清单里多一条；带 force_reason 才交得上', async (t) => {
  const { call, ctx, id, dispatcher } = await dispatched(t);
  const comment = header('这一步超出合同，请裁');

  const refused = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...comment,
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'delivery_header');
  const ask = refused.body.problems.find(problem => problem.line === '要人回的话');
  assert.ok(ask, JSON.stringify(refused.body.problems));
  assert.match(ask.why, new RegExp(dispatcher));
  assert.match(ask.why, /force_reason/);
  assert.equal(ctx.store.order.getById.get(id).status, 'in_progress', '单还在原位');

  const forced = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...comment, force_reason: '只是叙述',
  });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  const timeline = JSON.parse(forced.body.timeline);
  const meta = timeline.at(-1).delivery_forced;
  assert.equal(meta.reason, '只是叙述');
  assert.ok(meta.problems.some(problem => problem.line === '要人回的话'), JSON.stringify(meta.problems));
});
test('CLI 署名派的单（名册里没有 cli）：要人回的那两道门不查，撞号照旧查', async (t) => {
  const { call, ctx, id } = await dispatched(t, { dispatcher: 'cli' });
  const asking = await call('POST', `/api/orders/${id}/logs`, { agent_name: 'backend', action: 'comment', detail: '这一步超出合同，请裁' });
  assert.equal(asking.status, 200, 'cli 认不出 ⇒ 不查');

  const submitted = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...header('这一步超出合同，请裁'),
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body.problems || submitted.body));

  place(ctx, id, 'in_progress');
  assert.equal((await call('POST', `/api/orders/${id}/logs`, { agent_name: 'cli', action: 'comment', detail: 'C-001 先按 A 做' })).status, 200);
  const clash = await call('POST', `/api/orders/${id}/logs`, { agent_name: 'cli', action: 'comment', detail: '# C-001 再说一遍' });
  assert.equal(clash.status, 409, 'cli 落的同号也查撞号');
  assert.match(clash.body.error, /C-002/);

  const done = await call('POST', `/api/orders/${id}/transition`, {
    to_status: 'submitted', actor: 'backend', ...header('交付说明', { handled_to: 'C-001' }),
  });
  assert.equal(done.status, 200, '处理到照旧认 cli 落的那条');
});
