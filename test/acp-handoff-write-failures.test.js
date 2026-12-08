'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { alive, assertWindowsCommandExited, background, currentSessionFile, fixture, fs, pending, rows, stopOwner, until } = require('./acp-handoff-fixture.cjs');

test('表三 后台正常退出 × 清单子进程在跑 / exit hook真回收', async t => {
  const r = await pending(t); r.configure({ hangModels: true });
  const owner = await background(t, r, 'B', { hangingCatalog: true });
  const pid = await until(() => rows(r.wire).find(row => row.kind === 'models')?.pid);
  assert.equal(alive(pid), true);
  await stopOwner(owner);
  await until(() => !alive(pid));
  await assertWindowsCommandExited(r.command, pid);
  assert.equal(owner.exitCode, 0);
});

for (const mode of ['no_file', 'empty_file', 'invalid_file', 'stale_file', 'failure', 'timeout']) {
  for (const action of ['换脑子', '手点换窗', '自动换窗']) {
    test(`Kiro写交接失败 ${mode} × ${action}：沿原重写、机械/fallback/skipped`, async t => {
      const r = fixture(t); await r.warm();
      const previous = r.saved().localSessionId;
      r.configure(mode === 'failure' ? { promptError: true } : { handoffMode: mode });
      const result = action === '换脑子' ? await r.switchTo('pi', { timeoutMs: 2000 })
        : await r.wash({ auto: action === '自动换窗', timeoutMs: 2000 });
      const rewritten = !['failure', 'timeout'].includes(mode);
      const reason = mode === 'failure' ? (action === '换脑子' ? 'failed' : 'wash_failed') : mode;
      assert.equal(r.handoffs().length, rewritten ? 2 : 1);
      assert.equal(result.reason, reason);
      if (action === '换脑子') {
        assert.deepEqual([result.ok, result.carried], [true, 'mechanical']);
        assert.equal(r.cfg.runner, 'pi');
        const content = fs.readFileSync(currentSessionFile(fs, r.cfg, r.rt), 'utf8');
        assert.ok(content.includes('上一个模型没写成交接'));
        assert.ok(content.includes(`原因：${reason}`));
      } else {
        assert.deepEqual([result.status, result.washed], [action === '自动换窗' ? 'skipped' : 'fallback', false]);
        assert.equal(r.saved().localSessionId === previous, action === '自动换窗');
        assert.equal(r.rt.currentOpeningHandoffFile(), null);
        assert.deepEqual(r.washes.map(row => row.phase), ['start', ...(rewritten ? ['rewrite'] : []),
          action === '自动换窗' ? 'skipped' : 'fallback']);
        if (rewritten) assert.equal(r.washes.find(row => row.phase === 'rewrite').reason, mode);
      }
    });
  }
}

