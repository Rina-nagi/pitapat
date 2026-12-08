const fs = require('node:fs');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;
const UNASSIGNED_IDLE = 3 * DAY;

// 单号的规范写法就是建单时的三位补零：APP-0012 和 APP-12 是一棵树的同一个单。
function normalizeOrderId(prefix, digits) {
  return `${String(prefix).toUpperCase()}-${String(parseInt(digits, 10)).padStart(3, '0')}`;
}

function orderIdOfText(id) {
  const match = /^([A-Za-z]+)-(\d+)$/.exec(id);
  return match ? normalizeOrderId(match[1], match[2]) : null;
}

async function unassignedAge(sweep, tree) {
  const headPath = (await sweep.git(tree.path, 'rev-parse', '--git-path', 'HEAD')).trim();
  if (!headPath) throw new Error('读不到工作树 HEAD 文件位置');
  const switchedAt = fs.statSync(path.resolve(tree.path, headPath)).mtimeMs;
  const stamp = (await sweep.git(tree.path, 'show', '-s', '--format=%ct', 'HEAD')).trim();
  const committedAt = Number(stamp) * 1000;
  if (!stamp || !Number.isFinite(switchedAt) || !Number.isFinite(committedAt)) {
    throw new Error('读不懂工作树最后活动时刻');
  }
  return sweep.now() - Math.max(switchedAt, committedAt) < UNASSIGNED_IDLE ? 'recent_activity' : null;
}

async function judgeOrders(sweep, tree, row, context, { source, orderIds }, missing) {
  if (await sweep.movedOrders?.(row.orders)) return 'moved_order';
  const orders = row.orders.map(id => context.ordersById.get(id));
  if (!orders.length || orders.some(order => !order)) {
    row.orders = [];
    if (orderIds || missing) return 'no_order';
    return unassignedAge(sweep, tree);
  }
  const scope = orderIds?.map(id => orderIdOfText(id)).filter(Boolean);
  if (scope && !row.orders.some(id => scope.includes(id))) return 'out_of_scope';
  if (orders.some(order => !['closed', 'pending_restart'].includes(order.status))) return 'not_landed';
  row.landedAt = Math.max(...orders.map(order => {
    const value = order.completed_at || order.updated_at || '';
    return Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  }));
  if (source === 'daily' && (!Number.isFinite(row.landedAt) || sweep.now() - row.landedAt < DAY)) return 'too_recent';
  return null;
}

module.exports = { judgeOrders, normalizeOrderId, orderIdOfText };
