'use strict';

// 看门狗到点（这一轮 X 分钟没输出）分两种走法：
//   这一轮正跑着一条前台命令（这一轮有工具在跑）⇒ 先像她按「停」那样打断这一轮（runner.abort），
//     pi 进程、会话、这个窗口的后台任务都留着；限时里 pi 没把这一轮收住，再走老路整窗杀重起。
//   没有工具在跑（模型不回话）⇒ 直接走老路整窗杀。
// 打断那条路要如实说「那条命令已经停掉」，整窗杀那条路要说清掉几个后台任务，说话在 watchdog-followup.js。

// 打断以后等 pi 收住这一轮的上限。取 30 秒：pi 取消一条命令到回「Command aborted」实测 0.6 秒，
// 三十秒是五十倍余量，还比看门狗自己的 10 分钟低一个量级；到点还没收住说明 pi 卡死了，再等只是空转。
const SETTLE_MS = 30_000;

// runtime 要的东西：name、cfg、state、proc、_destroyed、_activeTurn()、_activeTools、
// abortForWatchdog()、_emitFlow()、_killAndRestart(reason, { watchdog, said })、backgroundTaskCount()、emit / on / off。
function createWatchdogInterrupt(runtime, { settleMs = SETTLE_MS } = {}) {
  let armed = null;

  function disarm() {
    if (!armed) return;
    const entry = armed;
    armed = null;
    clearTimeout(entry.timer);
    entry.detach();
  }

  function minutes() { return Math.round(runtime.cfg.turnIdleMs / 60000); }

  // 老路：整窗杀重起。清后台任务、重起、补话（带清掉几个）都走这一条。
  function terminate(tool, caller, extra = {}) {
    runtime._killAndRestart(`no output for ${minutes()}min`, {
      watchdog: { minutes: minutes(), tool, caller, backgroundTasks: runtime.backgroundTaskCount(), ...extra },
      said: tool ? `最后那条命令 ${minutes()} 分钟没输出` : `${minutes()} 分钟没等到模型回话`,
    });
  }

  function arm(turn, caller) {
    const entry = { timer: null, detach: () => {} };
    armed = entry;
    // 她按了停、换了会话、窗口被停或后台在退：看门狗这边的后手作废，不再补杀。
    const cancel = () => { if (armed === entry) disarm(); };
    const listeners = {
      abort: cancel,
      'session:change': cancel,
      state: value => { if (!['busy', 'waiting_approval'].includes(value?.state)) cancel(); },
    };
    for (const [event, handler] of Object.entries(listeners)) runtime.on(event, handler);
    entry.detach = () => {
      for (const [event, handler] of Object.entries(listeners)) runtime.off(event, handler);
    };
    entry.timer = setTimeout(() => {
      if (armed !== entry) return;
      disarm();
      if (runtime._destroyed || !runtime.proc) return;
      if (runtime._activeTurn() !== turn) return;
      if (!['busy', 'waiting_approval'].includes(runtime.state)) return;
      terminate(true, caller, { late: true });
    }, settleMs);
    if (entry.timer.unref) entry.timer.unref();
  }

  // 看门狗到点。打断那条路的 watchdog 事件在这里发（要在 abort 事件之后发，
  // 否则 watchdog-followup 会当成「她按了停」，把刚排上的补话取消掉）。
  function fire(turn) {
    if (runtime._activeTurn() !== turn) return;   // 到点时这一轮已经换了，不动
    const tool = runtime._activeTools.size > 0;
    const caller = turn?.opts?.caller || null;
    disarm();
    if (!tool) {
      terminate(false, caller);
      return;
    }
    const result = runtime.abortForWatchdog();
    if (!result?.ok) {
      terminate(true, caller);
      return;
    }
    runtime._emitFlow({ kind: 'process-error', level: 'error',
      text: `这一轮被打断：最后那条命令 ${minutes()} 分钟没输出，已停掉` });
    runtime.emit('watchdog', {
      agent: runtime.name, minutes: minutes(), tool: true, caller, interrupted: true,
      backgroundTasks: runtime.backgroundTaskCount(),
    });
    arm(turn, caller);
  }

  fire.disarm = disarm;
  return fire;
}

module.exports = createWatchdogInterrupt;
module.exports.SETTLE_MS = SETTLE_MS;