'use strict';

const { createHomeFailureReporter } = require('./wash-failure');

const BRIDGE_WAIT_MS = 10 * 60 * 1000;
const BRIDGE_POLL_MS = 1000;

function safeName(value) {
  return String(value || 'unknown').replaceAll('@', '＠').replace(/[\r\n\t]/g, ' ');
}

function createBackendStuckReport({ manager, mainAgent, homeBridge = null, dispatcher = null,
  userReports = null, logbook = null, now = Date.now, setTimer = setTimeout }) {
  const received = new Set();
  const log = (agent, text) => logbook?.append({
    level: 'warn', agent, kind: 'backend-stuck', text,
  });
  const reportFailure = createHomeFailureReporter({
    manager, mainAgent, homeBridge, dispatcher, userReports,
    log: (agent, text) => log(agent, text),
  });
  const wait = (ms) => new Promise((resolve) => {
    const timer = setTimer(resolve, ms);
    timer?.unref?.();
  });

  function snapshot() {
    const statuses = manager.status();
    const local = manager.list().filter(cfg => cfg.transport === 'local');
    const locked = local.flatMap((cfg) => {
      const status = statuses[cfg.id];
      if (!status?.washLocked) return [];
      return [{
        id: cfg.id,
        name: safeName(cfg.displayName || cfg.id),
        stage: safeName(status.washFailure?.stage || '未知阶段'),
      }];
    });
    return { local, locked };
  }

  function messageFor(report, locked, senderName) {
    const lockText = locked.length
      ? locked.map(item => `${item.name}（${item.stage}）`).join('、')
      : '没有窗口锁着';
    const times = report.times || 1;
    const merged = times > 1
      ? `连着卡死 ${times} 次才报出去，最早一次在 ${new Date(report.firstKilledAt || report.killedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}；`
      : '';
    return `【壳子报的，不是 ${senderName} 自己说的】\n后台连着 ${report.stuckSeconds} 秒没有回健康检查，壳子已用 SIGKILL 强杀并把后台重起好；${merged}这是第 ${report.crashCount} 次崩溃，编号 ${report.id}。最后一次回话：${report.lastHealthyAt}；强杀：${report.killedAt}。现在锁着 ${locked.length} 个窗口：${lockText}。主 agent 请处理。`;
  }

  async function deliver(report, sender, locked) {
    const senderName = safeName(sender.displayName || sender.id);
    const message = messageFor(report, locked, senderName);
    if (!homeBridge && userReports) {
      await reportFailure(sender.id, message, {
        caller: 'backend-stuck', eventName: '后台卡死已重起',
        userWindowId: null, userWindowName: 'App 后台',
      });
      log(sender.id, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；已交给通用报告出口（${report.id}）`);
      return;
    }
    const main = mainAgent.resolve();
    if (main.window) {
      await reportFailure(sender.id, message, { caller: 'backend-stuck', eventName: '后台卡死已重起' });
      log(sender.id, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；已发起交给主 agent 窗口（${report.id}）`);
      return;
    }
    if (!homeBridge?.config?.mainAgentMention) {
      log(sender.id, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；未发：没有主 agent 配置（${report.id}）`);
      return;
    }
    if (!sender.workspaceIdentity?.id) {
      log(sender.id, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；未发：发送窗口没有家里身份（${report.id}）`);
      return;
    }
    log(sender.id, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；等待家桥连接（${report.id}）`);
    const deadline = now() + BRIDGE_WAIT_MS;
    while (!homeBridge.status().connected && now() < deadline) await wait(BRIDGE_POLL_MS);
    if (!homeBridge.status().connected) {
      log(sender.id, `后台卡死报告未发：家桥十分钟没有连上（${report.id}）`);
      return;
    }
    await reportFailure(sender.id, message, { caller: 'backend-stuck', eventName: '后台卡死已重起' });
    log(sender.id, `后台卡死报告已发起交给家桥（${report.id}）`);
  }

  function accept(report) {
    if (received.has(report.id)) return { accepted: true, duplicate: true };
    received.add(report.id);
    const { local, locked } = snapshot();
    const senderId = locked[0]?.id || local[0]?.id || null;
    const sender = senderId ? manager.get(senderId) : null;
    if (!sender) {
      log(null, `后台卡死 ${report.stuckSeconds} 秒，锁着 ${locked.length} 个窗口；未发：没有本机窗口（${report.id}）`);
      return { accepted: true, duplicate: false };
    }
    void deliver(report, sender, locked);
    return { accepted: true, duplicate: false };
  }

  return { accept };
}

module.exports = { createBackendStuckReport };
