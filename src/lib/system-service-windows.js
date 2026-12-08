// system-service-windows.js — install / status / uninstall the backend as a
// scheduled task under the current user, started when that user logs on. No
// administrator, no password: the principal is an interactive token at the
// least privilege level (as verified on a real system).
//
// The task itself starts wscript.exe with the launcher we write next to it. That
// launcher runs node with window style 0 — a task that starts node.exe directly
// opens a console window on the desktop — waits for it, and starts it again when
// it dies (a task's own RestartOnFailure does not cover that; see
// system-service-windows-launcher.js). What a task looks like lives in
// system-service-windows-task.js; every manager call goes through the injected
// runner.

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { activeServerAt, readRuntime } = require('./server-runtime');
const {
  SCHEDULED_TASK, foreignBackendLines, formatDuration, portLines, commandRunner,
} = require('./system-service-common');
const {
  accountName, definitionPath, describe, installedDataDir, isOurs, launcherPath, launcherPids,
  readInstalled,
  recordPath, renderTaskXml, runningBackendPid, serviceDirectory, system32, taskUserId, writeUtf16,
} = require('./system-service-windows-task');
const {
  GIVE_UP_AFTER_QUICK_FAILURES, RESTART_DELAY_MS, launcherStatePath, readLauncherState,
  renderLauncher,
} = require('./system-service-windows-launcher');

const RESTART_DELAY_SECONDS = RESTART_DELAY_MS / 1000;

function runner(ctx) {
  return ctx.run || commandRunner(ctx.env, null);
}

// The name the task is registered under. install uses the real one; a live
// check may hand in a test name so it never touches an installed service.
function taskNameOf(ctx) {
  return ctx.taskName || SCHEDULED_TASK;
}

function failed(result) {
  return result.error || result.status !== 0;
}

function why(result) {
  const text = `${result.stderr || ''}${result.stdout || ''}`.trim();
  return text || (result.error && result.error.message) || '未知原因';
}

function runtimeLogLine(dataDir) {
  let record;
  try {
    record = dataDir ? readRuntime(dataDir) : null;
  } catch (error) {
    return `日志：读不到（${error.message}）。`;
  }
  return record && typeof record.logFile === 'string' && record.logFile
    ? `日志：${record.logFile}`
    : '日志：读不到（后台运行记录里没有日志路径）。';
}

