'use strict';

const { threadSideWindow } = require('./thread-side-window');

const LANDED = new Set(['pending_restart', 'closed']);

function isSender(window, sender) {
  return window.id === sender || (!!window.homeIdentity
    && [window.homeIdentity.id, ...(window.homeIdentity.aliases || [])].includes(sender));
}

async function mentionedOrderSide({ orderId, workspace, sender, threads, getWindows, say, setTimer, clearTimer }) {
  let timer;
  try {
    const order = await Promise.race([
      threads.orderRow(orderId),
      new Promise((_, reject) => {
        timer = setTimer(() => reject(new Error('order_lookup_timeout')), 5000);
      }),
    ]);
    const thread = typeof order.thread === 'string' ? order.thread.trim() : '';
    if (!thread || LANDED.has(order.status) || (threads.homeBridge && order.status === 'accepted')) return null;
    const side = threadSideWindow(getWindows().filter(window => window.workspace === workspace), thread);
    return side && !isSender(side, sender) ? side : null;
  } catch {
    say('正文单号查线失败，照旧送当前窗口');
    return null;
  } finally {
    clearTimer(timer);
  }
}

module.exports = { mentionedOrderSide };
