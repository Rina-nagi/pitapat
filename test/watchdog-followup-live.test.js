'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');

const {
  PI_CLI, TOKEN, FOLLOWUP, BACKGROUND_COMMAND, fakeUpstream, waitForSleep, sleepAliveNow,
  waitForSleepGone, killAndWait,
  waitUntil, destroy, flat, stillRunning, cleanupRoster, removeRoot, firstError,
} = require('./watchdog-live-fixture');

test('real Pi resumes the timed-out tool call before the recovery note', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-watchdog-live-'));
  for (const directory of ['home', 'data', 'work', 'sessions', 'agent', 'tmp', 'projects']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }
  const upstream = await fakeUpstream();
  let ctx = null;
  let sleepPids = [];
  let backgroundPids = [];
  const piStarts = [];
  let bodyError = null;
  try {
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), JSON.stringify({ providers: {
      fake: { baseUrl: upstream.url, api: 'openai-completions', apiKey: 'fake-key',
        models: [{ id: 'fake-1', contextWindow: 100_000, maxTokens: 4096 }] },
    } }));
    const raw = [{
      id: 'worker', displayName: '现场鼠', workspace: 'ws', transport: 'local',
      runner: 'pi', permissions: 'never', workDir: path.join(root, 'work'),
      localMcp: false, kimiCu: false, idleTimeoutMs: 60_000,
      turnIdleMs: 3000, turnHardMs: 30_000,
      pi: {
        provider: 'fake', model: 'fake-1', sessionDir: path.join(root, 'sessions'),
        extensions: [], args: ['--no-skills'], command: [process.execPath, PI_CLI], env: {
          HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
          PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1',
          PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
        },
      },
    }];
    const workspaces = [{ id: 'ws', name: 'Probe' }];
    const agents = raw.map(agent => normalizeAgent(agent, workspaces));
    const tokenFile = path.join(root, 'data', 'auth.json');
    const agentsFile = path.join(root, 'agents.json');
    fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }, null, 2));
    const config = {
      host: '127.0.0.1', port: 0, dbPath: path.join(root, 'data', 'probe.db'),
      archivePath: path.join(root, 'data', 'archive.jsonl'), tokenFile, workspaces,
      projectsDir: path.join(root, 'projects'),
      projectDiscoveryFile: path.join(root, 'data', 'project-discovery.json'),
      claudeAccountsDir: path.join(root, 'data', 'claude-accounts'),
      nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
      notify: { type: 'none' }, remoteBridge: { enabled: false },
    };
    ctx = build({ config, agents, roster: raw, agentsFile });
    const events = [];
    for (const name of ['watchdog', 'done', 'flow', 'log']) {
      ctx.manager.on(name, value => events.push({ at: new Date().toISOString(), name, value }));
    }

    const runtime = ctx.manager.runtime('worker');
    ctx.manager.on('log', value => {
      if (value.kind !== 'process-start' || !runtime.proc?.pid) return;
      piStarts.push({ pid: runtime.proc.pid, at: Date.now(), detail: flat(value.message) });
    });
    const beforeSleep = 0;
    let interruptedWith = null;
    const work = runtime.send('WATCHDOG-LIVE-START', {
      source: 'dm', caller: 'dm',
    }).catch(error => { interruptedWith = error; });
    await waitUntil(() => upstream.requests.some(request => request.kind === 'initial-tool'),
      'first upstream request');
    const sleeping = await waitForSleep(runtime, 'sleep 600', 'sleep 600 child', upstream,
      { afterKind: 'foreground-tool' });
    sleepPids = sleeping.map(row => row.pid);
    const duringSleep = sleepPids.length;
    const piPid = runtime.proc.pid;
    // 这一轮先在后台起一条真任务（真进程，pi 的 background_run 报上来的），再上前台 sleep 600：
    // 打断那一下只许收前台那条，后台任务一个不少
    await waitUntil(() => runtime.backgroundTaskCount() === 1, 'real background task');
    backgroundPids = (await waitForSleep(runtime, BACKGROUND_COMMAND, 'background sleep process',
      upstream, { afterKind: 'initial-tool' })).map(row => row.pid);
    const backgroundBefore = runtime.backgroundTaskCount();
    await waitUntil(() => events.some(event => event.name === 'watchdog'), 'watchdog cut');
    const watchdog = events.find(event => event.name === 'watchdog');
    assert.equal(watchdog.value.interrupted, true, '有工具在跑 ⇒ 打断这一轮，不整窗杀');
    assert.equal(watchdog.value.tool, true);
    await work;
    assert.ok(!events.some(event => event.name === 'flow'
      && /process killed and restarted/.test(event.value.text || '')), 'pi 没有被杀');
    assert.equal(runtime.proc?.pid, piPid, 'pi 还是同一个进程');
    assert.equal(runtime.backgroundTaskCount(), backgroundBefore, '后台任务一个不少');
    assert.equal(runtime.backgroundTaskCount(), 1);
    assert.ok(interruptedWith, '那一轮是被打断收掉的');
    const followupRequest = await waitUntil(
      () => upstream.requests.find(request => request.kind === 'followup'),
      'follow-up upstream request',
    );
    const followupDone = await waitUntil(
      () => events.find(event => event.name === 'done'
        && event.value.caller === 'watchdog-followup'),
      'follow-up completion',
    );
    await waitForSleepGone(sleepPids, 'sleep 600', 'sleep cleanup');
    const afterSleep = (await sleepAliveNow(sleepPids, 'sleep 600')).length;
    const followupStart = events.find(event => event.name === 'log'
      && event.value.kind === 'turn-start' && event.value.source === 'background');
    assert.ok(followupStart);
    assert.ok(Date.parse(followupStart.at) >= Date.parse(watchdog.at));
    const toolPosition = followupRequest.serialized.indexOf('sleep 600');
    const promptPosition = followupRequest.serialized.indexOf(FOLLOWUP);
    assert.ok(toolPosition >= 0 && promptPosition > toolPosition);
    assert.equal(followupDone.value.text, 'WATCHDOG-LIVE-DONE');
    assert.equal(upstream.requests.filter(request => request.kind === 'followup').length, 1);
    assert.equal(afterSleep, beforeSleep);
    t.diagnostic(JSON.stringify({
      beforeSleep, duringSleep, afterSleep, piPid, samePid: runtime.proc?.pid === piPid,
      backgroundBefore, backgroundAfter: runtime.backgroundTaskCount(),
      interruptedWith: interruptedWith?.message || null,
      watchdogAt: watchdog.at, followupStartAt: followupStart.at,
      toolPosition, promptPosition,
    }));
  } catch (error) {
    bodyError = error;
  }
  // destroy 的收尸是异步的（stdin 即合、SIGTERM +200ms、SIGKILL 兜底 +5s，见 agent-runtime stop()）：
  // rm 的时候 pi 多半还活着（实测 22/22 如此，死后 66~266ms），等它死透再删目录；
  // 等不到让这条红，但红之前其余收尾（收 sleep、关假上游、删目录）照样做完。
  // 目录晚放时 Windows 会回 EBUSY（进程都已经不在了），这份跟第一条用同一套：出事时报名单。
  // 收尾把自己出的错攒在正文的错后面；正文红了的话头一个错是正文的（见 firstError）。
  const problems = bodyError ? [bodyError] : [];
  const note = error => problems.push(error instanceof Error ? error : new Error(String(error)));
  const roster = () => cleanupRoster({ piStarts, sleepPids, backgroundPids });
  const piProc = ctx?.manager.runtime('worker')?.proc ?? null;
  if (ctx) {
    try { await destroy(ctx); } catch (error) { note(new Error(`destroying the test server failed: ${flat(error.message)}`)); }
  }
  if (piProc) {
    const exited = () => piProc.exitCode !== null || piProc.signalCode !== null
      || !stillRunning(piProc.pid);
    const deadline = Date.now() + 15_000;
    let piGone = false;
    while (Date.now() < deadline) {
      if (exited()) { piGone = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!piGone) {
      note(new Error(`pi 15 秒没退（pid ${piProc.pid}，destroy 的收尸上限是 5 秒 SIGKILL）:\n${roster().text}`));
    }
  }
  const stragglers = [
    ...await killAndWait(sleepPids),
    ...await killAndWait(backgroundPids, BACKGROUND_COMMAND),
  ];
  try { await upstream.close(); } catch (error) { note(new Error(`closing the fake upstream failed: ${flat(error.message)}`)); }
  if (stragglers.length) {
    t.diagnostic(`leftover processes before rm: ${stragglers.join(',')}`);
  }
  try { await removeRoot(root, roster); } catch (error) { note(error); }
  if (problems.length) throw firstError(problems);
});