async function waitForServing(ctx, dataDir) {
  const timeoutMs = Number.isFinite(ctx.waitForServingMs) ? ctx.waitForServingMs : 20_000;
  const pollMs = 500;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await activeServerAt(dataDir);
    if (record) return record;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function schtasks(ctx, run, args) {
  return await run(system32(ctx, 'schtasks.exe'), args);
}

// /End stops the task. Two things can still be standing after it: the backend
// (the launcher's child, not the task's own process) and the launcher itself —
// a loop, which would start the backend again five seconds after it was killed.
// So end the launcher first, then the backend, both found by command line and
// never by image name, and check both are gone.
// A process named from the table a moment ago can be gone by the time taskkill
// runs: /End ends the launcher asynchronously, so ending it right after /End
// lands in exactly that window and taskkill answers "not found" (measured on
// the box: uninstall refused with `The process "3300" not found` and left the
// task behind, while the launcher really was gone). So a failed kill is read
// again from the process table, by command line: still there ⇒ it really did
// not go, gone ⇒ settled.
// Returns a sentence when it could not be settled, null when it is gone.
async function stopLauncherChild(ctx, run, identity) {
  if (!identity) return null;
  const { dataDir } = identity;
  const loop = await launcherPids(ctx, run);
  if (!loop.ok) return `读不到进程列表，没法确认启动器停了没有（${loop.why}）`;
  for (const pid of loop.pids) {
    const killed = await run(system32(ctx, 'taskkill.exe'), ['/PID', String(pid), '/F']);
    if (!failed(killed)) continue;
    const again = await launcherPids(ctx, run);
    if (!again.ok) return `结束不掉启动器（PID ${pid}）：${why(killed)}；再读一次进程列表也读不到（${again.why}），没法确认它退了`;
    if (again.pids.includes(pid)) return `启动器（PID ${pid}）还在，按命令行认出来了，但结束不掉：${why(killed)}`;
  }
  const before = await runningBackendPid(ctx, run, dataDir, identity);
  if (!before.ok) return `读不到进程列表，没法确认启动器起的那份后台停了没有（${before.why}）`;
  if (!before.pid) return null;
  const killed = await run(system32(ctx, 'taskkill.exe'), ['/PID', String(before.pid), '/F']);
  const after = await runningBackendPid(ctx, run, dataDir, identity);
  if (!after.ok) {
    return failed(killed)
      ? `结束不掉后台（PID ${before.pid}）：${why(killed)}；再读一次进程列表也读不到（${after.why}），没法确认它退了`
      : `结束掉 PID ${before.pid} 以后读不到进程列表（${after.why}），没法确认它退了`;
  }
  if (after.pid === before.pid) {
    return `后台（PID ${before.pid}）还活着，按命令行认出来了，但结束不掉：${failed(killed) ? why(killed) : '再读一次进程列表，它还在'}`;
  }
  if (after.pid) return `结束掉 PID ${before.pid} 以后，按命令行又找到一个后台（PID ${after.pid}）`;
  return null;
}

function prepareServiceFiles(ctx, dataDir, own) {
  const dir = serviceDirectory(ctx);
  let launcher;
  let xml;
  const userId = taskUserId(ctx);
  try {
    launcher = renderLauncher({
      nodePath: ctx.nodePath, binPath: ctx.binPath, dataDir, home: ctx.home,
      statePath: launcherStatePath(ctx),
    });
    xml = renderTaskXml({
      userId,
      launcher: launcherPath(ctx),
      wscript: system32(ctx, 'wscript.exe'),
    });
  } catch (error) {
    return { ok: false, code: 1, lines: [`装不了：${error.message}。`] };
  }
  const reinstall = Boolean(own) || fs.existsSync(recordPath(ctx));
  fs.mkdirSync(dir, { recursive: true });
  // WSH reads a .vbs in the system code page unless the file is UTF-16 with a
  // BOM; a data directory with Chinese in it arrives at node as garbage
  // otherwise (measured on the box: 中文 目录 came through as 8 mojibake code
  // points in a UTF-8 launcher, and exactly right in a UTF-16 one, under both
  // cscript and wscript).
  writeUtf16(launcherPath(ctx), launcher);
  writeUtf16(definitionPath(ctx), xml);
  // A fresh launcher starts its count at zero; what the previous install
  // recorded about restarts is about a different process.
  try {
    fs.unlinkSync(launcherStatePath(ctx));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return { ok: false, code: 1, lines: [`装不了：旧的启动器状态文件删不掉（${error.message}）。`] };
    }
  }

  return { ok: true, reinstall };
}

function taskMismatches(ctx, task) {
  const userId = taskUserId(ctx);
  const wrong = [];
  if (task.logon !== 'Interactive') wrong.push(`登录方式读回来是「${task.logon}」，要是 Interactive`);
  if (task.runLevel !== 'Limited') wrong.push(`权限档读回来是「${task.runLevel}」，要是 Limited`);
  if (accountName(task.userId, ctx.env.COMPUTERNAME) !== accountName(userId, ctx.env.COMPUTERNAME)) {
    wrong.push(`任务属于「${task.userId || '读不到'}」，要是「${userId}」`);
  }
  if (!isOurs(ctx, task)) wrong.push('任务跑的不是这份服务的启动脚本');
  return wrong;
}

