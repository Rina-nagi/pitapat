// live-service.js — install → crash-loop to stopped → install rescues it at
// once → status → crash-loop again → uninstall leaves nothing behind. The real
// SystemService module, real child spawning, a stateful fake systemctl (plus
// loginctl) on PATH, an isolated HOME and data directory. The fake manager
// plays two real-systemd rules the architect verified on the home server
// (systemd 255.4, 2026-10-14): a start/restart against a unit latched failed
// is vetoed while the start-limit budget is spent, and reset-failed clears
// that latch. No real systemd is touched (this Mac has none — the platform
// gate is the one thing flipped by hand here; the real systemd pass happens on
// the home server). Plain script: any failed expectation exits non-zero.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { SystemService, UNIT_NAME } = require('../src/lib/system-service');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-service-live-'));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data-dir');
const fakeBin = path.join(root, 'bin');
fs.mkdirSync(home);
fs.mkdirSync(fakeBin);

const callsLog = path.join(root, 'calls.log');
const stateFile = path.join(root, 'systemd-state');
// The fake manager keeps its own state: start/restart bring the unit up —
// except against a latched failed state, which they refuse, exactly like the
// real start-limit veto; reset-failed clears the latch; stop takes it down;
// show reports what the file says; list-units --all prints the latched
// leftover record, if any. Crash loops are played by writing the failed state
// directly — the exact shapes the architect captured on the real box.
fs.writeFileSync(path.join(fakeBin, 'systemctl'), `#!/bin/sh
echo "systemctl $@" >> ${shellQuote(callsLog)}
verb="$2"
state=${shellQuote(stateFile)}
[ -f "$state" ] && . "$state"
case "$verb" in
  show)
    echo "ActiveState=$STATE"
    echo "SubState=$SUBSTATE"
    echo "MainPID=$MAINPID"
    echo "NRestarts=$NRESTARTS"
    echo "Result=$RESULT"
    if [ "$STATE" = "active" ]; then
      echo "ActiveEnterTimestamp=$(date '+%a %Y-%m-%d %H:%M:%S %Z')"
    fi
    ;;
  start|restart)
    if [ "$STATE" = "failed" ]; then
      echo "Job for mousecrew-server.service failed because a fatal signal was delivered to the control process." >&2
      exit 1
    fi
    printf 'STATE=active\\nSUBSTATE=running\\nMAINPID=4242\\nNRESTARTS=0\\nRESULT=success\\n' > "$state"
    ;;
  reset-failed)
    if [ "$STATE" = "failed" ]; then
      printf 'STATE=inactive\\nSUBSTATE=dead\\nMAINPID=0\\nNRESTARTS=0\\nRESULT=success\\n' > "$state"
    fi
    ;;
  stop)
    printf 'STATE=inactive\\nSUBSTATE=dead\\nMAINPID=0\\nNRESTARTS=0\\nRESULT=success\\n' > "$state"
    ;;
  list-units)
    if [ "$STATE" = "failed" ]; then
      echo "mousecrew-server.service not-found failed failed"
    fi
    ;;
esac
exit 0
`);
fs.writeFileSync(path.join(fakeBin, 'loginctl'), `#!/bin/sh
echo "loginctl $@" >> ${shellQuote(callsLog)}
echo "Linger=no"
exit 0
`);
fs.chmodSync(path.join(fakeBin, 'systemctl'), 0o755);
fs.chmodSync(path.join(fakeBin, 'loginctl'), 0o755);

const env = {
  PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
  HOME: home,
  LANG: 'en_US.UTF-8',
  FAKE_SECRET: 'live-secret-marker-must-not-leak',
};

const service = new SystemService({
  platform: 'linux', // flipped by hand: this Mac has no systemd
  env,
  home,
  user: 'tester',
  nodePath: process.execPath,
  binPath: path.join(__dirname, '..', 'bin', 'mousecrew-server.js'),
});

