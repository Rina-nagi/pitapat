const path = require('node:path');
const findGitBash = require('./findGitBash');
const readWindowsProcesses = require('./readWindowsProcesses');
const readWindowsProcessGroup = require('./readWindowsProcessGroup');

function nativeTreeRows(roots, rows) {
  const owned = new Map(roots.map(row => [row.pid, row]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      const parent = owned.get(row.ppid);
      if (parent && row.birthMs >= parent.birthMs && !owned.has(row.pid)) {
        owned.set(row.pid, row);
        changed = true;
      }
    }
  }
  return [...owned.values()];
}

function* killNativeTrees(roots) {
  if (!roots.length) return;
  const executable = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
  const result = yield { executable, args: ['/F', '/T', ...roots.flatMap(row => ['/PID', String(row.pid)])], options: {
    windowsHide: true,
    encoding: 'buffer',
    timeout: 6000,
    maxBuffer: 1024 * 1024,
  } };
  if (result.error || result.status !== 0) {
    const current = yield* readWindowsProcesses([]);
    if (roots.some(row => current.some(now => now.pid === row.pid && now.birthTicks === row.birthTicks))) {
      throw new Error(`Windows native process-tree stop failed: ${result.error?.message || `exit ${result.status}`}; stdout(base64)=${result.stdout?.toString('base64')}; stderr(base64)=${result.stderr?.toString('base64')}`);
    }
  }
}

function* windowsProcessStop(command) {
  if (!Number.isSafeInteger(command.pid) || command.pid < 2 || !Number.isFinite(Date.parse(command.startedAt))) {
    throw new TypeError('Windows command process identity is invalid');
  }
  const shell = command.groupId ? findGitBash() : null;
  let members = shell ? yield* readWindowsProcessGroup(shell, command.groupId, command.marker) : [];
  let snapshot = yield* readWindowsProcesses(members.map(row => row.winpid));
  let root = snapshot.find(row => row.pid === command.pid);
  if (root && root.birthMs > Date.parse(command.startedAt)) {
    return { stopped: false, reason: `Windows 进程 ${command.pid} 的号已经给了别人，不收` };
  }
  if (!command.groupId) {
    if (command.marker) {
      if (command.child && !root) return { stopped: true };
      return { stopped: false, reason: `Windows 命令 ${command.pid} 没有可核实的组身份，不按组收` };
    }
    if (!root) return { stopped: false };
    const tracked = nativeTreeRows([root], snapshot);
    yield* killNativeTrees([root]);
    const current = yield* readWindowsProcesses([]);
    if (tracked.some(row => current.some(now => now.pid === row.pid && now.birthTicks === row.birthTicks))) {
      throw new Error('Windows original process tree is still running after stop');
    }
    return { stopped: true };
  }
  let typed;
  let checked;
  for (let attempt = 0; attempt < 3; attempt++) {
    const unproven = members.find(row => !row.owned);
    if (unproven) {
      return { stopped: false, reason: `Windows 组 ${command.groupId} 的成员 ${unproven.pid}（Windows ${unproven.winpid}）证明不了属于这条命令，不收` };
    }
    typed = members.map(member => snapshot.find(row => row.pid === member.winpid));
    const unknown = typed.findIndex(row => !row || row.kind === 'unknown' || row.kind === null);
    if (unknown !== -1) {
      return { stopped: false, reason: `Windows 组 ${command.groupId} 的成员 ${members[unknown].pid}（Windows ${members[unknown].winpid}）无法核实运行时，不收` };
    }
    checked = yield* readWindowsProcessGroup(shell, command.groupId, command.marker);
    const unconfirmed = checked.find(row => !row.owned || !members.some(before => before.pid === row.pid && before.winpid === row.winpid));
    if (!unconfirmed) break;
    if (!unconfirmed.owned || attempt === 2) {
      return { stopped: false, reason: `Windows 组 ${command.groupId} 的成员 ${unconfirmed.pid}（Windows ${unconfirmed.winpid}）在读表期间变化，无法核实当前身份，不收` };
    }
    members = yield* readWindowsProcessGroup(shell, command.groupId, command.marker);
    snapshot = yield* readWindowsProcesses(members.map(row => row.winpid));
    root = snapshot.find(row => row.pid === command.pid);
    if (root && root.birthMs > Date.parse(command.startedAt)) {
      return { stopped: false, reason: `Windows 进程 ${command.pid} 的号已经给了别人，不收` };
    }
  }
  const native = typed.filter(row => row.kind === 'native' && checked.some(member => member.winpid === row.pid));
  const tracked = nativeTreeRows(native, snapshot);
  yield* killNativeTrees(native);
  const afterNative = yield* readWindowsProcessGroup(shell, command.groupId, command.marker);
  const changed = afterNative.find(row => !row.owned);
  if (changed) {
    return { stopped: false, reason: `Windows 组 ${command.groupId} 在原生收树后，成员 ${changed.pid}（Windows ${changed.winpid}）无法证明归属，不收整组` };
  }
  let killed;
  if (afterNative.length) {
    killed = yield { executable: shell, args: ['-c', 'builtin kill -KILL -- -$1', 'mousecrew-stop-group', String(command.groupId)], options: {
      env: { ...process.env, BASH_ENV: '' },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 6000,
      maxBuffer: 1024 * 1024,
    } };
  }
  const remaining = yield* readWindowsProcessGroup(shell, command.groupId, command.marker);
  if (remaining.some(row => row.owned)) {
    throw new Error(`Windows process group is still running after stop: ${killed?.error?.message || killed?.stderr || command.groupId}`);
  }
  if (command.child) command.child.kill('SIGKILL');
  const current = yield* readWindowsProcesses([]);
  if (tracked.some(row => current.some(now => now.pid === row.pid && now.birthTicks === row.birthTicks))) {
    throw new Error('Windows native descendants are still running after stop');
  }
  return { stopped: members.length > 0 || Boolean(root) };
}

module.exports = windowsProcessStop;
