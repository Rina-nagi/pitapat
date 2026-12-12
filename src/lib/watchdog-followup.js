'use strict';

const { createSay } = require('./logbook');
const { capabilitiesFor } = require('./runner-capabilities');

const CALLER = 'watchdog-followup';

// 打断那条路：pi 和这个窗口的后台任务都还在，但前台那条命令已经停掉了（照实说）。
// 整窗杀那条路：清掉了几个后台任务也要说清（0 个不提）。
function followupMessage(event, runner) {
  const tool = capabilitiesFor(runner).backgroundRunTool;
  const long = tool ? `要长等的命令放 ${tool}` : '';
  if (event.interrupted) {
    return `上一轮被打断了：最后那条命令 ${event.minutes} 分钟没输出、已经停掉；后台任务都还在。${long}`;
  }
  const cleaned = Number(event.backgroundTasks) > 0 ? `；清掉了 ${event.backgroundTasks} 个后台任务` : '';
  return event.tool
    ? `上一轮被掐断了，最后那条命令 ${event.minutes} 分钟没输出${cleaned}；手上的事接着做，那条命令别原样再跑。${long}`
    : `上一轮被掐断了，${event.minutes} 分钟没等到模型回话${cleaned}；手上的事接着做。${long}`;
}

function createWatchdogFollowup({ manager, logger = null, logbook = null }) {
  const say = logger && typeof logger.warn === 'function'
    ? (level, text, { agent } = {}) => logger[level]?.(agent ? `${agent}: ${text}` : text)
    : createSay({ logbook, kind: CALLER });
  const windows = new Map();
  // 「这次事故补过话了」只管这一次：记号跟着这次事故那条提示走，那条提示一作废
  //（失败、取消、停、换会话），记号跟着清，不挡下一场事故的晚到整窗杀。
  const episodes = new Map();
  let stopped = false;

  function cancel(agent) {
    const entry = windows.get(agent);
    if (entry?.pending) entry.cancelled = true;
    windows.delete(agent);
    episodes.delete(agent);
  }

  function forget(agent) {
    episodes.delete(agent);
  }

  function onWatchdog(event) {
    if (stopped || !event?.agent) return;
    const { agent } = event;
    const current = windows.get(agent);
    if (event.caller === CALLER) {
      if (current?.blocked) return;
      windows.set(agent, { blocked: true });
      say('warn', '续做提示轮再次被看门狗掐断，不再补发', { agent });
      manager.emit('gave-up', { agent, kind: 'watchdog', minutes: event.minutes, tool: !!event.tool });
      return;
    }
    // 顺着来的整窗杀：这次事故那条提示已经真的开始跑了（说过话了），不再补第二句
    if (event.late && episodes.get(agent)?.started) return;
    if (current?.pending) {
      // 还没发出去的那句「后台任务都还在」已经不对了（打断以后还是被整窗杀了）：
      // 让它作废，按后到的这条改说真话，仍然只补这一次
      if (!current.interrupted || event.interrupted) return;
      cancel(agent);
    } else if (current?.blocked) return;

    const entry = { pending: true, cancelled: false, interrupted: !!event.interrupted, started: false };
    windows.set(agent, entry);
    episodes.set(agent, entry);
    const message = followupMessage(event, manager.get(agent).runner);
    const options = {
      showReply: true,
      caller: CALLER,
      prepend: true,
      freshness: () => (entry.cancelled || windows.get(agent) !== entry
        ? { skip: true, reason: 'watchdog follow-up cancelled' } : null),
      onStart: () => {
        if (windows.get(agent) !== entry) return;
        windows.delete(agent);
        entry.started = true;
      },
    };
    try {
      Promise.resolve(manager.sendBackgroundMessage(agent, message, options)).catch((error) => {
        if (windows.get(agent) !== entry) return;
        windows.delete(agent);
        say('warn', `续做提示入队失败：${error.message}`, { agent });
      });
    } catch (error) {
      if (windows.get(agent) === entry) windows.delete(agent);
      say('warn', `续做提示入队失败：${error.message}`, { agent });
    }
  }

  function onDone(event) {
    if (!event?.agent || event.partial === true) return;
    forget(event.agent);
    if (windows.get(event.agent)?.blocked) windows.delete(event.agent);
  }

  function onCancel(event) {
    if (!event?.agent) return;
    if (event.pendingOnly && !windows.get(event.agent)?.pending) return;
    cancel(event.agent);
  }

  function onState(event) {
    if (event?.state === 'stopped') { cancel(event.agent); forget(event.agent); }
  }

  manager.on('watchdog', onWatchdog);
  manager.on('done', onDone);
  manager.on('abort', onCancel);
  manager.on('session:change', onCancel);
  manager.on('state', onState);

  function stop() {
    stopped = true;
    manager.off('watchdog', onWatchdog);
    manager.off('done', onDone);
    manager.off('abort', onCancel);
    manager.off('session:change', onCancel);
    manager.off('state', onState);
    for (const agent of windows.keys()) cancel(agent);
  }

  return { stop };
}

module.exports = createWatchdogFollowup;
