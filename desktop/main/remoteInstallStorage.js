const remoteInstallCommand = require('./remoteInstallCommand');
const remoteExecStart = require('./remoteExecStart');
const serverBundle = require('./serverBundle');
const SshInstallSession = require('./SshInstallSession');

const NOT_LOCK_SIDE = 76;

const setup = String.raw`
set -eu
umask 077
root=$1
real_root=$2
shift 2
versions="$root/versions"
incoming="$root/incoming"

assert_root() {
  [ ! -L "$root" ] && [ "$(readlink -m -- "$root")" = "$real_root" ]
}

plain_dir() {
  [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -d "$1" ]; }
}

assert_child() {
  assert_root && plain_dir "$1" && [ -d "$1" ]
}

version_name() {
  case "$1" in *[!0-9.]*) return 1;; esac
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

no_entry() {
  [ ! -e "$1" ] && [ ! -L "$1" ]
}

entry_path_ok() {
  [ ! -L "$1" ] && [ -f "$1" ]
}
`;

function guardedWrite(before, write) {
  return `${remoteExecStart.script}\ninitial_owner=$1\nshift\n${before}\nrequire_owner "$real_root" "$initial_owner"\n${write}`;
}

const stagingWrites = {
  prepareIncoming: guardedWrite(String.raw`
assert_root && plain_dir "$incoming" || exit 1
`, String.raw`
mkdir -p -- "$incoming"
assert_child "$incoming" || exit 1
for item in "$incoming/$1-"*"-$2-$3.tar.xz."*; do
  entry_path_ok "$item" || continue
  file=\${item##*/}
  version=\${file#"$1-"}
  version=\${version%%"-$2-$3.tar.xz."*}
  tag=\${file##*.tar.xz.}
  version_name "$version" || continue
  case "$tag" in ''|*[!a-f0-9-]*) continue;; esac
  rm -- "$item"
done
`),
  receive: guardedWrite(String.raw`
lock="$root/install.lock"
entry_path_ok "$lock" && [ "$(cat -- "$lock")" = "$3" ] || exit ${NOT_LOCK_SIDE}
held=0
flock -n -E ${SshInstallSession.lockBusy} "$lock" true || held=$?
[ "$held" = ${SshInstallSession.lockBusy} ] || exit ${NOT_LOCK_SIDE}
assert_child "$incoming" || exit 1
file="$incoming/$1.$2"
no_entry "$file" || exit 1
`, String.raw`
printf '%s\n' "$4"
set -C
exec cat >"$file"
`),
  finalize: guardedWrite(String.raw`
assert_child "$incoming" || exit 1
partial="$incoming/$1.$2"
full="$incoming/$1"
entry_path_ok "$partial" || exit 1
readback=$(sha256sum <"$partial") || exit 1
`, String.raw`
if [ "\${readback%% *}" != "$3" ]; then
  rm -- "$partial"
  exit 74
fi
if [ -L "$full" ] || [ -d "$full" ]; then exit 1; fi
mv -fT -- "$partial" "$full"
`),
  unpack: guardedWrite(String.raw`
assert_child "$incoming" && plain_dir "$versions" || exit 1
`, String.raw`
mkdir -p -- "$versions"
assert_child "$versions" || exit 1
archive="$incoming/$1"
entry_path_ok "$archive" || exit 1
stage="$versions/.unpack-$2-$3"
mkdir -- "$stage"
if ! tar --no-same-owner --no-same-permissions --keep-old-files -xJf "$archive" -C "$stage"; then
  rm -rf -- "$stage"
  exit 1
fi
expected="$stage/$4"
for item in "$stage"/* "$stage"/.[!.]* "$stage"/..?*; do
  no_entry "$item" && continue
  if [ "$item" != "$expected" ]; then rm -rf -- "$stage"; exit 1; fi
done
if ! plain_dir "$expected" || ! [ -d "$expected" ] || ! entry_path_ok "$expected/BUNDLE.json"; then
  rm -rf -- "$stage"
  exit 1
fi
for component in node server pi; do
  if ! plain_dir "$expected/$component" || ! [ -d "$expected/$component" ]; then
    rm -rf -- "$stage"
    exit 1
  fi
done
head -c 65537 -- "$expected/BUNDLE.json"
`),
};

