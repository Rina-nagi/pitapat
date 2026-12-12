// 每种脑子「会什么」是它自己报的一张表（src/lib/runner-capabilities/<脑子>.js，键和意思在
// src/lib/runner-capabilities/index.js）。这份测试守三件事——每种的表都在、按名字读得到、读出来的
// 值跟现有的行为一样；⛔ 这里不另抄一份表，只钉住别处已经在依赖的那几处。
const test = require('node:test');
const assert = require('node:assert');
const createRunner = require('../src/lib/runners');
const ClaudeRunner = require('../src/lib/runners/claude');
const ExecRunner = require('../src/lib/runners/exec');
const PiRunner = require('../src/lib/runners/pi');
const AcpRunner = require('../src/lib/runners/acp');

const RUNNERS = { claude: ClaudeRunner, exec: ExecRunner, pi: PiRunner, acp: AcpRunner };
const ENUMS = {
  backgroundRunTool: ['background_run', 'Bash 后台', ''],
  backgroundStopTool: ['background_stop', 'TaskStop', ''],
  backgroundWake: ['queue', 'self', 'none'],
  contextUsage: ['tokens', 'percent', 'none'],
  interjectMode: ['steer', 'followup', 'none'],
};

test('每种脑子报的是自己类上那张表，按名字读不用建实例、不用起进程', () => {
  for (const [name, Runner] of Object.entries(RUNNERS)) {
    const table = createRunner.capabilitiesFor(name);
    assert.strictEqual(table, Runner.capabilities, `${name} 按名字读到的不是它类上那张表`);
    assert.ok(Object.isFrozen(table), `${name} 的表要冻住，别处改了它就会悄悄变成另一种说法`);
  }
});

test('四种脑子报的键一模一样，谁也没漏', () => {
  const keys = Object.keys(createRunner.capabilitiesFor('pi')).sort();
  assert.ok(keys.length > 0);
  for (const name of Object.keys(RUNNERS)) {
    assert.deepStrictEqual(Object.keys(createRunner.capabilitiesFor(name)).sort(), keys, `${name} 报的键跟 pi 不一样`);
  }
});

test('每个值都是布尔或那几种固定的说法，没有第三种形状', () => {
  for (const name of Object.keys(RUNNERS)) {
    for (const [key, value] of Object.entries(createRunner.capabilitiesFor(name))) {
      const allowed = ENUMS[key];
      if (allowed) assert.ok(allowed.includes(value), `${name}.${key} 只能是 ${allowed.join(' / ')}，现在是 ${JSON.stringify(value)}`);
      else assert.strictEqual(typeof value, 'boolean', `${name}.${key} 要布尔，现在是 ${JSON.stringify(value)}`);
    }
  }
});

test('persistent 跟原来一样：claude、pi 一个进程留着，exec 一次一条命令', () => {
  assert.strictEqual(createRunner.capabilitiesFor('claude').persistent, true);
  assert.strictEqual(createRunner.capabilitiesFor('pi').persistent, true);
  assert.strictEqual(createRunner.capabilitiesFor('acp').persistent, true);
  assert.strictEqual(createRunner.capabilitiesFor('exec').persistent, false);
});

test('实例读到的 persistent 就是表里那个——现有的调用点不用改', () => {
  for (const [name, Runner] of Object.entries(RUNNERS)) {
    const runner = new Runner({ id: 'test-capabilities', runner: name, workDir: '/tmp', pi: {}, claude: {}, acp: { provider: 'kiro' }, exec: { command: 'cat', args: [] } });
    assert.strictEqual(runner.persistent, Runner.capabilities.persistent, `${name} 实例跟表说的不一样`);
  }
});

test('三种脑子各报了什么：exec 全不会；claude 和 pi 的行为与工具不同处有明确声明', () => {
  const claude = createRunner.capabilitiesFor('claude');
  const pi = createRunner.capabilitiesFor('pi');
  const exec = createRunner.capabilitiesFor('exec');
  for (const [key, value] of Object.entries(exec)) {
    const expected = key.endsWith('Tool') ? '' : ENUMS[key] ? 'none' : false;
    assert.strictEqual(value, expected, `exec.${key} 要 ${JSON.stringify(expected)}，现在是 ${JSON.stringify(value)}`);
  }
  const differ = Object.keys(pi).filter((key) => pi[key] !== claude[key]).sort();
  assert.deepStrictEqual(differ, ['accountSelection', 'autoCompact', 'backgroundRunTool', 'backgroundStopTool', 'backgroundWake', 'claudeDocs', 'compactionCount', 'fixedContextLimit', 'interjectMode', 'interjectOnSlashCommand', 'liveCommandList', 'liveQuota', 'modelRequired']);
  assert.strictEqual(claude.accountSelection, true);
  assert.strictEqual(pi.accountSelection, false);
  assert.strictEqual(exec.accountSelection, false);
  assert.strictEqual(pi.modelRequired, true);
  assert.strictEqual(claude.modelRequired, false);
  assert.strictEqual(claude.fixedContextLimit, true);
  assert.strictEqual(pi.fixedContextLimit, false);
  assert.strictEqual(pi.interjectMode, 'steer');
  assert.strictEqual(claude.interjectMode, 'followup');
});

test('liveQuota belongs to brains that can be asked for quota on demand', () => {
  assert.strictEqual(createRunner.capabilitiesFor('pi').liveQuota, true);
  assert.strictEqual(createRunner.capabilitiesFor('claude').liveQuota, false);
  assert.strictEqual(createRunner.capabilitiesFor('exec').liveQuota, false);
});

test('retract is available only for pi and claude', () => {
  const sessions = require('../src/lib/runners/retract-sessions');
  assert.deepStrictEqual(Object.keys(sessions).sort(), createRunner.runnerNames().sort());
  for (const name of createRunner.runnerNames()) {
    assert.strictEqual(!!sessions[name], createRunner.capabilitiesFor(name).retract);
  }
  assert.strictEqual(createRunner.capabilitiesFor('pi').retract, true);
  assert.strictEqual(createRunner.capabilitiesFor('claude').retract, true);
  assert.strictEqual(createRunner.capabilitiesFor('acp').retract, false);
  assert.strictEqual(createRunner.capabilitiesFor('exec').retract, false);
});

test('modelTurns belongs to model-backed brains, not one-shot commands', () => {
  assert.strictEqual(createRunner.capabilitiesFor('claude').modelTurns, true);
  assert.strictEqual(createRunner.capabilitiesFor('pi').modelTurns, true);
  assert.strictEqual(createRunner.capabilitiesFor('acp').modelTurns, true);
  assert.strictEqual(createRunner.capabilitiesFor('exec').modelTurns, false);
});