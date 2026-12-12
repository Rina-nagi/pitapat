const fs = require('node:fs');
const BackgroundLedger = require('./ledger');
const stopProcessGroup = require('./process-group');
const WindowsProcessIdentity = require('./WindowsProcessIdentity');
const stopWindowsProcessGroupSync = require('./stopWindowsProcessGroupSync');

function cleanupBackgroundLedger(file, onWarning, waitForGroup) {
  const ledger = new BackgroundLedger(file);
  const tasks = ledger.claim();
  let count = 0;
  for (const task of tasks) {
    if (process.platform !== 'win32') {
      const closing = stopProcessGroup(task.pid);
      waitForGroup?.(closing);
      count += 1;
      continue;
    }
    const directory = WindowsProcessIdentity.ledgerDirectory(file);
    let result;
    try {
      const identity = task.windowsMarker ? WindowsProcessIdentity.read(directory, task.id) : null;
      const groupId = task.windowsGroupId ?? identity?.groupId;
      result = stopWindowsProcessGroupSync({ pid: task.pid, startedAt: task.startedAt, groupId, marker: task.windowsMarker });
    } catch (error) {
      onWarning?.(`后台命令 ${task.id}（组 ${task.windowsGroupId ?? '尚未写出'}）未收：${error.message}`);
      continue;
    }
    if (result.reason) {
      onWarning?.(`后台命令 ${task.id}：${result.reason}`);
      continue;
    }
    if (result.stopped) count += 1;
    if (task.windowsMarker) {
      try { fs.unlinkSync(WindowsProcessIdentity.filePath(directory, task.id)); } catch (error) {
        if (error.code !== 'ENOENT') onWarning?.(`后台命令 ${task.id} 的组身份文件清理失败：${error.message}`);
      }
    }
  }
  return count;
}

module.exports = cleanupBackgroundLedger;
