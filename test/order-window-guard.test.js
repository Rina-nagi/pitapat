'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOrderWindowGuard, orderWindowError } = require('../src/lib/order-window-guard');
const { ScopedTokenRegistry } = require('../src/lib/require-token');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function fixture() {
  const windows = new Map([
    ['main', { id: 'main', displayName: '主窗' }],
    ['right-side', { id: 'right-side', displayName: '主窗 · 交付',
      side: { parent: 'main', parentThread: '交付', branch: '交付实现' } }],
    ['wrong-side', { id: 'wrong-side', displayName: '主窗 · 别线',
      side: { parent: 'main', parentThread: '别线', branch: '别线实现' } }],
  ]);
  const scopedTokens = new ScopedTokenRegistry({
    parentOf: id => windows.get(id)?.side?.parent || null,
  });
  const manager = { get: id => windows.get(id) || null };
  return { windows, scopedTokens, guard: createOrderWindowGuard({ scopedTokens, manager }) };
}

function request(scopedTokens, agent, body = {}, delegated = true) {
  const processToken = scopedTokens.create(agent);
  const token = delegated
    ? (scopedTokens.delegateToParent(processToken) || scopedTokens.delegate(processToken))
    : processToken;
  return {
    body,
    mousecrewAuth: { kind: 'scoped', token, scope: delegated ? 'crew-delegation' : 'agent-process' },
    mousecrewAgent: agent,
  };
}

const held = { id: 'WO-1', thread: '交付', status: 'assigned' };
const mainDetail = '这张单挂在「交付」线上，归那条线上的副窗；主窗不接不交不改。';
const wrongSideDetail = '你这个副窗拿的是「别线」线；这张单挂在「交付」线上，归那条线上的副窗。';

test('the shared window verdict reads only the passed window, order, operation, and body', () => {
  assert.deepEqual(orderWindowError({ id: 'main' }, held, 'accept', {}), {
    error: 'order_held_by_side', detail: mainDetail,
  });
  assert.equal(orderWindowError({ side: { parentThread: held.thread } }, held, 'accept', {}), null);
  assert.equal(orderWindowError({ id: 'main' }, { ...held, thread: null }, 'accept', {}), null);
});

test('only the side window on the order thread may perform protected writes', () => {
  const { scopedTokens, guard } = fixture();
  for (const [agent, detail] of [['main', mainDetail], ['wrong-side', wrongSideDetail]]) {
    const res = response();
    assert.equal(guard.enforce(request(scopedTokens, agent), res, held, 'accept'), false);
    assert.deepEqual({ status: res.statusCode, body: res.body }, {
      status: 409, body: { error: 'order_held_by_side', detail },
    });
  }
  assert.equal(guard.enforce(
    request(scopedTokens, 'right-side'), response(), held, 'accept',
  ), true);
});

test('the guard owns the protected operation matrix', () => {
  const { scopedTokens, guard } = fixture();
  const cases = [
    ['accept', 'assigned', {}, false],
    ['unfreeze', 'auditing', {}, false],
    ['transition', 'draft', { to_status: 'in_progress' }, false],
    ['transition', 'assigned', { to_status: 'in_progress' }, false],
    ['transition', 'rejected', { to_status: 'in_progress' }, false],
    ['transition', 'in_progress', { to_status: 'submitted' }, false],
    ['transition', 'submitted', { to_status: 'auditing' }, false],
    ['transition', 'submitted', { to_status: 'rejected' }, false],
    ['transition', 'auditing', { to_status: 'pending_restart' }, true],
    ['transition', 'auditing', { to_status: 'closed' }, true],
    ['transition', 'auditing', { to_status: 'closed', cancelled: true }, true],
    ['transition', 'auditing', { to_status: 'closed', cancelled: true, git_branch: 'overwrite' }, false],
    ['transition', 'in_progress', { to_status: 'paused', git_branch: 'overwrite' }, false],
    ['transition', 'paused', { to_status: 'in_progress' }, true],
    ['transition', 'in_progress', { to_status: 'closed' }, true],
    ['pause', 'in_progress', {}, true],
  ];
  for (const [operation, status, body, allowed] of cases) {
    const res = response();
    const order = { ...held, status };
    assert.equal(guard.enforce(
      request(scopedTokens, 'main', body), res, order, operation,
    ), allowed, `${operation} ${status} -> ${body.to_status || '-'}`);
  }
});

for (const [status, to_status] of [
  ['auditing', 'accepted'], ['auditing', 'rejected'], ['accepted', 'pending_restart'],
  ['accepted', 'closed'], ['accepted', 'rejected'],
]) {
  test(`threaded ${status} → ${to_status} only lets the matching side window proceed`, () => {
    const { scopedTokens, guard } = fixture();
    const order = { ...held, status };
    const res = response();
    assert.equal(guard.enforce(request(scopedTokens, 'main', { to_status }), res, order, 'transition'), false);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error, 'order_held_by_side');
    assert.equal(guard.enforce(request(scopedTokens, 'right-side', { to_status }), response(), order, 'transition'), true);
  });
}

test('unthreaded orders and non-window callers are outside the side-window guard', () => {
  const { scopedTokens, guard } = fixture();
  const direct = request(scopedTokens, 'main');
  assert.equal(guard.enforce(direct, response(), { ...held, thread: null }, 'accept'), true);
  assert.equal(guard.enforce({ body: {}, mousecrewAuth: { kind: 'server' } },
    response(), held, 'accept'), true);

  const unparented = scopedTokens.create('main', { scope: 'crew-delegation' });
  assert.equal(guard.enforce({
    body: {}, mousecrewAuth: { kind: 'scoped', token: unparented, scope: 'crew-delegation' },
  }, response(), held, 'accept'), true);
});
