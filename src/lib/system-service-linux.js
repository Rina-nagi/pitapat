// system-service-linux.js — install / status / uninstall the backend as a
// per-user systemd service. Every systemctl/loginctl call goes through the
// injected runner so tests drive fakes (on PATH or as spies). 这一份的行为、
// 每一句提示、碰 systemctl / loginctl 的次序沿用既有实现。

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { UNIT_NAME, foreignBackendLines, formatDuration, portLines, commandRunner } = require('./system-service-common');

// systemctl --user needs these to find the user manager; everything else from
// the caller's environment stays out of the child and out of the unit file.
const CHILD_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

function runner(ctx) {
  return ctx.run || commandRunner(ctx.env, CHILD_ENV_KEYS);
}

// systemd consumes a unit in layers, and the layers differ per position
// (verified against systemd v255 load-fragment.c / exec-invoke.c):
// - the first word (the executable) gets specifier expansion (%) only — the
//   argv environment expansion never touches it, so a literal $ stays single;
// - argv items (after the first word) get specifier AND environment expansion
//   — a literal $ is written $$, even inside quotes;
// - Environment= values get specifier expansion but NOT variable expansion.
// Quoting (\" and \\) is its own layer on command lines. A newline in a path
// has no honest encoding — refuse before anything is written.
function rejectNewline(s, what) {
  if (/[\n\r]/.test(s)) throw new Error(`${what}里有换行，写不了服务文件`);
}

