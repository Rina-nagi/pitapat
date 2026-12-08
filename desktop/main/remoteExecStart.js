const refused = 75;
const script = String.raw`
exec_paths() {
  awk '
    function take(arg,    token, ch, i, nextChar, decoded, check) {
      sub(/^[ \t]+/, "", rest)
      if (substr(rest, 1, 1) != "\"") {
        match(rest, /^[^ \t]+/)
        token = substr(rest, 1, RLENGTH)
        rest = substr(rest, RLENGTH + 1)
        if (index(token, "%") || index(token, "\\") || index(token, "\"") || (arg && index(token, "$"))) return ""
        return token
      }
      for (i = 2; i <= length(rest); ++i) {
        ch = substr(rest, i, 1)
        if (ch == "\"") {
          rest = substr(rest, i + 1)
          if (rest != "" && rest !~ /^[ \t]/) return ""
          check = decoded
          gsub(/%%/, "", check)
          if (check ~ /%/) return ""
          gsub(/%%/, "%", decoded)
          if (arg) {
            gsub(/\$\$/, "", check)
            if (check ~ /\$/) return ""
            gsub(/\$\$/, "$", decoded)
          }
          return decoded
        }
        if (ch == "\\") {
          nextChar = substr(rest, ++i, 1)
          if (nextChar != "\\" && nextChar != "\"") return ""
          ch = nextChar
        }
        decoded = decoded ch
      }
      return ""
    }
    /^[ \t]*ExecStart[ \t]*=/ {
      count++
      rest = $0
      sub(/^[ \t]*ExecStart[ \t]*=/, "", rest)
      node = take(0)
      script = take(1)
    }
    END {
      if (count != 1 || node == "") exit 1
      printf "%s\n%s\n", node, script
    }
  ' "$1"
}

unit_stamp() {
  [ ! -L "$1" ] && [ -f "$1" ] && [ -r "$1" ] || return 1
  stat -c '%d:%i:%y:%z:%s' -- "$1" 2>/dev/null
}

manager_field() {
  printf '%s\n' "$properties" | awk -v key="$1=" -v optional="\${2:-0}" '
    index($0, key) == 1 { count++; value = substr($0, length(key) + 1) }
    END { if (count > 1 || (!count && !optional)) exit 1; print value }
  '
}

read_manager() {
  manager_status=0
  properties=$(LC_ALL=C systemctl --user show --all --no-pager mousecrew-server.service \
    -p LoadState -p FragmentPath -p DropInPaths -p NeedDaemonReload -p ExecStart 2>/dev/null) || manager_status=$?
  load_state=$(manager_field LoadState) || return 1
  case "$manager_status:$load_state" in 0:*|4:not-found) ;; *) return 1;; esac
  fragment=$(manager_field FragmentPath) && dropins=$(manager_field DropInPaths) &&
    reload=$(manager_field NeedDaemonReload) && effective=$(manager_field ExecStart 1)
}

exec_matches_manager() {
  case "$effective" in *' }'*'{ path='*) return 1;; esac
  prefix="{ path=$1 ; argv[]=$1 $2 run"
  case "$effective" in
    "$prefix ; ignore_errors=no ; "*' }'|"$prefix --data-dir "*' ; ignore_errors=no ; '*' }') return 0;;
    *) return 1;;
  esac
}

unit_owner() {
  probe_unit=$1
  owner_root=$2
  if [ -L "$probe_unit" ]; then owner_kind=self; return; fi
  before=$(unit_stamp "$probe_unit") || return 0
  paths=$(exec_paths "$probe_unit") || return 0
  node_path=$(printf '%s\n' "$paths" | sed -n '1p')
  cli_path=$(printf '%s\n' "$paths" | sed -n '2p')
  case "$node_path $cli_path" in *'/../'*|*'/./'*) owner_kind=self; return;; esac
  case "$node_path" in "$owner_root"/versions/*/node/bin/node) ;; *) owner_kind=self; return;; esac
  relative=\${node_path#"$owner_root"/versions/}
  candidate=\${relative%/node/bin/node}
  case "$candidate" in ''|.|..|*/*) owner_kind=self; return;; esac
  expected_cli="$owner_root/versions/$candidate/server/bin/mousecrew-server.js"
  if [ "$cli_path" != "$expected_cli" ]; then owner_kind=self; return; fi
  real_node=$(readlink -m -- "$node_path") || return 0
  real_cli=$(readlink -m -- "$cli_path") || return 0
  if [ "$real_node" != "$node_path" ] || [ "$real_cli" != "$cli_path" ]; then owner_kind=self; return; fi
  [ -n "$effective" ] || return 0
  if ! exec_matches_manager "$node_path" "$cli_path"; then owner_kind=self; return; fi
  after=$(unit_stamp "$probe_unit") || return 0
  [ "$before" = "$after" ] || return 0
  owner_kind=app
  owner_version=$candidate
  owner_stamp="app:$after"
}

read_owner() {
  owner_kind=unknown
  owner_version=
  owner_stamp=
  cfg=\${XDG_CONFIG_HOME:-$HOME/.config}
  service_dir="$cfg/systemd/user"
  unit="$service_dir/mousecrew-server.service"
  case "$cfg" in /*) ;; *) return;; esac
  read_manager || return 0
  case "$load_state" in
    not-found)
      [ ! -e "$unit" ] && [ ! -L "$unit" ] || return 0
      [ -z "$fragment$dropins$effective" ] && [ "$reload" = no ] || return 0
      reachable_ancestor "$service_dir" >/dev/null || return 0
      owner_kind=none
      owner_stamp=none;;
    loaded)
      if [ -n "$dropins" ] || { [ -n "$fragment" ] && [ "$fragment" != "$unit" ]; }; then owner_kind=self; return; fi
      [ "$reload" = no ] && [ "$fragment" = "$unit" ] || return 0
      unit_owner "$unit" "$1";;
    masked|bad-setting|error) owner_kind=self;;
  esac
}

reachable_ancestor() {
  item=$1
  while [ ! -e "$item" ] && [ ! -L "$item" ]; do
    parent=$(dirname -- "$item") || return 1
    [ "$parent" != "$item" ] || return 1
    item=$parent
  done
  [ -d "$item" ] && [ -x "$item" ] || return 1
  printf '%s' "$item"
}

require_owner() {
  read_owner "$1"
  [ -n "$2" ] && [ "$owner_stamp" = "$2" ] || exit ${refused}
}
`.replaceAll('\\${', '${');

const remoteExecStart = { script, refused, refusal: '这台设备的服务归属变了或读不准。' };

module.exports = remoteExecStart;