async function install(ctx, { dataDir }) {
  const run = runner(ctx);
  const described = await describe(ctx, run);
  if (!described.ok) return { ok: false, code: 1, lines: [`装不了：读不到这台上的计划任务（${described.why}）。`] };
  if (described.exists && !isOurs(ctx, described.task)) {
    return {
      ok: false,
      code: 1,
      lines: [
        `装不了：已经有一个同名的计划任务「${taskNameOf(ctx)}」，但它跑的不是这份服务（读回的命令对不上）。`,
        '先把它卸掉、或者手动删掉那个任务，再来装。',
      ],
    };
  }
  // Our own backend is the process this task started — not merely "something
  // alive in the data directory": the task may be stopped while a backend
  // someone started by hand holds that same directory, and that one is foreign.
  const own = described.exists ? readInstalled(ctx) : null;
  const oursRunning = described.exists && described.task.state === 'Running';
  const ownPidOf = oursRunning && own && path.resolve(own.dataDir) === path.resolve(dataDir)
    ? async () => (await runningBackendPid(ctx, run, dataDir, own)).pid ?? null
    : null;
  const blocked = await foreignBackendLines(dataDir, ownPidOf);
  if (blocked) return { ok: false, code: 1, lines: blocked };

  const prepared = prepareServiceFiles(ctx, dataDir, own);
  if (!prepared.ok) return prepared;
  const { reinstall } = prepared;

  const created = await schtasks(ctx, run, ['/Create', '/TN', taskNameOf(ctx), '/XML', definitionPath(ctx), '/F']);
  if (failed(created)) {
    return { ok: false, code: 1, lines: [`装不了：把计划任务登记进去失败：${why(created)}`] };
  }
  const lines = [reinstall ? '已经装过——用这一次的命令和路径重写了计划任务。' : '计划任务写好了。'];

  // Only what the box reads back counts: interactive logon, least privilege,
  // this user, and our launcher as the action.
  const readBack = await describe(ctx, run);
  if (!readBack.ok || !readBack.exists) {
    return { ok: false, code: 1, lines: [...lines, `读不回刚登记的这份任务：${readBack.why || '系统说没有它'}`] };
  }
  const task = readBack.task;
  const wrong = taskMismatches(ctx, task);
  if (wrong.length) return { ok: false, code: 1, lines: [...lines, ...wrong, '任务已经登记上了，但不是想要的形状；修好以后重装一次。'] };

  const startError = await installTask(ctx, run, task, own, dataDir);
  if (startError) return { ok: false, code: 1, lines: [...lines, startError] };

  const record = await waitForServing(ctx, dataDir);
  if (!record) {
    const after = await describe(ctx, run);
    const lastResult = after.ok && after.exists ? after.task.lastResult : null;
    return {
      ok: false,
      code: 1,
      lines: [
        ...lines,
        `起服务失败：任务登记上了，但这 ${Math.round((Number.isFinite(ctx.waitForServingMs) ? ctx.waitForServingMs : 20_000) / 1000)} 秒里后台没开始接请求${lastResult ? `（计划任务记的最后结果 ${lastResult}）` : ''}。`,
        runtimeLogLine(dataDir),
        '计划任务还在；修好以后重装一次。',
      ],
    };
  }
  lines.push(reinstall ? `计划任务已按这次的路径重新起来了（PID ${record.pid}）。` : `计划任务已登记并起来了（PID ${record.pid}）。`);
  return { ok: true, code: 0, lines };
}

async function installTask(ctx, run, task, own, dataDir) {
  const stopped = await stopTask(ctx, run, task, own);
  if (stopped) return stopped;
  // A refused /Create or an unfinished stop keeps the old identity readable
  // for status, another install, and uninstall.
  atomicWrite(fs, recordPath(ctx), `${JSON.stringify({ dataDir, nodePath: ctx.nodePath, binPath: ctx.binPath }, null, 2)}\n`);
  return startTask(ctx, run);
}

async function stopTask(ctx, run, task, own) {
  if (task.state === 'Running') {
    const stopped = await schtasks(ctx, run, ['/End', '/TN', taskNameOf(ctx)]);
    if (failed(stopped)) return `停掉旧的那次失败：${why(stopped)}`;
  }
  const leftover = await stopLauncherChild(ctx, run, own);
  return leftover ? `换新之前要停掉旧的后台，没停掉：${leftover}` : null;
}