const scripts = {
  discard: String.raw`
assert_child "$versions" || exit 1
stage="$versions/.unpack-$1-$2"
if [ -d "$stage" ] && [ ! -L "$stage" ]; then rm -rf -- "$stage"; fi
`,
  lock: String.raw`
assert_root || exit 1
mkdir -p -- "$root"
assert_root || exit 1
lock="$root/install.lock"
[ ! -L "$lock" ] && { [ ! -e "$lock" ] || [ -f "$lock" ]; } || exit 1
exec flock -n -E "$1" "$lock" sh -c 'printf "%s\n" "$3" >"$2" && printf "%s\n" "$1" && exec cat >/dev/null' lock "$2" "$lock" "$3"
`,
  promote: `${remoteExecStart.script}\n${String.raw`
assert_child "$versions" && version_name "$1" || exit 1
stage="$versions/.unpack-$1-$2"
source="$stage/$3"
target="$versions/$1"
plain_dir "$stage" && plain_dir "$source" && [ -d "$source" ] && plain_dir "$target" || exit 1
[ "$1" != "$4" ] || exit 1
require_owner "$real_root" "$5"
[ ! -d "$target" ] || rm -rf -- "$target"
mv -T -- "$source" "$target"
rmdir -- "$stage"
`}`,
  list: String.raw`
assert_child "$versions" || exit 0
for item in "$versions"/*; do
  [ -d "$item" ] && [ ! -L "$item" ] || continue
  name=\${item##*/}
  if version_name "$name"; then printf '%s\n' "$name"; fi
done
`,
  cleanup: `${remoteExecStart.script}\n${String.raw`
assert_child "$versions" && [ -r "$versions" ] && [ -x "$versions" ] || exit 0
plain_dir "$incoming" || exit 0
keep=$1
prior=$2
expected_owner=$3
archive_prefix="$4-"
archive_suffix="-$5-$6.tar.xz"
set --
for item in "$versions"/* "$versions"/.unpack-*; do
  no_entry "$item" && continue
  name=\${item##*/}
  [ "$name" != "$keep" ] && [ "$name" != "$prior" ] || continue
  if ! version_name "$name"; then
    case "$name" in *[!a-z0-9.-]*) continue;; esac
    printf '%s\n' "$name" | grep -Eq '^\.unpack-[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9-]+$' || continue
  fi
  [ ! -L "$item" ] || exit 0
  [ -d "$item" ] || continue
  set -- "$@" "$item"
done
assert_child "$versions" || exit 0
for item do
  [ ! -L "$item" ] || exit 0
done
require_owner "$real_root" "$expected_owner"
[ "$owner_kind" = app ] && [ "$owner_version" = "$keep" ] || exit ${remoteExecStart.refused}
plain_dir "$incoming" || exit 0
for item do
  rm -rf -- "$item"
done
for item in "$incoming/$archive_prefix"*"$archive_suffix"; do
  entry_path_ok "$item" || continue
  name=\${item##*/}
  version=\${name#"$archive_prefix"}
  version_name "\${version%"$archive_suffix"}" || continue
  rm -- "$item"
done
`}`,
};

function remoteInstallStorage(target, action, ...args) {
  const stagingWrite = stagingWrites[action];
  const script = (stagingWrite ?? scripts[action]).replaceAll('\\${', '${');
  if (stagingWrite) args.unshift(target.ownerStamp);
  if (action === 'prepareIncoming' || action === 'cleanup') args.push(serverBundle.name, serverBundle.platform, serverBundle.arch);
  return remoteInstallCommand(`${setup}\n${script}`, target.root, target.realRoot, ...args);
}

remoteInstallStorage.lock = (target, token) => remoteInstallStorage(target, 'lock', String(SshInstallSession.lockBusy), SshInstallSession.lockReady, token);
remoteInstallStorage.prepareIncoming = target => remoteInstallStorage(target, 'prepareIncoming');
remoteInstallStorage.receive = (target, archive, tag, token) => remoteInstallStorage(target, 'receive', archive, tag, token, SshInstallSession.receiveReady);
remoteInstallStorage.notLockSide = NOT_LOCK_SIDE;
module.exports = remoteInstallStorage;
