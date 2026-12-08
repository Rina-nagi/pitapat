const remoteInstallCommand = require('./remoteInstallCommand');
const releaseVersion = require('./releaseVersion');
const remoteExecStart = require('./remoteExecStart');

const CHANGE_SERVICE = String.raw`
set -eu
root=$1
version=$2
login_path=$3
action=$4
[ ! -L "$root" ] && [ ! -L "$root/versions" ] && [ ! -L "$root/versions/$version" ] || exit 1
base="$root/versions/$version"
node="$base/node/bin/node"
cli="$base/server/bin/mousecrew-server.js"
[ -f "$node" ] && [ -x "$node" ] && [ -f "$cli" ] || exit 1
[ "$(readlink -f -- "$node")" = "$node" ] && [ "$(readlink -f -- "$cli")" = "$cli" ] || exit 1
expected_owner=$5
require_owner "$root" "$expected_owner"
if [ "$action" = uninstall ]; then
  [ "$owner_kind" = app ] && [ "$owner_version" = "$version" ] || exit ${remoteExecStart.refused}
  exec env PATH="$login_path" "$node" "$cli" service "$action"
fi
status=0
env PATH="$login_path" "$node" "$cli" service "$action" >/dev/null || status=$?
read_owner "$root"
if [ "$owner_kind" = app ] && [ "$owner_version" = "$version" ] && [ "$owner_stamp" != "$expected_owner" ]; then
  printf '%s\n' "$owner_stamp"
fi
[ "$status" -eq 0 ]
`;

const PID = String.raw`
set -eu
pid=$(LC_ALL=C systemctl --user show mousecrew-server -p MainPID --value)
printf '%s\000' "$pid"
head -c 32769 -- "$HOME/.config/mousecrew/server.json"
`;

const FAILURE = String.raw`
LC_ALL=C systemctl --user show mousecrew-server -p ActiveState,Result,NRestarts
printf '\000'
head -c 32769 -- "$HOME/.config/mousecrew/last-start-failure.json"
printf '\000'
LC_ALL=C journalctl --user -u mousecrew-server -n 20 --no-pager
exit 0
`;

const LINGER = String.raw`
name=$(id -un) || exit 1
require_owner "$1" "$2"
loginctl enable-linger "$name" </dev/null >/dev/null 2>&1 || :
exec loginctl show-user "$name" -p Linger
`;

function remoteInstallService(action, target, version, expectedOwner) {
  if (action === 'pid') return remoteInstallCommand(PID);
  if (action === 'failure') return remoteInstallCommand(FAILURE);
  if (action === 'linger') return remoteInstallCommand(`${remoteExecStart.script}\n${LINGER}`, target.realRoot, target.ownerStamp);
  if (!['install', 'uninstall'].includes(action) || !releaseVersion(version)) throw new Error('无效的后台版本或操作。');
  return remoteInstallCommand(`${remoteExecStart.script}\n${CHANGE_SERVICE}`, target.realRoot, version, target.loginPath, action, expectedOwner);
}

module.exports = remoteInstallService;