async function startTask(ctx, run) {
  const started = await schtasks(ctx, run, ['/Run', '/TN', taskNameOf(ctx)]);
  return failed(started) ? `起任务失败：${why(started)}` : null;
}

function stoppedLines(state, task, launcher, exitNote) {
  const lines = [];
  if (state === 'Disabled') {
    lines.push('没在跑：这个计划任务被停用了（登录也不会起）。');
  } else if (state === 'Ready') {
    const result = String(task.lastResult || '');
    if (launcher && launcher.quick >= GIVE_UP_AFTER_QUICK_FAILURES) {
      lines.push(`没在跑：它一直起不来，启动器已经重起 ${launcher.restarts} 次${exitNote}。`);
      lines.push('启动器停手了；原因在日志里，修好以后重装一次。');
    } else if (result && result !== '0x00000000') {
      lines.push(`没在跑（它上次退出是 ${result}；启动器等 ${RESTART_DELAY_SECONDS} 秒会再起它）。`);
    } else {
      lines.push('没在跑。');
    }
  } else {
    lines.push(`没在跑（计划任务说的状态是「${state || '读不出来'}」）。`);
  }
  return lines;
}

async function status(ctx) {
  const run = runner(ctx);
  const described = await describe(ctx, run);
  if (!described.ok) return { ok: false, code: 1, lines: [`服务状态读不到：${described.why}`] };
  if (!described.exists) {
    return { ok: true, code: 0, lines: ['没装过：这台上没有 mousecrew 后台的计划任务（要装：mousecrew-server service install）。'] };
  }
  const task = described.task;
  if (!isOurs(ctx, task)) {
    return {
      ok: false,
      code: 1,
      lines: [
        `这台有个同名的计划任务「${taskNameOf(ctx)}」，但它跑的不是这份服务（读回的命令对不上）。`,
        '这不是我们装的，没敢动它；要装这份服务先把它卸掉。',
      ],
    };
  }
  const lines = ['装过了。'];
  // What is installed, not what a new install would use: a node upgrade leaves
  // the old process running until the launcher is rewritten.
  const record = readInstalled(ctx);
  const installedDir = installedDataDir(ctx);
  const logLine = runtimeLogLine(installedDir);
  const state = String(task.state || '');
  // The task scheduler counts nothing about a process that exited on its own;
  // the launcher loop is the only writer of what it did about it.
  const launcher = readLauncherState(ctx);
  const exitNote = launcher && launcher.lastExit !== null ? `（最后一次退出码 ${launcher.lastExit}）` : '';
  if (state === 'Running') {
    const found = installedDir && record ? await runningBackendPid(ctx, run, installedDir, record) : { ok: true, pid: null };
    const startedAt = Date.parse(String(task.lastRun || '').replace(' ', 'T'));
    const uptime = Number.isFinite(startedAt) ? formatDuration((Date.now() - startedAt) / 1000) : null;
    if (found.pid) {
      lines.push(`在跑：PID ${found.pid}${uptime === null ? '（起了多久读不出来）' : `，起来了 ${uptime}`}。`);
      lines.push(...portLines(installedDir, found.pid, '任务'));
    } else if (!found.ok) {
      lines.push(`计划任务说它那次在跑，但读不到进程列表（${found.why}）——端口读不到。`);
    } else {
      lines.push('计划任务说它那次在跑，但按命令行找不到那个后台进程（数据目录里那个记录的可能是别人）——端口读不到。');
    }
  } else {
    lines.push(...stoppedLines(state, task, launcher, exitNote));
  }
  if (task.logon !== 'Interactive' || task.runLevel !== 'Limited') {
    lines.push(`注意：这个任务的登录方式是「${task.logon}」、权限档是「${task.runLevel}」——不是「交互登录、受限」，重装一次能改回来。`);
  }
  lines.push(launcher
    ? `崩了以后被拉起来过 ${launcher.restarts} 次${exitNote}。`
    : '崩了以后被拉起来过几次：启动器还没记过（刚装好，或者还没崩过）。');
  lines.push(logLine);
  return { ok: true, code: 0, lines };
}