function quoteExecPath(value, what) {
  const s = String(value);
  rejectNewline(s, what);
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function quoteExecArg(value, what) {
  const s = String(value);
  rejectNewline(s, what);
  // ('$$$$' below: in a replacement string $$ means one literal $, so doubling
  //  a dollar for systemd takes four.)
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

function quoteEnvironmentValue(value, what) {
  const s = String(value);
  rejectNewline(s, what);
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

// The inverse of the writer's quoting, for reading our own ExecStart back.
function parseSystemdArgs(line) {
  const args = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let match;
  while ((match = re.exec(line)) !== null) {
    if (match[2] !== undefined) {
      if (/[%$]/.test(match[2])) return null; // an unquoted specifier or variable we did not write
      args.push(match[2]);
    } else {
      const inner = match[1];
      if (inner.replace(/%%/g, '').includes('%')) return null; // a bare specifier we did not write
      args.push(inner
        .replace(/\\(["\\])/g, '$1')
        .replace(/%%/g, '%')
        .replace(/\$\$/g, '$'));
    }
  }
  return args;
}

function unitDirectory(env, home) {
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(configHome, 'systemd', 'user');
}

function renderUnit({ nodePath, binPath, dataDir, pathEnv }) {
  // Restart=on-failure + RestartSec: a crash comes back within seconds.
  // StartLimit*: a server that never stays up (data directory already owned,
  // broken config) stops retrying instead of flooding the log; `status` reads
  // the manager's state and says when systemd has stopped picking it back up.
  return `# ${UNIT_NAME} — written by \`mousecrew-server service install\`; reinstall to refresh.
[Unit]
Description=mousecrew backend (per-user)
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=simple
ExecStart=${quoteExecPath(nodePath, 'node 路径')} ${quoteExecArg(binPath, '脚本路径')} run --data-dir ${quoteExecArg(dataDir, '数据目录')}
Environment=PATH=${quoteEnvironmentValue(pathEnv, 'PATH')}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

function parseProperties(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return out;
}

function formatUptime(startedAt) {
  // systemd prints e.g. "Tue 2026-10-14 16:00:00 CST" — parse the date part in
  // local time; if it does not parse, say so instead of guessing.
  const match = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(startedAt || '');
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}`);
  if (!Number.isFinite(ms)) return null;
  return formatDuration((Date.now() - ms) / 1000);
}

function unitPath(ctx) {
  return path.join(unitDirectory(ctx.env, ctx.home), UNIT_NAME);
}

async function systemctl(run, args) {
  return await run('systemctl', ['--user', ...args]);
}

function failed(result) {
  return result.error || result.status !== 0;
}

function why(result) {
  return (result.stderr || '').trim() || (result.error && result.error.message) || '未知原因';
}

async function linger(ctx, run, lines) {
  const result = await run('loginctl', ['show-user', ctx.user, '--property=Linger']);
  const value = !failed(result)
    ? parseProperties(result.stdout).Linger
    : undefined;
  if (value === 'yes') return true;
  if (value === 'no') {
    lines.push(`注意：这台没开 linger——你最后一个登录会话一结束服务就会停，开机也不会自己起。`);
    lines.push(`要它一直在，敲：sudo loginctl enable-linger ${ctx.user}`);
    return false;
  }
  lines.push('linger 开没开读不到（loginctl 没答），上面两条自己掂量。');
  return null;
}

// The PID this service currently runs as, according to the user manager —
// null when the unit is absent, stopped, or the manager does not answer.
async function ownMainPid(ctx, run) {
  if (!fs.existsSync(unitPath(ctx))) return null;
  const shown = await systemctl(run, ['show', UNIT_NAME, '-p', 'MainPID']);
  if (failed(shown)) return null;
  const pid = Number.parseInt(parseProperties(shown.stdout).MainPID || '', 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// The data directory this installed service actually runs with, read back
// from the unit we wrote — never from a CLI guess.
function installedDataDir(ctx) {
  let text;
  try {
    text = fs.readFileSync(unitPath(ctx), 'utf8');
  } catch {
    return null;
  }
  const line = text.split('\n').find((l) => l.startsWith('ExecStart='));
  if (!line) return null;
  const args = parseSystemdArgs(line.slice('ExecStart='.length));
  if (!args) return null;
  const at = args.indexOf('--data-dir');
  return at >= 0 && args[at + 1] ? args[at + 1] : null;
}

async function install(ctx, { dataDir }) {
  const run = runner(ctx);
  const blocked = await foreignBackendLines(dataDir, () => ownMainPid(ctx, run));
  if (blocked) return { ok: false, code: 1, lines: blocked };
  let unit;
  try {
    unit = renderUnit({
      nodePath: ctx.nodePath,
      binPath: ctx.binPath,
      dataDir,
      pathEnv: ctx.env.PATH || '',
    });
  } catch (error) {
    return { ok: false, code: 1, lines: [`装不了：${error.message}。`] };
  }
  const file = unitPath(ctx);
  const reinstall = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(fs, file, unit, 0o644);

  const lines = [reinstall ? '已经装过——用这一次的命令和路径重写了服务文件。' : '服务文件写好了。'];
  const reload = await systemctl(run, ['daemon-reload']);
  if (failed(reload)) {
    return { ok: false, code: 1, lines: [...lines, `让 systemd 重新读配置失败：${why(reload)}`] };
  }
  const enable = await systemctl(run, ['enable', UNIT_NAME]);
  if (failed(enable)) {
    return { ok: false, code: 1, lines: [...lines, `启用服务失败：${why(enable)}`] };
  }
  // Clear any latched failed state before asking for a start: right after
  // systemd gave up on the unit the start-limit budget is still spent and
  // would veto even this explicit restart (observed on a real systemd
  // 255.4). reset-failed answering non-zero (unit never loaded, nothing to
  // clear) blocks nothing — up-or-not is decided by start/restart alone and
  // reported as today.
  await systemctl(run, ['reset-failed', UNIT_NAME]);
  const startVerb = reinstall ? 'restart' : 'start';
  const started = await systemctl(run, [startVerb, UNIT_NAME]);
  if (failed(started)) {
    return { ok: false, code: 1, lines: [...lines, `起服务失败：${why(started)}`] };
  }
  lines.push(reinstall ? '服务已按新文件重启。' : '服务已启用并起来了。');
  await linger(ctx, run, lines);
  return { ok: true, code: 0, lines };
}

async function status(ctx) {
  const run = runner(ctx);
  if (!fs.existsSync(unitPath(ctx))) {
    return { ok: true, code: 0, lines: ['没装过：这台上没有 mousecrew 后台的服务（要装：mousecrew-server service install）。'] };
  }
  const lines = ['装过了。'];
  const shown = await systemctl(run, ['show', UNIT_NAME, '-p', 'ActiveState,SubState,MainPID,NRestarts,Result,ActiveEnterTimestamp']);
  if (failed(shown)) {
    lines.push(`服务状态读不到：${why(shown)}`);
    return { ok: false, code: 1, lines };
  }
  const props = parseProperties(shown.stdout);
  const pid = Number.parseInt(props.MainPID || '', 10);
  const running = props.ActiveState === 'active' && Number.isInteger(pid) && pid > 0;
  if (running) {
    const uptime = formatUptime(props.ActiveEnterTimestamp);
    lines.push(`在跑：PID ${pid}${uptime ? `，起来了 ${uptime}` : '（起了多久读不出来）'}。`);
    lines.push(...portLines(installedDataDir(ctx), pid, '服务文件'));
  } else if (props.ActiveState === 'failed') {
    // systemd gave up. With this unit's Restart=on-failure and start limit,
    // sitting in failed means the limit was hit — on a real systemd 255 the
    // manager records the last attempt as 'signal' or 'exit-code' (the
    // 'start-limit-hit' Result was never observed there; other versions may
    // still emit it, and this branch covers all three). Say it stopped,
    // where the reason lives, and what rescues it — reading the journal
    // itself is out of scope.
    lines.push('没在跑：连着几次都没起来，systemd 已经停手，不再自己重起了。');
    lines.push('起不来的原因在日志里：journalctl --user -u mousecrew-server');
    lines.push('修好以后敲 mousecrew-server service install 就能救回来（重写服务文件、重新起）。');
  } else if (props.ActiveState === 'activating' && props.SubState === 'auto-restart') {
    // A crash pick-up is pending — say it in her words, never the manager's.
    lines.push('刚退了，几秒后自己会再起来。');
  } else {
    lines.push(`没在跑（${props.SubState || props.ActiveState || '状态读不出来'}）。`);
  }
  const restarts = Number.parseInt(props.NRestarts || '', 10);
  if (Number.isInteger(restarts)) {
    if (props.ActiveState === 'failed' && restarts > 0) {
      // The counter also counts the last scheduled restart, which the start
      // limit then denied — "pulled up N times" would overstate by one.
      lines.push(`systemd 安排过 ${restarts} 次自动重启，最后一次被拦下了，没真起来。`);
    } else {
      lines.push(restarts > 0
        ? `崩了以后被自动拉起来过 ${restarts} 次。`
        : '自动重启计数是 0（这个数只数崩了以后被拉起来的次数）。');
    }
  } else {
    lines.push('崩了以后被拉起来过几次：读不到。');
  }
  await linger(ctx, run, lines);
  return { ok: true, code: 0, lines };
}

async function uninstall(ctx) {
  const run = runner(ctx);
  if (!fs.existsSync(unitPath(ctx))) {
    return { ok: true, code: 0, lines: ['没装过，不用卸。'] };
  }
  const stopped = await systemctl(run, ['stop', UNIT_NAME]);
  if (failed(stopped)) {
    return { ok: false, code: 1, lines: [`停服务失败：${why(stopped)}`, '服务文件还在，没删；修好以后可以再卸一次。'] };
  }
  const disabled = await systemctl(run, ['disable', UNIT_NAME]);
  if (failed(disabled)) {
    return { ok: false, code: 1, lines: ['服务停了，但不再开机起这一步没办成：' + why(disabled), '服务文件还在，没删；修好以后可以再卸一次。'] };
  }
  fs.unlinkSync(unitPath(ctx));
  const reload = await systemctl(run, ['daemon-reload']);
  if (failed(reload)) {
    return { ok: false, code: 1, lines: ['服务停了、开机不再起、服务文件删了，但让 systemd 重新读配置失败：' + why(reload), '它那边可能还记着这份服务——好了以后敲 systemctl --user daemon-reload。'] };
  }
  // The unit file is gone, but systemd can still hold a latched failed
  // record for it (list-units --all then shows it as not-found/failed).
  // Clear that too, best-effort: whatever it answers, the outcome above
  // stands — the file is deleted and boot-start is off either way.
  await systemctl(run, ['reset-failed', UNIT_NAME]);
  return { ok: true, code: 0, lines: ['服务停了、开机不再起、服务文件删了。', '数据目录一个字没动。'] };
}

async function runningPid(ctx) {
  return ownMainPid(ctx, runner(ctx));
}

async function restart(ctx) {
  if (!fs.existsSync(unitPath(ctx))) return { ok: false, code: 1, lines: ['没装过，不能重起。'] };
  const run = runner(ctx);
  await systemctl(run, ['reset-failed', UNIT_NAME]);
  const result = await systemctl(run, ['restart', UNIT_NAME]);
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
  renderUnit,
  status,
  uninstall,
  unitDirectory,
};