const failures = [];
function check(name, ok) {
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}`);
  if (!ok) failures.push(name);
}

(async () => {
  console.log('=== service install ===');
  const install = await service.install({ dataDir });
  console.log(install.lines.join('\n'));
  check('install ok', install.ok);

  const unitFile = path.join(home, '.config', 'systemd', 'user', UNIT_NAME);
  const unit = fs.readFileSync(unitFile, 'utf8');
  console.log('\n=== 写出来的服务文件全文 ===');
  process.stdout.write(unit);
  check('启动命令是绝对路径 node + 这份脚本（各自按 systemd 语法加了引号）', unit.includes(`ExecStart="${process.execPath}" `) && unit.includes('bin/mousecrew-server.js" run'));
  check('数据目录算成绝对路径落进去', unit.includes(`--data-dir "${dataDir}"`));
  check('PATH 是此刻的（假 bin 在最前）', unit.includes(`Environment=PATH="${fakeBin}`));
  check('别的环境变量没进服务文件', !unit.includes('live-secret-marker'));
  check('崩了再起 / 起不来不再起 各有对应', /Restart=on-failure/.test(unit) && /StartLimitBurst=/.test(unit));

  // The port line needs the data directory's record to belong to the service PID.
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: 4242, address: '127.0.0.1', port: 18777, version: 'test' }));

  console.log('\n=== service status（装好在跑） ===');
  const status = (await service.status());
  console.log(status.lines.join('\n'));
  check('status ok', status.ok);
  check('说出在跑和 PID', status.lines.some((line) => line.includes('4242')));
  check('说出端口', status.lines.some((line) => line.includes('18777')));
  check('Linger=no 给那句带用户名的 sudo 提醒', status.lines.some((line) => line.includes('sudo loginctl enable-linger tester')));

  // 连掐三次以后的样子（真机观测：failed/failed/signal，NRestarts=3）。
  fs.writeFileSync(stateFile, 'STATE=failed\nSUBSTATE=failed\nMAINPID=0\nNRESTARTS=3\nRESULT=signal\n');
  console.log('\n=== service status（连崩三次，systemd 停手） ===');
  const stopped = (await service.status());
  console.log(stopped.lines.join('\n'));
  check('说出 systemd 停手不再重起', stopped.lines.some((line) => line.includes('不再自己重起')));
  check('指出救回来敲什么（service install）', stopped.lines.some((line) => line.includes('mousecrew-server service install')));

  console.log('\n=== service install（停手十几秒，马上救） ===');
  const rescue = await service.install({ dataDir });
  console.log(rescue.lines.join('\n'));
  check('马上救也救得回来（假 systemd 的 start-limit 拒绝对 failed 的 restart）', rescue.ok);
  check('是重写重装', rescue.lines.some((line) => line.includes('重写')));
  check('假 systemd 先收到 reset-failed 再收到 restart', (() => {
    const calls = fs.readFileSync(callsLog, 'utf8');
    return calls.lastIndexOf('reset-failed') < calls.lastIndexOf('restart mousecrew-server.service')
      && calls.lastIndexOf('reset-failed') >= 0;
  })());

  console.log('\n=== service status（救回来以后） ===');
  const rescued = (await service.status());
  console.log(rescued.lines.join('\n'));
  check('又说出在跑和 PID', rescued.lines.some((line) => line.includes('在跑') && line.includes('4242')));
  check('重启计数归零了', rescued.lines.some((line) => line.includes('计数是 0')));

  // 再来一次：配置写坏起到起不来的样子（真机表：failed/failed/exit-code，NRestarts=2）。
  fs.writeFileSync(stateFile, 'STATE=failed\nSUBSTATE=failed\nMAINPID=0\nNRESTARTS=2\nRESULT=exit-code\n');
  console.log('\n=== service status（配置坏停手） ===');
  const brokenStatus = (await service.status());
  console.log(brokenStatus.lines.join('\n'));
  check('配置坏停手也说出停手', brokenStatus.lines.some((line) => line.includes('不再自己重起')));

  console.log('\n=== service uninstall（从停手态卸） ===');
  const uninstall = (await service.uninstall());
  console.log(uninstall.lines.join('\n'));
  check('uninstall ok', uninstall.ok);
  check('服务文件删了', !fs.existsSync(unitFile));
  check('systemd 里的失败记录清了（list-units --all 没有残留）', (() => {
    const { spawnSync } = require('node:child_process');
    const listed = spawnSync('systemctl', ['--user', 'list-units', '--all'], { env: { PATH: env.PATH, HOME: home }, encoding: 'utf8' });
    return !listed.stdout.includes('mousecrew-server');
  })());

  console.log('\n=== 再 uninstall 一次 ===');
  const again = (await service.uninstall());
  console.log(again.lines.join('\n'));
  check('没装过退出码 0', again.ok);

  console.log('\n=== 假 systemctl/loginctl 被调记录 ===');
  process.stdout.write(fs.readFileSync(callsLog, 'utf8'));
  check('sudo 一次都没被调', !fs.readFileSync(callsLog, 'utf8').includes('sudo'));

  fs.rmSync(root, { recursive: true, force: true });
  if (failures.length) {
    console.log(`\nLIVE-FAIL: ${failures.join(' / ')}`);
    process.exit(1);
  }
  console.log('\nLIVE-OK');
})().catch((error) => {
  console.error('LIVE-FAIL:', error);
  process.exit(1);
});
