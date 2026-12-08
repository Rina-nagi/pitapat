'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, commandProxy, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('旧未登记资格不能终止本次已登记的推送：首轮断网后下一轮done', async t => {
  const state = { interrupt: false, blocked: 0, results: [] };
  const f = await copyFixture(t, { bridgeBase: h => commandProxy(t, h, (req, res) => {
    if (!state.interrupt || req.method !== 'GET' || req.url !== `/api/mouse-files/${MOUSE}`) return false;
    state.blocked++;
    req.socket.destroy();
    return true;
  }) });
  const sync = f.member.ctx.manager.deps.homeFilesSync;
  assert.deepEqual(await sync.sync('copy-member', null), { enabled: false });
  const before = await f.member.call('GET', '/api/workspaces/copy-member/docs-sync');
  assert.equal(before.body.enabled, false);
  assert.equal(before.body.error, 'http_404');
  assert.equal((await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body.error, 'not_registered');
  const original = sync.sync.bind(sync);
  t.mock.method(sync, 'sync', (...args) => {
    state.interrupt = state.results.length === 0;
    return original(...args).then(result => {
      state.results.push(result);
      return result;
    }).finally(() => { state.interrupt = false; });
  });
  const started = await f.start('new');
  const result = await f.done(started.id);
  assert.ok(state.blocked > 0, '首轮必须真正走过被中断的成员HTTP读取');
  assert.equal(result.state, 'done', JSON.stringify(result));
  const rounds = JSON.stringify(state.results);
  assert.deepEqual(state.results[0], { enabled: false, error: 'network' }, rounds);
  assert.deepEqual(state.results.at(-1), { enabled: true }, rounds);
  for (const retried of state.results.slice(1, -1)) {
    assert.ok(['timeout', 'disconnected', 'network'].includes(retried.error), `中间多出来的轮只能是copySync会重试的超时/断线/断网：${rounds}`);
  }
  await f.assertFiles(result.workspaceId);
});

test('登记前在途的未登记回包不能终止本次推送：旧轮退场后重新读并done', async t => {
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  const state = { hold: true, entered: false, pendingAtEntry: false };
  t.after(() => release.resolve());
  const f = await copyFixture(t, { bridgeBase: h => commandProxy(t, h, (req, res) => {
    if (!state.hold || req.method !== 'GET' || req.url !== `/api/mouse-files/${MOUSE}`) return false;
    state.hold = false;
    void (async () => {
      const reply = await h.call('GET', req.url, undefined, { token: req.headers.authorization.slice('Bearer '.length) });
      captured.resolve(reply);
      await release.promise;
      if (!res.destroyed) { res.writeHead(reply.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply.body)); }
    })().catch(error => {
      captured.reject(error);
      if (!res.destroyed) { res.writeHead(502); res.end('{"error":"fixture_proxy_failed"}'); }
    });
    return true;
  }) });
  const sync = f.member.ctx.manager.deps.homeFilesSync;
  const stale = sync.sync('copy-member', null);
  const before = await captured.promise;
  assert.equal(before.status, 404);
  assert.equal(before.body.error, 'not_registered');
  assert.equal(sync.pending.get('copy-member')?.promise, stale);
  const copy = sync.copySync.bind(sync);
  t.mock.method(sync, 'copySync', (...args) => {
    state.entered = true;
    state.pendingAtEntry = sync.pending.get('copy-member')?.promise === stale;
    const work = copy(...args);
    release.resolve();
    return work;
  });
  const started = await f.start('new');
  const result = await f.done(started.id);
  assert.equal(state.entered, true, '必须经过实际推送命令的copySync入口');
  assert.equal(state.pendingAtEntry, true, '推送进来时登记前的真实读取仍须在途');
  assert.deepEqual(await stale, { enabled: false });
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId);
});

test('等待诊断：成员已关闭仍保留家job的HTTP状态、state、step和error', async t => {
  const f = await copyFixture(t);
  const started = await f.start('new');
  await f.member.close();
  let diagnostic;
  await assert.rejects(f.wait(() => f.job(started.id), () => false, '成员关闭后的等待'), error => {
    assert.ok(error.message.startsWith('成员关闭后的等待: '));
    diagnostic = JSON.parse(error.message.slice('成员关闭后的等待: '.length));
    return true;
  });
  const job = await f.job(started.id);
  assert.deepEqual(diagnostic.job, { status: 200, state: job.state, step: job.step, error: job.error });
});
