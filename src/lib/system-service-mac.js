// system-service-mac.js — install / status / uninstall the backend as a
// per-user launchd agent. Every launchctl call goes through the injected
// runner, so tests drive a fake; nothing here writes outside the caller's home.
//
// Measured on this Mac (2026-11-16, throw-away labels com.mousecrew.server.test-*):
// - `launchctl print gui/<uid>/<label>` says state (running / spawn scheduled /
//   not running), pid, runs, last exit code; a missing label answers
//   "Could not find service … in domain for user gui: …" with status 113;
// - loading an already loaded label answers "Bootstrap failed: 5:
//   Input/output error" — a reinstall therefore bootouts first;
// - KeepAlive {SuccessfulExit:false} picks a killed process back up (runs 1→2);
// - launchd has NO start limit: a job that exits 1 every time was started 6
//   times in 60 s and kept going. ThrottleInterval is a floor on the interval
//   (10 s), so it never floods — and `status` says so with runs + last exit.

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const startupPaths = require('../../kit/core/startup/startupPaths');
const { activeServerAt } = require('./server-runtime');
const {
  LAUNCHD_LABEL, foreignBackendLines, formatDuration, portLines, commandRunner,
} = require('./system-service-common');

const CHILD_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'];
const THROTTLE_SECONDS = 10;
const LOG_NAME = 'service.log';

function runner(ctx) {
  return ctx.run || commandRunner(ctx.env, CHILD_ENV_KEYS);
}

// The label the agent registers under. install uses the real one; a live
// check may hand in one that starts with com.mousecrew.server.test- instead.
function labelOf(ctx) {
  return ctx.label || LAUNCHD_LABEL;
}

function plistPath(ctx) {
  return startupPaths.macPlist(ctx.home, labelOf(ctx));
}

function domain(ctx) {
  return `gui/${ctx.uid}`;
}

function failed(result) {
  return result.error || result.status !== 0;
}

function why(result) {
  const text = `${result.stderr || ''}${result.stdout || ''}`.trim();
  return text || (result.error && result.error.message) || '未知原因';
}

// launchctl print is a tree: the job's own fields sit at one level, nested
// blocks (resource coalition, semaphores…) repeat names like `state`. Take the
// first occurrence of each name — that is the job's own.
function parsePrint(text) {
  const props = {};
  for (const line of String(text).split('\n')) {
    const match = /^[\t ]+([^=]+?) = (.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].trim();
    if (!(key in props)) props[key] = match[2].trim();
  }
  return props;
}

async function printed(ctx, run) {
  const result = await run('launchctl', ['print', `${domain(ctx)}/${labelOf(ctx)}`]);
  if (failed(result)) {
    if (/Could not find service/.test(`${result.stderr || ''}${result.stdout || ''}`)) {
      return { found: false };
    }
    return { found: false, why: why(result) };
  }
  return { found: true, props: parsePrint(result.stdout || '') };
}

// `ps -o etime=` is the only place launchd leaves the start time out:
// SS, MM:SS, HH:MM:SS or DD-HH:MM:SS. Unreadable stays unreadable.
function parseElapsed(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const [daysPart, clockPart] = raw.includes('-') ? raw.split('-', 2) : ['0', raw];
  const days = Number(daysPart);
  const fields = clockPart.split(':').map(Number);
  if (!Number.isFinite(days) || fields.some((n) => !Number.isFinite(n))) return null;
  let seconds = 0;
  for (const value of fields) seconds = seconds * 60 + value;
  return days * 86400 + seconds;
}

