// 窗口行里脑子那部分配置由脑子那一层说（src/lib/runners/window-config.js）；「有哪些脑子、各会
// 什么」问 src/lib/runner-capabilities。这份测试钉住一件事：第四种脑子还没注册时，每个处理窗口
// 配置的口都跟写错名字一样被拒——⛔ 被当成 claude 或 pi 搬键。
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { isRunner, runnerNames, windowBrainNames } = require('../src/lib/runner-capabilities');
const { runnerOf } = require('../src/lib/runners');
const {
  brainOfRow, modelPatch, seatOfWindow, windowConfigKeys, windowRowFor,
} = require('../src/lib/runners/window-config');
const { buildWindowEntry, mouseConfigError } = require('../src/lib/window-entry');
const { sideEntry } = require('../src/lib/window-side-entry');

const UNKNOWN = 'kiro';
const TYPO = 'krio';

test('没注册的脑子：名单里没有，按名字问窗口配置全部拒，跟写错名字一个样', () => {
  for (const name of [UNKNOWN, TYPO]) {
    assert.strictEqual(isRunner(name), false);
    assert.strictEqual(runnerNames().includes(name), false);
    assert.strictEqual(windowBrainNames().includes(name), false);
    for (const ask of [
      () => windowConfigKeys(name),
      () => windowRowFor(name, { body: {}, workDir: '/tmp', id: 'w' }),
      () => brainOfRow({ runner: name }),
      () => seatOfWindow({ runner: name }),
      () => modelPatch(name, {}, 'm'),
    ]) assert.throws(ask, /Unknown runner/);
  }
});

test('开窗：写着没注册脑子的请求被拒，拒绝的理由跟写错名字一模一样', () => {
  const options = { claudeAccountsDir: '/tmp/accounts' };
  const unknown = mouseConfigError({ runner: UNKNOWN }, options);
  assert.ok(unknown, '没注册的脑子要拒');
  assert.strictEqual(unknown, mouseConfigError({ runner: TYPO }, options));
});

test('副窗：模板写着没注册的脑子时被拒，不会按 claude 或 pi 搬键', () => {
  const space = { id: 'ws', workDir: '/tmp/ws', displayName: 'W' };
  const template = {
    id: 'main', displayName: 'M', runner: UNKNOWN, workDir: '/tmp/ws', model: 'm',
  };
  for (const brainSelected of [false, true]) {
    assert.throws(() => sideEntry({
      space, parent: null, mouse: { displayName: 'M' }, template,
      body: null, parentThread: '线程', branch: 'main', brainSelected,
    }), /Unknown runner/);
  }
});

test('照旧：claude 的键和 pi 的段还是原来那几个，pi 段里的会话目录按新窗口算', () => {
  assert.deepStrictEqual(windowConfigKeys('claude'), ['claudeHome', 'cliCommand']);
  assert.deepStrictEqual(windowConfigKeys('pi'), ['pi']);
  const row = windowRowFor('pi', {
    body: { pi: { provider: 'p', model: 'm', env: { A: 'b' } } }, workDir: '/tmp/ws', id: 'w1',
  });
  assert.strictEqual(row.pi.sessionDir, path.join('/tmp/ws', '.mousecrew', 'sessions', 'w1'));
  assert.deepStrictEqual(row.pi.extensions, []);
  assert.deepStrictEqual(row.pi.env, { A: 'b' });
  assert.deepStrictEqual(windowRowFor('pi', { body: {}, workDir: '/tmp/ws', id: 'w1' }), {});
});

test('开窗文件由通用 seat owner 回传：Pi 形状不变，Claude 带上，exec 不带', () => {
  const wakeItems = [{ name: '身份', mode: 'file', path: '/tmp/identity', maxBytes: 9000 }];
  assert.deepStrictEqual(seatOfWindow({
    runner: 'pi', wakeItems,
    pi: { sessionDir: '/tmp/sessions/pi', provider: 'p', model: 'm' },
  }), {
    wakeItems,
    pi: { sessionDir: '/tmp/sessions/pi', provider: 'p', model: 'm' },
  });
  assert.deepStrictEqual(seatOfWindow({
    runner: 'claude', wakeItems, claudeHome: '/tmp/claude', claudeHomeExplicit: true,
  }), {
    wakeItems, claudeHome: '/tmp/claude', claudeHomeExplicit: true,
  });
  assert.deepStrictEqual(seatOfWindow({ runner: 'exec', wakeItems }), {});
});

test('副窗：没挑脑子时 pi 段跟着模板走，会话目录换成新窗口的', () => {
  const space = { id: 'ws', workDir: '/tmp/ws', displayName: 'W' };
  const template = {
    id: 'main', displayName: 'M', runner: 'pi', workDir: '/tmp/ws', model: null,
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/ws/old', extensions: [], args: [] },
  };
  const next = sideEntry({
    space, parent: null, mouse: { displayName: 'M' }, template,
    body: null, parentThread: '线程', branch: 'main', brainSelected: false,
  });
  assert.strictEqual(next.pi.provider, 'p');
  assert.strictEqual(next.pi.sessionDir, path.join('/tmp/ws', '.mousecrew', 'sessions', next.id));
});

