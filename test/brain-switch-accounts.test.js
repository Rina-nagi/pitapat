'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { unspawnedStatus } = require('../src/lib/agent-runtime');
const { currentSessionFile } = require('../src/lib/session-handoff');
const { fixture, until, seatText, openingRows } = require('./brain-switch-fixture.cjs');

test('换到另一个 Claude 号且有内容：从交接开始，新号那边没有老号的会话文件', async t => {
  const f = fixture(t, { accounts: true });
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.deepEqual([result.ok, result.carried, result.crossedAccount], [true, 'handoff', true]);
  assert.equal(fs.existsSync(path.join(f.accountB, path.relative(f.accountA, f.oldFile))), false);
  assert.equal(f.manager.runtime('switcher').cfg.claudeHome, f.accountB);
  const current = f.manager.runtime('switcher');
  const file = currentSessionFile(fs, current.cfg, current);
  assert.ok(file.startsWith(`${f.accountB}${path.sep}`));
  assert.ok(!fs.readFileSync(file, 'utf8').includes(f.transcriptMarker));
});

test('换到另一个 Claude 号：新号 projects/ 下没有任何带老号 accountUuid 的会话', async t => {
  const f = fixture(t, { accounts: true });
  const uuid = '9f9e9d9c-1111-2222-3333-444455556666';
  fs.appendFileSync(f.oldFile, `${JSON.stringify({ type: 'session-owner', accountUuid: uuid })}\n`);
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.equal(result.carried, 'handoff');
  const seen = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else seen.push(full);
    }
  };
  walk(path.join(f.accountB, 'projects'));
  assert.ok(seen.length > 0, '新号那边确实造了新会话');
  for (const file of seen) assert.ok(!fs.readFileSync(file, 'utf8').includes(uuid), `${file} 带着老号的 accountUuid`);
});

test('换到另一个号的交接：开窗摘要里没有老号会话的路径', async t => {
  const f = fixture(t, { accounts: true });
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.equal(result.carried, 'handoff');
  const summary = f.summary();
  assert.ok(summary.includes(f.marker), '交接本身照旧带过去');
  assert.equal(summary.includes(f.accountA), false, '老号的目录不该出现');
  assert.equal(summary.includes(f.oldFile), false);
  assert.equal(summary.includes('完整记录'), false);
});