function xmlText(value, what) {
  const s = String(value);
  // A plist has no honest encoding for a newline — refuse before writing.
  if (/[\n\r]/.test(s)) throw new Error(`${what}里有换行，写不了服务文件`);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderPlist({ nodePath, binPath, dataDir, pathEnv, homeEnv, logFile, label = LAUNCHD_LABEL }) {
  const args = [nodePath, binPath, 'run', '--data-dir', dataDir]
    .map((value) => `    <string>${xmlText(value, '启动命令')}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlText(label, '标签')}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlText(pathEnv, 'PATH')}</string>
    <key>HOME</key>
    <string>${xmlText(homeEnv, 'HOME')}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${THROTTLE_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${xmlText(logFile, '日志路径')}</string>
  <key>StandardErrorPath</key>
  <string>${xmlText(logFile, '日志路径')}</string>
</dict>
</plist>
`;
}

// The data directory this installed agent actually runs with, read back from
// the plist we wrote — never from a CLI guess.
function installedDataDir(ctx) {
  let text;
  try {
    text = fs.readFileSync(plistPath(ctx), 'utf8');
  } catch {
    return null;
  }
  const at = text.indexOf('<key>ProgramArguments</key>');
  if (at < 0) return null;
  const values = [...text.slice(at).matchAll(/<string>([^<]*)<\/string>/g)]
    .map((match) => match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  const index = values.indexOf('--data-dir');
  return index >= 0 && values[index + 1] ? values[index + 1] : null;
}

async function waitForServing(ctx, dataDir) {
  const timeoutMs = Number.isFinite(ctx.waitForServingMs) ? ctx.waitForServingMs : 10_000;
  const pollMs = 250;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await activeServerAt(dataDir);
    if (record) return record;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function bootoutAndWait(ctx, run) {
  const out = await run('launchctl', ['bootout', `${domain(ctx)}/${labelOf(ctx)}`]);
  if (failed(out) && !usedToBeGone(out)) return why(out);
  const timeoutMs = Number.isFinite(ctx.waitForBootoutMs) ? ctx.waitForBootoutMs : 30_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const looked = await printed(ctx, run);
    if (looked.why) return looked.why;
    if (!looked.found) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return '等待超时，launchd 仍没放掉旧的那份服务';
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}

async function install(ctx, { dataDir }) {
  if (ctx.uid === null || ctx.uid === undefined) {
    return { ok: false, code: 1, lines: ['读不到这个用户的 uid：装不了服务。'] };
  }
  const run = runner(ctx);
  const looked = await printed(ctx, run);
  const ownPid = looked.found ? Number.parseInt(looked.props.pid || '', 10) : null;
  const blocked = await foreignBackendLines(dataDir, Number.isInteger(ownPid) && ownPid > 0 ? ownPid : null);
  if (blocked) return { ok: false, code: 1, lines: blocked };
  const logFile = path.join(dataDir, LOG_NAME);
  let plist;
  try {
    plist = renderPlist({
      nodePath: ctx.nodePath,
      binPath: ctx.binPath,
      dataDir,
      pathEnv: ctx.env.PATH || '',
      homeEnv: ctx.home,
      logFile,
      label: labelOf(ctx),
    });
  } catch (error) {
    return { ok: false, code: 1, lines: [`装不了：${error.message}。`] };
  }
  const file = plistPath(ctx);
  const reinstall = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The plist points launchd at <dataDir>/service.log: launchd opens that file
  // itself, so the directory has to be there before bootstrap — on a brand-new
  // data directory nothing else has made it yet.
  fs.mkdirSync(dataDir, { recursive: true });
  atomicWrite(fs, file, plist, 0o644);

  const lines = [reinstall ? '已经装过——用这一次的命令和路径重写了服务文件。' : '服务文件写好了。'];
  if (looked.found) {
    const error = await bootoutAndWait(ctx, run);
    if (error) {
      return { ok: false, code: 1, lines: [...lines, `让 launchd 放掉旧的那份失败：${error}`] };
    }
  }
  const load = await run('launchctl', ['bootstrap', domain(ctx), file]);
  if (failed(load)) {
    return { ok: false, code: 1, lines: [...lines, `让 launchd 认上失败：${why(load)}`, '服务文件还在；修好以后重装一次。'] };
  }
  const record = await waitForServing(ctx, dataDir);
  if (!record) {
    const after = await printed(ctx, run);
    const lastExit = after.found ? after.props['last exit code'] : null;
    return {
      ok: false,
      code: 1,
      lines: [
        ...lines,
        `起服务失败：launchd 认上了，但这 ${Math.round((Number.isFinite(ctx.waitForServingMs) ? ctx.waitForServingMs : 10_000) / 1000)} 秒里后台没开始接请求${lastExit && lastExit !== '(never exited)' ? `（launchd 记的最后退出码 ${lastExit}）` : ''}。`,
        `日志：${logFile}`,
        '服务文件还在；修好以后重装一次。',
      ],
    };
  }
  lines.push(reinstall ? `服务已按新文件重新起来了（PID ${record.pid}）。` : `服务已认上并起来了（PID ${record.pid}）。`);
  return { ok: true, code: 0, lines };
}

async function status(ctx) {
  const run = runner(ctx);
  if (!fs.existsSync(plistPath(ctx))) {
    return { ok: true, code: 0, lines: ['没装过：这台上没有 mousecrew 后台的服务（要装：mousecrew-server service install）。'] };
  }
  const lines = ['装过了。'];
  const looked = await printed(ctx, run);
  if (!looked.found && looked.why) {
    lines.push(`服务状态读不到：${looked.why}`);
    return { ok: false, code: 1, lines };
  }
  if (!looked.found) {
    lines.push('launchd 这会儿没认它（没在跑）——敲 mousecrew-server service install 重新认上。');
    return { ok: true, code: 0, lines };
  }
  const props = looked.props;
  const state = props.state || '';
  const pid = Number.parseInt(props.pid || '', 10);
  const runs = Number.parseInt(props.runs || '', 10);
  const rawExit = props['last exit code'];
  const lastExit = rawExit && rawExit !== '(never exited)' ? rawExit : null;
  const installedDir = installedDataDir(ctx);
  const logLine = `日志：${installedDir ? path.join(installedDir, LOG_NAME) : '（服务文件里的数据目录读不出来）'}`;

  if (state === 'running' && Number.isInteger(pid) && pid > 0) {
    const elapsed = await run('ps', ['-o', 'etime=', '-p', String(pid)]);
    const seconds = failed(elapsed) ? null : parseElapsed(elapsed.stdout);
    lines.push(`在跑：PID ${pid}${seconds === null ? '（起了多久读不出来）' : `，起来了 ${formatDuration(seconds)}`}。`);
    lines.push(...portLines(installedDir, pid, '服务文件'));
  } else if (state === 'spawn scheduled') {
    if (Number.isInteger(runs) && runs >= 3) {
      lines.push(`没在跑：它一直起不来，已经起了 ${runs} 次${lastExit ? `（最后一次退出码 ${lastExit}）` : ''}。`);
      lines.push(`launchd 不会停手，每 ${THROTTLE_SECONDS} 秒试一次——原因在上面那个日志里。`);
    } else {
      lines.push('刚退了，几秒后自己会再起来。');
    }
  } else if (state === 'not running') {
    lines.push(lastExit === null
      ? '没在跑（launchd 说它现在没在跑）。'
      : `没在跑（它自己退了，退出码 ${lastExit}；launchd 不会再拉它）。`);
  } else {
    lines.push(`没在跑（launchd 说的状态是「${state || '读不出来'}」）。`);
  }

  if (Number.isInteger(runs) && runs > 0 && state !== 'spawn scheduled') {
    const restarts = runs - 1;
    lines.push(restarts > 0
      ? `崩了以后被自动拉起来过 ${restarts} 次。`
      : '自动重启计数是 0（这个数只数崩了以后被拉起来的次数）。');
  } else if (!Number.isInteger(runs)) {
    lines.push('崩了以后被拉起来过几次：读不到。');
  }
  lines.push(logLine + '（后台自己记的在 server-log.jsonl）。');
  return { ok: true, code: 0, lines };
}

async function uninstall(ctx) {
  const run = runner(ctx);
  const file = plistPath(ctx);
  const looked = await printed(ctx, run);
  if (!fs.existsSync(file) && !looked.found) {
    return { ok: true, code: 0, lines: ['没装过，不用卸。'] };
  }
  if (looked.why) {
    // launchd cannot be asked whether it still runs this job: deleting the
    // plist now would leave a backend running with nothing left to stop it.
    return { ok: false, code: 1, lines: [`停服务失败：${looked.why}`, '服务文件还在，没删；修好以后可以再卸一次。'] };
  }
  if (looked.found) {
    const error = await bootoutAndWait(ctx, run);
    if (error) {
      return { ok: false, code: 1, lines: [`停服务失败：${error}`, '服务文件还在，没删；修好以后可以再卸一次。'] };
    }
  }
  try {
    fs.unlinkSync(file);
  } catch (error) {
    return { ok: false, code: 1, lines: ['服务停了，但服务文件没删成：' + error.message, '修好以后可以再卸一次。'] };
  }
  return { ok: true, code: 0, lines: ['服务停了、开机不再起、服务文件删了。', '数据目录一个字没动。'] };
}

function usedToBeGone(result) {
  if (result.error) return false;
  if (result.status === 3) return true;
  return /No such process/.test(`${result.stderr || ''}${result.stdout || ''}`);
}

async function runningPid(ctx) {
  if (!fs.existsSync(plistPath(ctx))) return null;
  const looked = await printed(ctx, runner(ctx));
  const pid = looked.found ? Number(looked.props.pid) : null;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function restart(ctx) {
  const file = plistPath(ctx);
  if (!fs.existsSync(file)) return { ok: false, code: 1, lines: ['没装过，不能重起。'] };
  const run = runner(ctx);
  const looked = await printed(ctx, run);
  if (looked.why) return { ok: false, code: 1, lines: [`重起失败：${looked.why}`] };
  const args = looked.found ? ['kickstart', '-k', `${domain(ctx)}/${labelOf(ctx)}`]
    : ['bootstrap', domain(ctx), file];
  const result = await run('launchctl', args);
  return failed(result)
    ? { ok: false, code: 1, lines: [`重起失败：${why(result)}`] }
    : { ok: true, code: 0, lines: ['服务已重起。'] };
}

module.exports = {
  runningPid,
  restart,
  CHILD_ENV_KEYS,
  install,
  installedDataDir,
  plistPath,
  renderPlist,
  status,
  uninstall,
};
