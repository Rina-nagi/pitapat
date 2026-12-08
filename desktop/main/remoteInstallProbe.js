const remoteExecStart = require('./remoteExecStart');
const remoteInstallCommand = require('./remoteInstallCommand');

const inspect = String.raw`
export LC_ALL=C
mark() { printf '%s\000%s\000' "$1" "$2"; }

login_path() {
  value=
  if [ -n "$SHELL" ] && command -v timeout >/dev/null 2>&1; then
    found=$(timeout -k 1 10 "$SHELL" -lc 'printf "\n__PITAPAT_LOGIN_PATH__=%s\n" "$PATH"' 2>/dev/null) || found=
    value=$(printf '%s\n' "$found" | sed -n 's/^__PITAPAT_LOGIN_PATH__=//p' | tail -n 1)
  fi
  printf '%s' "\${value:-$PATH}"
}

root="\${XDG_DATA_HOME:-$HOME/.local/share}/mousecrew/server"
mark probe 1
mark system "$(uname -sm)"
mark libc "$(getconf GNU_LIBC_VERSION 2>/dev/null)"
manager=unavailable
if command -v systemctl >/dev/null 2>&1; then
  manager=$(systemctl --user is-system-running 2>/dev/null)
fi
mark manager "$manager"
missing=
for tool in tar xz flock sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then missing="\${missing:+$missing }$tool"; fi
done
mark missing "$missing"
name=$(id -un)
mark user "$name"
mark linger "$(loginctl show-user "$name" -p Linger 2>/dev/null)"
mark path "$(login_path)"
case "$root" in /*) ;; *) exit 0;; esac
real_root=$(readlink -m -- "$root") || exit 0
mark root "$root"
mark realRoot "$real_root"
ancestor=$(reachable_ancestor "$root") || exit 0
mark freeKb "$(df -Pk -- "$ancestor" | awk 'NR == 2 { print $4 }')"
read_owner "$real_root"
mark owner "$owner_kind"
if [ "$owner_kind" = app ]; then mark version "$owner_version"; fi
if [ -n "$owner_stamp" ]; then mark ownerStamp "$owner_stamp"; fi
`.replaceAll('\\${', '${');

function fields(stdout) {
  const values = stdout.split('\0');
  if (values.pop() !== '' || values.length % 2 || values[0] !== 'probe' || values[1] !== '1') return new Map();
  const result = new Map();
  for (let index = 2; index < values.length; index += 2) {
    if (result.has(values[index])) return new Map();
    result.set(values[index], values[index + 1]);
  }
  return result;
}

function unsupported(snapshot) {
  const system = snapshot.get('system');
  if (system && system !== 'Linux x86_64') return '只支持 x86_64 Linux。';
  const libc = /^glibc (\d+)\.(\d+)(?:\.\d+)?$/.exec(snapshot.get('libc'));
  if (!libc && snapshot.has('libc')) return '这台设备不是 glibc 系统。';
  if (libc && (Number(libc[1]) < 2 || (Number(libc[1]) === 2 && Number(libc[2]) < 28))) {
    return '需要 glibc 2.28 或更新版本。';
  }
  const manager = snapshot.get('manager');
  if (manager !== undefined && !['running', 'degraded', 'starting'].includes(manager)) {
    return '这台设备没有可用的 systemd 用户服务。';
  }
  const missing = snapshot.get('missing');
  if (missing) return `这台设备缺少 ${missing}。`;
  return null;
}

function known(snapshot, common) {
  const { user, root, realRoot, path: loginPath, owner, version, freeKb, ownerStamp } = Object.fromEntries(snapshot);
  const freeBytes = Number(freeKb) * 1024;
  if (!snapshot.get('system') || !snapshot.has('libc') || !snapshot.has('manager') || !snapshot.has('missing')
      || !user || !root || !realRoot || !loginPath || !/^\d+$/.test(freeKb ?? '')
      || !Number.isSafeInteger(freeBytes) || !['none', 'app', 'self'].includes(owner)
      || (owner === 'none' && ownerStamp !== 'none') || (owner === 'app' && (!version || !ownerStamp?.startsWith('app:')))) {
    return { ...common, kind: 'unknown', reason: '读不到这台设备的后台或安装目录。' };
  }
  return { ...common, kind: owner, user, root, realRoot, loginPath, version: version ?? null, freeBytes, ownerStamp };
}

async function remoteInstallProbe(session) {
  const { code, stdout } = await session.run(remoteInstallCommand(`${remoteExecStart.script}\n${inspect}`), 20_000);
  const snapshot = code === 0 ? fields(stdout) : new Map();
  const lingerValue = snapshot.get('linger');
  const linger = lingerValue === 'Linger=yes' ? true : lingerValue === 'Linger=no' ? false : null;
  const user = snapshot.get('user');
  const lingerCommand = linger === true || !user ? null : `sudo loginctl enable-linger '${user.replace(/'/g, `'"'"'`)}'`;
  const common = { linger, lingerCommand };
  const reason = unsupported(snapshot);
  if (reason) return { ...common, kind: 'unsupported', reason };
  return known(snapshot, common);
}

module.exports = remoteInstallProbe;