test('同号换脑子：交接摘要（Pi 窗口还有文件头）照旧写着老号那份完整记录', async t => {
  const claudeToPi = fixture(t);
  const first = await claudeToPi.service.switchManual('switcher', claudeToPi.target);
  assert.deepEqual([first.carried, first.crossedAccount], ['handoff', false]);
  assert.ok(claudeToPi.summary().includes(`上一个会话的完整记录在：${claudeToPi.oldFile}。`));

  const piToClaude = fixture(t, { runner: 'pi' });
  const second = await piToClaude.service.switchManual('switcher', piToClaude.target);
  assert.deepEqual([second.carried, second.crossedAccount], ['handoff', false]);
  const opened = fs.readFileSync(piToClaude.manager.runtime('switcher').currentOpeningHandoffFile(), 'utf8');
  assert.match(opened, new RegExp(`^> 会话 .* · 完整记录 ${piToClaude.oldFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});

test('换到另一个号的机械摘要：只说没成交接和记录留在原号那边，不写老号路径也不带搜索路径', async t => {
  const f = fixture(t, { accounts: true });
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'held']);
  const summary = f.summary();
  assert.ok(summary.includes('上一个模型没写成交接'));
  assert.ok(summary.includes('上一个会话的记录留在上一个号那边，没带过来。'));
  assert.equal(summary.includes(f.accountA), false);
  assert.equal(summary.includes(f.oldFile), false);
  assert.equal(summary.includes('{{full}}'), false);
  assert.match(summary, /mousecrew-recall <要找的词>\s+搜/, '搜索那一句只落到工作区自己的话上');
});

test('按额度停着、预写在手：换号成功以后发「有交接」那句开窗提醒', async t => {
  const f = fixture(t, { prewrite: true });
  await f.runtime.send('warm-up');
  await until(() => f.manager.readyHandoffPrewrite('switcher', f.runtime), f.diagnostic);
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['prewrite', null]);
  assert.equal(f.events.at(-1).wasWorking, true);
  await until(() => openingRows(f).length === 1, f.diagnostic);
  assert.equal(openingRows(f)[0].text, seatText('opening-message.md'));
  assert.equal(openingRows(f)[0].runner, f.target.runner);
});

test('按额度停着、交接没写成：发「没带交接」那句，叫它自己核现场', async t => {
  const f = fixture(t);
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', f.target);
  assert.deepEqual([result.carried, result.reason], ['mechanical', 'held']);
  await until(() => openingRows(f).length === 1, f.diagnostic);
  assert.equal(openingRows(f)[0].text, seatText('opening-no-handoff.md'));
});

test('同号换脑子（continued）也是没带交接那句', async t => {
  const f = fixture(t, { runner: 'pi' });
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' } });
  assert.equal(result.carried, 'continued');
  await until(() => openingRows(f).length === 1, f.diagnostic);
  assert.equal(openingRows(f)[0].text, seatText('opening-no-handoff.md'));
});

test('换号前就闲着的窗：换完不叫醒', async t => {
  const f = fixture(t);
  const result = await f.service.switchManual('switcher', f.target);
  assert.equal(result.carried, 'handoff');
  assert.equal(f.events.at(-1).wasWorking, false);
  await f.manager.runtime('switcher').send('after');
  await until(() => f.received().some(row => row.text === 'after'));
  assert.equal(openingRows(f).length, 0);
});

test('换号失败：不叫醒', async t => {
  const f = fixture(t, { serviceDeps: { forge() { throw new Error('fake forge failed'); } } });
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const waiting = f.runtime.send('after', { source: 'group' });
  const result = await f.service.switchManual('switcher', f.target);
  assert.equal(result.ok, false);
  assert.equal(f.events.at(-1).ok, false);
  f.runtime.releaseHumanReviewHold({ resume: true });
  assert.equal((await waiting).text, 'after');
  await until(() => f.received().some(row => row.text === 'after'));
  assert.equal(openingRows(f).length, 0);
});

test('按额度自动换号：发起那一刻在干活，换完叫醒', async t => {
  const f = fixture(t);
  await f.runtime.send('warm-up');
  f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:background',
    tasks: [{ task_id: 'task-a', task_type: 'local_agent' }] })}\n`);
  await until(() => f.runtime.backgroundTaskCount() === 1);
  assert.equal(f.service.queue('switcher', f.target, { by: 'quota' }).queued, true);
  f.runtime.proc.stdin.write(`${JSON.stringify({ type: 'fixture:background', tasks: [] })}\n`);
  await until(() => f.events.some(event => event.ok === true));
  assert.equal(f.events.find(event => event.ok === true).wasWorking, true);
  await until(() => openingRows(f).length === 1, f.diagnostic);
  assert.equal(openingRows(f)[0].text, seatText('opening-message.md'));
});

test('额度到线自动换到另一个号：请求里带了继续，也走交接、不碰老号会话', async t => {
  const f = fixture(t, { accounts: true });
  assert.equal(f.service.queue('switcher', { runner: 'claude', claudeHome: f.accountB, sessionCarry: 'continue' }, { by: 'quota' }).queued, true);
  await until(() => f.events.some(event => event.carried && event.by === 'quota'));
  assert.equal(f.events.find(event => event.carried && event.by === 'quota').carried, 'handoff');
  assert.equal(fs.existsSync(path.join(f.accountB, path.relative(f.accountA, f.oldFile))), false);
});

test('manager 状态：没起进程的窗口也带 claudeAccount（显式号），默认号不带', async t => {
  const f = fixture(t, { accounts: true });
  f.manager.add(normalizeAgent({ id: 'idle-a', transport: 'local', runner: 'claude', claudeHome: f.accountB, claudeHomeExplicit: true, workDir: f.dir, permissions: 'never', idleTimeoutMs: 60_000 }));
  const status = f.manager.status()['idle-a'];
  assert.equal(status.state, 'unspawned');
  assert.equal(status.claudeAccount, path.basename(f.accountB));
  assert.deepEqual(f.manager.status()['idle-a'].queueLength, 0);
  f.manager.add(normalizeAgent({ id: 'idle-plain', transport: 'local', runner: 'claude', workDir: f.dir, permissions: 'never', idleTimeoutMs: 60_000 }));
  assert.equal(f.manager.status()['idle-plain'].claudeAccount, undefined);
});

test('窗口状态：别的号带 claudeAccount，默认号不带', async t => {
  const f = fixture(t, { accounts: true });
  assert.equal(f.manager.status().switcher.claudeAccount, 'acc-a');
  assert.equal(f.runtime.status().claudeAccount, 'acc-a');
  const plain = normalizeAgent({ id: 'plain', transport: 'local', runner: 'claude', workDir: f.dir, permissions: 'ask', idleTimeoutMs: 60_000 });
  assert.equal(unspawnedStatus(plain).claudeAccount, undefined);
  assert.equal(require('../src/lib/runners').quotaProfileFor(plain).account, undefined);
});

test('号变了、旧号有会话号但还没记入消息：新号从新会话开始，不接着旧号那段', async t => {
  const f = fixture(t, { accounts: true, content: false });
  f.runtime.start();
  await until(() => f.runtime.sessionId);
  const oldId = f.runtime.sessionId;
  f.runtime.stop();
  await until(() => f.runtime.state !== 'busy' && f.runtime.state !== 'starting');
  assert.equal(f.runtime.sessionId, oldId, '会话号还在，只是消息没落到盘上');
  assert.equal(f.runtime.currentSessionHasContent(), false, '这一格要的是「有会话号、还没记入消息」');
  const result = await f.service.switchManual('switcher', { runner: 'claude', claudeHome: f.accountB });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.manager.runtime('switcher').cfg.claudeHome, f.accountB);
  assert.notEqual(f.manager.runtime('switcher').sessionId, oldId, '新号不该接着旧号那段会话');
  await f.manager.runtime('switcher').send('after-switch');
  assert.equal(f.spawns.at(-1).args.includes(oldId), false, '换完以后的启动不该再拿旧号那段会话号');
});
