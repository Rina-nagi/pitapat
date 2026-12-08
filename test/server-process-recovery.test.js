'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadServerProcess, child, flush } = require('./server-process-fixture.cjs');

const incident = { lastHealthyAt: '2026-12-05T00:00:00.000Z', stuckForMs: 60_000 };

function recovery(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-05T00:00:00.000Z') });
  let elapsed = 0;
  let wallOffset = 0;
  class WallDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.now() + wallOffset])); }
    static now() { return Date.now() + wallOffset; }
  }
  const children = [];
  const stops = [];
  const reads = [];
  const state = loadServerProcess({
    setTimer: setTimeout,
    DateImpl: WallDate,
    performanceImpl: { now: () => elapsed },
    fetchImpl: options.fetchImpl,
    getAppMetrics: () => {
      reads.push(elapsed);
      return options.metrics({ pid: children.at(-1).pid, elapsed });
    },
    forkImpl: () => {
      const current = child(5000 + children.length);
      current.kill = () => { stops.push(elapsed); current.emit('exit', 0); };
      children.push(current);
      return current;
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  server.port = 4321;
  server.ensureWindow = () => {};
  t.after(() => server.stop());
  return {
    ...state, server, children, stops, reads,
    async start() {
      server.launch();
      const current = children.at(-1);
      current.emit('spawn');
      await flush();
      return current;
    },
    shiftWall(ms) { wallOffset += ms; },
    async advance(ms) { elapsed += ms; t.mock.timers.tick(ms); await flush(); },
  };
}

for (const [label, uptime, expected] of [
  ['ready 后 4 分 59 秒', 299_000, 2],
  ['ready 后满 5 分钟', 300_000, 1],
]) {
  test(`${label}普通退出：下一次计数是 ${expected}`, async t => {
    const f = recovery(t);
    f.server.crashes = 1;
    const current = await f.start();
    assert.equal(f.server.status.state, 'ready');
    await f.advance(uptime);
    current.emit('exit', 7);
    assert.equal(f.server.crashes, expected);
    assert.equal(f.server.status.state, 'restarting');
    assert.equal(f.server.deviceStatus().failure, null);
  });

  test(`${label}卡死强杀：报告和退出使用同一次计数 ${expected}`, async t => {
    const f = recovery(t);
    f.server.crashes = 1;
    const current = await f.start();
    await f.advance(uptime);
    f.server._backendStuck(incident);
    assert.deepEqual(f.kills, [[current.pid, 'SIGKILL']]);
    assert.equal(f.server.pendingStuckReport.crashCount, expected);
    assert.equal(f.server.crashes, 1, 'onExit 之前不额外计一次');
    if (uptime < 300_000) await f.advance(1_000);
    current.emit('exit', null);
    assert.equal(f.server.crashes, expected, '退出事件跨过五分钟也沿用这次强杀的计数');
    assert.equal(f.server.pendingStuckReport.crashCount, f.server.crashes);
    assert.equal(f.server.status.state, 'restarting');
  });
}

for (const stuck of [false, true]) {
  test(`连续三次很快${stuck ? '卡死强杀' : '普通退出'}仍放弃，菜单重启清零`, async t => {
    const f = recovery(t);
    for (let index = 0; index < 3; index += 1) {
      const current = await f.start();
      if (stuck) {
        f.server._backendStuck(incident);
        assert.equal(f.server.pendingStuckReport.crashCount, index + 1);
      }
      current.emit('exit', 7);
      assert.equal(f.server.crashes, index + 1);
      assert.equal(f.server.status.state, index === 2 ? 'error' : 'restarting');
    }
    assert.equal(f.server.deviceStatus().failure.kind, 'unknown');
    for (let index = 1; index < f.reads.length; index += 1) {
      assert.ok(f.reads[index] - f.reads[index - 1] >= f.BackendStartup.SAMPLE_INTERVAL_MS,
        '快速代际切换也不能每秒读多次进程度量');
    }
    await f.server.restart();
    await flush();
    assert.equal(f.server.crashes, 0);
    assert.equal(f.server.status.state, 'ready');
  });
}

const cpuCases = [
  { name: '累计 CPU 一直上涨', expected: 60_000, cpu: elapsed => elapsed / 1_000 },
  { name: '累计 CPU 从头不涨', expected: 15_000, cpu: () => 2 },
  { name: '累计 CPU 只冒小于门槛的零头', expected: 15_000, cpu: elapsed => 2 + elapsed / 1_000_000 },
  { name: '累计 CPU 先涨十秒再停止', expected: 25_000, cpu: elapsed => Math.min(elapsed, 10_000) / 1_000 },
  { name: '度量找不到后台 pid', expected: 60_000, metrics: () => [{ pid: 9999, cpu: { cumulativeCPUUsage: 0 } }] },
  { name: '度量没有累计 CPU 字段', expected: 60_000, metrics: ({ pid }) => [{ pid, cpu: { percentCPUUsage: 0 } }] },
  { name: '读取度量抛错', expected: 60_000, metrics: () => { throw new Error('metrics unavailable'); } },
];

for (const scenario of cpuCases) {
  test(`${scenario.name}：在规定期限停后台、第三次计为 health_timeout`, async t => {
    const f = recovery(t, {
      fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      metrics: scenario.metrics || (({ pid, elapsed }) => [{ pid, cpu: { cumulativeCPUUsage: scenario.cpu(elapsed) } }]),
    });
    f.server.crashes = 2;
    await f.start();
    const interval = f.BackendStartup.SAMPLE_INTERVAL_MS;
    const limit = scenario.expected + interval;
    while (!f.stops.length) {
      assert.equal(f.server.crashes, 2);
      assert.equal(f.server.status.state, 'starting');
      const elapsed = Date.now() - Date.parse('2026-12-05T00:00:00.000Z');
      assert.ok(elapsed < limit, `等开机超时，已等 ${elapsed}ms，最后采样 ${JSON.stringify(f.reads)}`);
      await f.advance(interval);
    }
    assert.equal(f.stops.length, 1);
    assert.ok(f.stops[0] >= scenario.expected, `不能早判：${f.stops[0]} < ${scenario.expected}`);
    assert.ok(f.stops[0] <= limit, `最多晚一个采样间隔：${f.stops[0]} > ${limit}`);
    assert.equal(f.server.crashes, 3);
    assert.equal(f.server.status.state, 'error');
    assert.equal(f.server.deviceStatus().failure.kind, 'health_timeout');
    assert.ok(f.reads.length > 0);
    for (let index = 1; index < f.reads.length; index += 1) {
      assert.ok(f.reads[index] - f.reads[index - 1] >= interval, '每秒最多读一次进程度量');
    }
    t.diagnostic(`${scenario.name}：${f.stops[0]}ms 判开机超时，crashes=${f.server.crashes}，kind=health_timeout`);
  });
}

for (const shift of [-300_000, 300_000]) {
  for (const stuck of [false, true]) {
    test(`系统钟跳${shift}ms不改变实际存活时长，${stuck ? '强杀' : '普通退出'}仍按五分钟计数`, async t => {
      const f = recovery(t);
      f.server.crashes = 1;
      let current = await f.start();
      await f.advance(1_000);
      f.shiftWall(shift);
      if (stuck) {
        f.server._backendStuck(incident);
        assert.equal(f.server.pendingStuckReport.crashCount, 2);
      }
      current.emit('exit', 7);
      assert.equal(f.server.crashes, 2, '实际只活一秒，校时不能清掉连续崩溃计数');
      current = await f.start();
      await f.advance(300_000);
      f.shiftWall(shift);
      if (stuck) {
        f.server._backendStuck(incident);
        assert.equal(f.server.pendingStuckReport.crashCount, 1);
      }
      current.emit('exit', 7);
      assert.equal(f.server.crashes, 1, '实际活满五分钟，校时也不能阻止重数');
    });
  }

  test(`开机一秒的健康回包在系统钟跳${shift}ms后仍进入ready`, async t => {
    let answer;
    const f = recovery(t, { fetchImpl: () => new Promise(resolve => { answer = resolve; }) });
    const current = await f.start();
    await f.advance(1_000);
    f.shiftWall(shift);
    answer({ ok: true, json: async () => ({ ok: true, version: 'clock-safe' }) });
    await flush();
    assert.equal(f.server.process, current);
    assert.equal(f.server.status.state, 'ready');
    assert.equal(f.server.version, 'clock-safe');
    assert.equal(f.stops.length, 0);
  });

  test(`系统钟跳${shift}ms后静默仍按实际十五秒判超时`, async t => {
    const f = recovery(t, {
      fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      metrics: ({ pid }) => [{ pid, cpu: { cumulativeCPUUsage: 0 } }],
    });
    f.server.crashes = 2;
    await f.start();
    await f.advance(1_000);
    f.shiftWall(shift);
    const interval = f.BackendStartup.SAMPLE_INTERVAL_MS;
    while (!f.stops.length) {
      const waited = f.reads.at(-1);
      assert.ok(waited < 15_000 + interval, `等静默超时，已等${waited}ms，采样${f.reads}`);
      await f.advance(interval);
    }
    assert.ok(f.stops[0] >= 15_000 && f.stops[0] <= 15_000 + interval);
    assert.equal(f.server.crashes, 3);
    assert.equal(f.server.deviceStatus().failure.kind, 'health_timeout');
  });
}

for (const lateBy of [0, 20]) {
  for (const cpuPerWindow of [0.099, 0.101]) {
    test(`每次采样迟${lateBy}ms、十五秒累计CPU涨${cpuPerWindow}秒：样本证明静默才判`, async t => {
      const f = recovery(t, {
        fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
        metrics: ({ pid, elapsed }) => [{ pid, cpu: { cumulativeCPUUsage: elapsed / 15_000 * cpuPerWindow } }],
      });
      f.server.crashes = 2;
      await f.start();
      const interval = f.BackendStartup.SAMPLE_INTERVAL_MS;
      const step = interval + lateBy;
      await f.advance(step);
      assert.equal(f.reads.length, 1, '先拿到实际的首个累计CPU样本');
      const idle = lateBy === 0 && cpuPerWindow < f.BackendStartup.MIN_CPU_SECONDS;
      const earliest = idle ? f.reads[0] + f.BackendStartup.IDLE_TIMEOUT_MS : f.BackendStartup.MAX_WAIT_MS;
      let waited = step;
      while (!f.stops.length) {
        assert.ok(waited < earliest + interval, `等CPU窗口判定，已等${waited}ms，采样${f.reads}`);
        const advance = Math.min(step, earliest + interval - waited);
        waited += advance;
        await f.advance(advance);
      }
      assert.ok(f.stops[0] >= earliest && f.stops[0] <= earliest + interval);
      if (idle) {
        const fullWindows = f.reads.filter(at => at - f.reads[0] >= f.BackendStartup.IDLE_TIMEOUT_MS);
        assert.equal(fullWindows.length, 1, '首个能证明静默的样本当场判，不再等一轮');
      }
      assert.equal(f.server.crashes, 3);
      assert.equal(f.server.deviceStatus().failure.kind, 'health_timeout');
      t.diagnostic(`迟${lateBy}ms、CPU每十五秒涨${cpuPerWindow}秒：${f.stops[0]}ms判health_timeout`);
    });
  }
}

for (const burstStart of [1_100, 1_800]) {
  test(`120ms CPU突发在${burstStart}ms：边界分不清仍接住16.50秒健康回包`, async t => {
    let answer;
    const cpuAt = elapsed => Math.max(0, Math.min(elapsed - burstStart, 120)) / 1_000;
    const f = recovery(t, {
      fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
        answer = resolve;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      metrics: ({ pid, elapsed }) => [{ pid, cpu: { cumulativeCPUUsage: cpuAt(elapsed) } }],
    });
    f.server.crashes = 2;
    const current = await f.start();
    const step = f.BackendStartup.SAMPLE_INTERVAL_MS + 20;
    let waited = 0;
    while (!f.reads.length || f.reads.at(-1) - f.reads[0] < f.BackendStartup.IDLE_TIMEOUT_MS) {
      assert.ok(waited < f.BackendStartup.IDLE_TIMEOUT_MS + 2 * step,
        `等完整采样窗口，已等${waited}ms，采样${f.reads}`);
      await f.advance(step);
      waited += step;
    }
    assert.equal(cpuAt(f.reads[0]), 0);
    assert.ok(f.reads.slice(1).every(at => cpuAt(at) === 0.12), '两种突发的累计采样值相同');
    assert.equal(f.stops.length, 0, '样本不足以证明静默，不能提前杀后台');
    assert.equal(f.server.status.state, 'starting');
    assert.equal(f.server.crashes, 2);
    await f.advance(16_500 - waited);
    answer({ ok: true, json: async () => ({ ok: true, version: 'boundary-safe' }) });
    await flush();
    assert.equal(f.server.process, current);
    assert.equal(f.server.status.state, 'ready');
    assert.equal(f.server.version, 'boundary-safe');
    assert.equal(f.server.crashes, 2);
    assert.equal(f.server.deviceStatus().failure, null);
    assert.equal(f.stops.length, 0);
    t.diagnostic(`突发${burstStart}ms，采样边界真实涨幅${cpuAt(waited) - cpuAt(waited - f.BackendStartup.IDLE_TIMEOUT_MS)}秒，16.50秒ready`);
  });
}

test('CPU 上涨时 healthz 返回就进入 ready，并撤掉开机期限和采样', async t => {
  let healthy = false;
  const f = recovery(t, {
    fetchImpl: async () => ({ ok: healthy, json: async () => ({ ok: true, version: 'recovered' }) }),
    metrics: ({ pid, elapsed }) => [{ pid, cpu: { cumulativeCPUUsage: elapsed / 1_000 } }],
  });
  const current = await f.start();
  for (let tick = 0; tick < 20; tick += 1) await f.advance(f.BackendStartup.SAMPLE_INTERVAL_MS);
  assert.equal(f.server.status.state, 'starting');
  assert.ok(f.reads.length > 0, '先证采样真的在跑');
  healthy = true;
  await f.advance(f.BackendStartup.SAMPLE_INTERVAL_MS);
  assert.equal(f.server.status.state, 'ready');
  assert.equal(f.server.version, 'recovered');
  const sampled = f.reads.length;
  await f.advance(f.BackendStartup.MAX_WAIT_MS + f.BackendStartup.SAMPLE_INTERVAL_MS);
  assert.equal(f.server.process, current);
  assert.equal(f.server.status.state, 'ready');
  assert.equal(f.server.crashes, 0);
  assert.equal(f.server.deviceStatus().failure, null);
  assert.equal(f.stops.length, 0);
  assert.equal(f.reads.length, sampled);
});