async function uninstall(ctx) {
  const run = runner(ctx);
  const described = await describe(ctx, run);
  if (!described.ok) return { ok: false, code: 1, lines: [`卸不了：读不到这台上的计划任务（${described.why}）。`] };
  if (!described.exists) return { ok: true, code: 0, lines: ['没装过，不用卸。'] };
  if (!isOurs(ctx, described.task)) {
    return {
      ok: false,
      code: 1,
      lines: [
        `这台有个同名的计划任务「${taskNameOf(ctx)}」，但它跑的不是这份服务（读回的命令对不上）。`,
        '这不是我们装的，没动它。',
      ],
    };
  }
  if (described.task.state === 'Running') {
    const stopped = await schtasks(ctx, run, ['/End', '/TN', taskNameOf(ctx)]);
    if (failed(stopped)) {
      return { ok: false, code: 1, lines: [`停服务失败：${why(stopped)}`, '任务还在，没删；修好以后可以再卸一次。'] };
    }
  }
  // Even a task that was not reported Running may have left its child behind:
  // the launcher (not the task) starts the backend.
  const leftover = await stopLauncherChild(ctx, run, readInstalled(ctx));
  if (leftover) {
    return { ok: false, code: 1, lines: [`停服务失败：${leftover}`, '任务还在，没删；修好以后可以再卸一次。'] };
  }
  const deleted = await schtasks(ctx, run, ['/Delete', '/TN', taskNameOf(ctx), '/F']);
  if (failed(deleted)) {
    return { ok: false, code: 1, lines: [`删计划任务失败：${why(deleted)}`, '任务还在；修好以后可以再卸一次。'] };
  }
  for (const file of [launcherPath(ctx), recordPath(ctx), definitionPath(ctx), launcherStatePath(ctx)]) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return { ok: false, code: 1, lines: ['任务删了、开机不再起，但启动脚本没删干净：' + error.message, `它可能还留在 ${serviceDirectory(ctx)}。`] };
      }
    }
  }
  return { ok: true, code: 0, lines: ['服务停了、开机不再起、计划任务删了。', '数据目录一个字没动。'] };
}

async function runningPid(ctx) {
  const own = readInstalled(ctx);
  if (!own) return null;
  const run = runner(ctx);
  const described = await describe(ctx, run);
  if (!described.ok || !described.exists || !isOurs(ctx, described.task)
      || described.task.state !== 'Running') return null;
  const found = await runningBackendPid(ctx, run, own.dataDir, own);
  return found.ok ? found.pid : null;
}

async function restart(ctx) {
  if (!fs.existsSync(recordPath(ctx))) return { ok: false, code: 1, lines: ['没装过，不能重起。'] };
  const run = runner(ctx);
  const described = await describe(ctx, run);
  if (!described.ok) return { ok: false, code: 1, lines: [`重起失败：${described.why}`] };
  if (!described.exists) return { ok: false, code: 1, lines: ['没装过，不能重起。'] };
  if (!isOurs(ctx, described.task)) return { ok: false, code: 1, lines: ['不是这份服务，不能重起。'] };
  const own = readInstalled(ctx);
  if (!own) return { ok: false, code: 1, lines: ['读不到服务记录，不能重起。'] };
  const stopped = await stopTask(ctx, run, described.task, own);
  const error = stopped || await startTask(ctx, run);
  return error ? { ok: false, code: 1, lines: [error] }
    : { ok: true, code: 0, lines: ['服务已重起。'] };
}

module.exports = {
  runningPid,
  restart,
  install,
  installedDataDir,
  launcherPath,
  renderLauncher,
  renderTaskXml,
  status,
  uninstall,
};