test('副窗不继承 Pi 或 Claude 主窗的开窗文件', () => {
  const space = { id: 'ws', workDir: '/tmp/ws', displayName: 'W' };
  const wakeItems = [{ name: '身份', mode: 'file', path: '/tmp/identity', maxBytes: 9000 }];
  const templates = [
    {
      id: 'pi-main', displayName: 'Pi', runner: 'pi', workDir: '/tmp/ws', model: null, wakeItems,
      pi: { provider: 'p', model: 'm', sessionDir: '/tmp/ws/old', extensions: [], args: [] },
    },
    {
      id: 'claude-main', displayName: 'Claude', runner: 'claude', workDir: '/tmp/ws', model: null,
      wakeItems, claudeHome: '/tmp/claude', claudeHomeExplicit: true,
    },
  ];
  for (const template of templates) {
    const next = sideEntry({
      space, parent: null, mouse: { displayName: template.displayName }, template,
      body: null, parentThread: '线程', branch: 'main', brainSelected: false,
    });
    assert.strictEqual(next.wakeItems, undefined);
    const seat = JSON.parse(JSON.stringify(seatOfWindow(next)));
    assert.strictEqual(seat.wakeItems, undefined);
  }
});

test('每种脑子都挂着自己的窗口答案，形状齐——第四种脑子忘了挂会当场红', () => {
  for (const name of runnerNames()) {
    const win = runnerOf(name).window;
    assert.ok(win, `${name} 没挂 .window`);
    assert.ok(Array.isArray(win.keys), `${name}.window.keys 要是数组`);
    for (const fn of ['row', 'request', 'brain', 'seat', 'modelPatch']) {
      assert.strictEqual(typeof win[fn], 'function', `${name}.window.${fn} 要是函数`);
    }
  }
});

test('同一个脑子的判定：claude 的默认账号和账号 X 是两个脑子，挑哪份账号由脑子那层说', () => {
  const { sameBrain } = require('../src/lib/order-brain');
  const brain = account => ({ runner: 'claude', provider: 'claude', model: 'm', ...(account ? { account } : {}) });
  assert.strictEqual(sameBrain(brain(), brain('X')), false);
  assert.strictEqual(sameBrain(brain('X'), brain('X')), true);
  assert.strictEqual(sameBrain(brain(), brain()), true);
});

test('从请求建 pi 行：请求里带着扩展和参数，照旧一个都不留（换脑子也一样）', () => {
  const body = {
    displayName: 'M', runner: 'pi',
    pi: { provider: 'p', model: 'm', extensions: ['example-extension'], args: ['example-arg'] },
  };
  const fresh = buildWindowEntry({ workspace: { id: 'ws', workDir: '/tmp/ws' }, body, id: 'w1' });
  assert.deepStrictEqual(fresh.pi.extensions, []);
  assert.deepStrictEqual(fresh.pi.args, []);
  assert.deepStrictEqual(windowRowFor('pi', { body, workDir: '/tmp/ws', id: 'w2' }).pi.extensions, []);
});

test('副窗继承模板：模板的扩展和参数跟着走（只在继承时保留，不是请求）', () => {
  const space = { id: 'ws', workDir: '/tmp/ws', displayName: 'W' };
  const template = {
    id: 'main', displayName: 'M', runner: 'pi', workDir: '/tmp/ws', model: null,
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/ws/old', extensions: ['ex'], args: ['ar'] },
  };
  const next = sideEntry({
    space, parent: null, mouse: { displayName: 'M' }, template,
    body: null, parentThread: '线程', branch: 'main', brainSelected: false,
  });
  assert.deepStrictEqual(next.pi.extensions, ['ex']);
  assert.deepStrictEqual(next.pi.args, ['ar']);
});

test('副窗挑了新脑子：模板里另一套脑子的专属键不能盖掉这次的选择', () => {
  const space = { id: 'ws', workDir: '/tmp/ws', displayName: 'W' };
  const template = {
    id: 'main', displayName: 'M', runner: 'pi', workDir: '/tmp/ws', model: null,
    cliCommand: 'parent-unused-command',
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/ws/old' },
  };
  const next = sideEntry({
    space, parent: null, mouse: { displayName: 'M' }, template,
    body: { runner: 'claude', cliCommand: 'selected-command', model: 'claude-model' },
    parentThread: '线程', branch: 'main', brainSelected: true,
  });
  assert.strictEqual(next.runner, 'claude');
  assert.strictEqual(next.cliCommand, 'selected-command');
  assert.strictEqual(next.pi, undefined);
});
