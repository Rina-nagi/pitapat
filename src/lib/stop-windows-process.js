'use strict';

const stopWindowsProcessTree = require('../../kit/core/background/stopWindowsProcessTree');
const { createSay } = require('./logbook');

const fallbackSay = createSay({ kind: 'runtime' });
const cleanups = new WeakMap();

function stopWindowsProcess(proc, warn, onSignal = () => {}) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(proc?.pid)) return false;
  const report = message => { if (!warn(message)) fallbackSay('warn', message); };
  const cleanup = stopWindowsProcessTree(proc, proc._mousecrewSpawnedAt[0], proc._mousecrewSpawnedAt[1], onSignal, report)
    .catch(error => { report(`收窗口进程树失败：${error.message}`); return false; });
  cleanups.set(proc, cleanup);
  return true;
}

stopWindowsProcess.cleanupFor = proc => cleanups.get(proc) || null;

module.exports = stopWindowsProcess;
