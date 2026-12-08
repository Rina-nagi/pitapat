'use strict';

const { readDeviceResources, diskLowBytes } = require('./device-resources');
const { createSay } = require('./logbook');

const GIB = 1024 ** 3;
const HOUR = 60 * 60 * 1000;

function createDiskLowAlert({ manager, mainAgent, report, directory, logbook,
  now = Date.now, readResources = readDeviceResources, setTimer = setInterval, clearTimer = clearInterval }) {
  const say = createSay({ logbook, kind: 'disk-low' });
  let low = false;
  let history = [];
  let lastDrop = -Infinity;
  let readFailed = false;
  let stopped = false;

  function writeLog(message) {
    if (!stopped) say('warn', message);
  }

  function send(eventName, disk, threshold, peak) {
    const sender = manager.get(mainAgent.resolve().window)
      || manager.list().find(cfg => cfg.transport === 'local');
    if (!sender) {
      writeLog(`${eventName}：没有本机窗口，这次不发、不补报`);
      return;
    }
    const gib = bytes => (bytes / GIB).toFixed(1);
    const dropped = peak === null ? '' : `一小时里从 ${gib(peak)} GiB 掉到 ${gib(disk.freeBytes)} GiB。`;
    const message = `【壳子报的，不是哪个窗口自己说的】\n${eventName}：还剩 ${gib(disk.freeBytes)} GiB，总共 ${gib(disk.totalBytes)} GiB，快满线是 ${gib(threshold)} GiB。${dropped}\n看看合了的单的工作树、测试现场、构建产物和下载`;
    try {
      void Promise.resolve(report(sender.id, message, {
        caller: 'disk-low', eventName, userWindowId: null, userWindowName: 'App 后台',
      })).catch(() => writeLog('磁盘提醒报告出口没有接住，本次不重试'));
    } catch {
      writeLog('磁盘提醒报告出口没有接住，本次不重试');
    }
  }

  function check() {
    if (stopped) return;
    const disk = readResources({ directory }).disk;
    if (disk === null) {
      if (!readFailed) writeLog('磁盘读数失败，这次不报、不改状态');
      readFailed = true;
      return;
    }
    readFailed = false;
    const at = now();
    const threshold = diskLowBytes(disk.totalBytes);
    if (!low && disk.low) {
      low = true;
      send('磁盘快满了', disk, threshold, null);
    } else if (low && disk.freeBytes > threshold + 10 * GIB) {
      low = false;
    }
    history = history.filter(sample => at - sample.at <= HOUR);
    history.push({ at, freeBytes: disk.freeBytes });
    const peak = Math.max(...history.map(sample => sample.freeBytes));
    if (peak - disk.freeBytes >= 20 * GIB && at - lastDrop >= HOUR) {
      lastDrop = at;
      send('磁盘一小时掉了很多', disk, threshold, peak);
    }
  }

  const timer = setTimer(check, 10 * 60 * 1000);
  timer.unref?.();
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimer(timer);
    manager.off('manager:destroy', stop);
  }
  manager.on('manager:destroy', stop);
  return { stop };
}

module.exports = createDiskLowAlert;
