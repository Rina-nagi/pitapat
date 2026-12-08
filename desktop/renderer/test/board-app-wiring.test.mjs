import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceHarness, flush } from './device-harness.mjs';
import { text } from './board-test-harness.mjs';

test('App 把 useCrew 的同一份副窗数据与刷新函数递给 BoardPage，打开窗口回调复用 choose', async t => {
  const queued = [{ parent: 'x', thread: '排队想法', count: 0 }];
  const h = await deviceHarness({
    localAndRemote: true,
    sideWindows: { A: { queued, side: { parent: 'main', parentThread: '醒着想法', collected: false } } },
  });
  t.after(h.close);
  const boardCard = h.nodes('A').find(node => node.type === 'button' && text(node).includes('项目与线程'));
  boardCard.props.onClick();
  await flush();
  let page = h.nodes('A').find(node => node.type?.name === 'BoardPage');
  assert.ok(page);
  assert.ok(Array.isArray(page.props.orders));
  assert.equal(typeof page.props.isLocal, 'boolean');
  assert.ok(page.props.bridge);
  assert.equal(page.props.active, true);
  const local = page.props;
  h.select('B');
  page = h.nodes('A').find(node => node.type?.name === 'BoardPage');
  assert.equal(page.props.active, false);
  for (const key of ['api', 'bridge', 'isLocal', 'route']) assert.equal(page.props[key], local[key], key);
  h.select('A');
  page = h.nodes('A').find(node => node.type?.name === 'BoardPage');
  assert.equal(page.props.active, true);
  assert.deepEqual(JSON.parse(JSON.stringify(page.props.queued)), queued);
  assert.equal(page.props.sideWindows[0].side.parentThread, '醒着想法');
  assert.equal(page.props.sideWindowWorkspaces[0].workspace, 'desk');
  const before = h.requests.filter(request => request.route === '/api/side-windows').length;
  await page.props.refreshSideWindows();
  await flush();
  const after = h.requests.filter(request => request.route === '/api/side-windows').length;
  assert.equal(after, before + 1);
  page.props.onOpenWindow('x');
  page = h.nodes('A').find(node => node.type?.name === 'BoardPage');
  assert.equal(page, undefined);
  assert.ok(h.nodes('A').some(node => node.type?.name === 'ConversationHeader'));
});
