const SCRIPT = `builtin set +x; target=$1; expected="MOUSECREW_COMMAND_TOKEN=$2"; set -f
table=$(/usr/bin/ps -W) || exit $?
while IFS= read -r line; do
  set -- $line
  if [ "\${1-}" = I ]; then shift; fi
  [[ "\${1-}" =~ ^[0-9]+$ && "\${2-}" =~ ^[0-9]+$ && "\${3-}" = "$target" && "\${4-}" =~ ^[0-9]+$ ]] || continue
  pid=$1; ppid=$2; pgid=$3; winpid=$4; matched=0
  if [ -r "/proc/$pid/environ" ]; then
    while IFS= read -r -d '' entry || [ -n "$entry" ]; do
      if [ "$entry" = "$expected" ]; then matched=1; fi
    done < "/proc/$pid/environ"
  fi
  printf '%s %s %s %s %s\\n' "$pid" "$ppid" "$pgid" "$winpid" "$matched"
done <<< "$table"`;

function* readWindowsProcessGroup(shell, groupId, marker) {
  if (!Number.isSafeInteger(groupId) || groupId < 2 || !/^[a-f0-9-]{36}$/.test(marker)) {
    throw new TypeError('Windows process-group identity is invalid');
  }
  const result = yield { executable: shell, args: ['-c', SCRIPT, 'mousecrew-process-group', String(groupId), marker], options: {
    env: { ...process.env, BASH_ENV: '' },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 6000,
    maxBuffer: 1024 * 1024,
  } };
  if (result.error || result.status !== 0) {
    throw new Error(`Windows process-group read failed: ${result.error?.message || result.stderr}`);
  }
  return result.stdout.split(/\r?\n/).filter(Boolean).map(line => {
    const values = line.split(' ').map(Number);
    if (values.length !== 5 || values.some(value => !Number.isSafeInteger(value))
        || values[0] < 2 || values[2] !== groupId || values[3] < 2 || ![0, 1].includes(values[4])) {
      throw new Error('Windows process-group reader returned an invalid row');
    }
    return { pid: values[0], ppid: values[1], groupId: values[2], winpid: values[3], owned: values[4] === 1 };
  });
}

module.exports = readWindowsProcessGroup;
