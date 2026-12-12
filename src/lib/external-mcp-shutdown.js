'use strict';

function waitForExternalMcpShutdown(manager, say, stopWindows) {
  const pending = new Map();
  manager.emit('manager:destroy', { waitFor: (name, promise) => pending.set(name,
    Promise.resolve(promise).catch(() => say('warn', `关停收尾失败：${name}`))
      .finally(() => pending.delete(name))) });
  return stopWindows(() => {
    let timer;
    return Promise.race([
      Promise.all(pending.values()),
      new Promise(resolve => (timer = setTimeout(resolve, 6000))),
    ]).then(() => pending.size && say('warn', `关停 6 秒仍未收完：${[...pending.keys()].join('、')}`))
      .finally(() => clearTimeout(timer));
  });
}

module.exports = waitForExternalMcpShutdown;
