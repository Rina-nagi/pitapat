'use strict';

const readWindowsProcesses = require('./readWindowsProcesses');
const runWindowsStepsAsync = require('./runWindowsStepsAsync');
const stopWindowsProcessIdentities = require('./stopWindowsProcessIdentities');

function tree(root, rows) {
  const selected = new Map([[root.pid, root]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      const parent = selected.get(row.ppid);
      if (parent && row.birthMs >= parent.birthMs && !selected.has(row.pid)) {
        selected.set(row.pid, row);
        changed = true;
      }
    }
  }
  return selected;
}

async function stopWindowsProcessTree(proc, startedAt, spawnedAt, onSignal, warn) {
  const read = () => runWindowsStepsAsync(readWindowsProcesses([]));
  let before = null;
  let clean = true;
  try {
    before = await read();
  } catch (error) {
    clean = false;
    warn(`杀前没读到表，可能漏：${error.message}`);
  }
  const root = before?.find(row => row.pid === proc.pid && row.birthMs >= startedAt && row.birthMs <= spawnedAt);
  if (before && !root) { clean = false; warn('杀前无法确认窗口进程身份，可能漏'); }
  const selected = root ? tree(root, before) : new Map();
  const stoppedAt = Date.now();
  let killed = false;
  try { killed = proc.kill('SIGTERM'); if (!killed) clean = false; }
  catch (error) { clean = false; warn(`结束窗口进程失败：${error.message}`); }
  try { proc.stdin.end(); } catch {}
  onSignal();
  try {
    const after = await read();
    const current = new Map(after.map(row => [row.pid, row]));
    if (killed) {
      for (const row of after) {
        if (row.ppid === proc.pid && row.birthMs > startedAt && row.birthMs < stoppedAt && !selected.has(row.pid)) {
          selected.set(row.pid, row);
        }
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of after) {
        const parent = selected.get(row.ppid);
        const now = parent && current.get(parent.pid);
        if (!parent || selected.has(row.pid) || row.birthMs < parent.birthMs || row.birthMs >= stoppedAt) continue;
        if (!now || now.birthTicks !== parent.birthTicks) { clean = false; warn('父进程身份无法确认，可能漏'); continue; }
        selected.set(row.pid, row);
        changed = true;
      }
    }
    const targets = [...selected.values()].filter(row => row.pid !== proc.pid && current.get(row.pid)?.birthTicks === row.birthTicks);
    for (const row of selected.values()) {
      if (row.pid !== proc.pid && current.has(row.pid) && current.get(row.pid).birthTicks !== row.birthTicks) warn(`进程 ${row.pid} 的身份已变化，不收`);
    }
    const failures = await stopWindowsProcessIdentities(targets);
    if (failures.trim()) {
      if (failures.trim().split(/\r?\n/).some(line => !/^\d+:changed$/.test(line.trim()))) clean = false;
      warn(`进程身份或结束失败，不收：${failures.trim()}`);
    }
  } catch (error) {
    clean = false;
    warn(`收窗口进程树失败，可能漏：${error.message}`);
  }
  return clean;
}

module.exports = stopWindowsProcessTree;
