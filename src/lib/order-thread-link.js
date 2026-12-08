const { ensure } = require('./schema-metadata');
const { hasActiveOrder } = require('./thread-metadata');
function createOrderThreadLink(store, isCancelClose) {
  ensure(store.db);
  const setThread = store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?');
  const getPlan = store.db.prepare('SELECT * FROM thread_plan WHERE thread_name=? AND idx=?');
  const setOrder = store.db.prepare('UPDATE thread_plan SET order_id=? WHERE thread_name=? AND idx=?');
  function activeAt(thread, step) {
    const attached = getPlan.get(thread, Number(step));
    if (!attached?.order_id) return null;
    if (!hasActiveOrder(store, attached.order_id, isCancelClose)) return null;
    return store.order.getById.get(attached.order_id);
  }
  /**
   * resolve({thread, step, project}) →
   *   { thread: <work_orders.thread 要写的名字>, stepThread: <计划项所在的线>, error }
   * work_orders.thread 记的是「哪条主线」——挂分支时写主线名，单号落在分支那一项上。
   */
  function validate({ thread, step, project }) {
    const name = thread == null ? '' : String(thread).trim();
    if (!name) {
      return step === undefined
        ? { thread: null }
        : { error: 'thread required when step is provided' };
    }
    const row = store.thread.get.get(name);
    if (!row || row.archived_at || (row.space || 'public') === 'private') {
      return { error: 'thread must be an existing non-archived public thread' };
    }
    const isBranch = row.kind === 'branch';
    const mainName = isBranch ? row.parent : name;
    // The status door is judged on the MAIN — a branch is born building, but
    // its main may still be discussing, and orders attach to mains.
    const main = isBranch ? store.thread.get.get(row.parent) : row;
    if (!main || main.archived_at) return { error: 'branch main thread is gone or archived' };
    if (main.status === 'discussing') {
      return { error: `线「${main.name}」还在讨论中，先升格（promote）再挂单` };
    }
    // Without --step the order belongs to the main: a branch name with no step
    // means the main itself, matching the server.
    const stepThread = step === undefined ? mainName : name;
    if (row.project && project && row.project !== project) {
      return { error: 'thread must be in the same project' };
    }
    if (step !== undefined) {
      const index = Number(step);
      if (!Number.isInteger(index) || index < 1 || !getPlan.get(stepThread, index)) {
        return { error: 'step must reference an existing plan item' };
      }
      const prior = activeAt(stepThread, index);
      if (prior) return { error: `step already has active order ${prior.id}` };
    }
    return { thread: mainName, stepThread };
  }
  return { activeAt, setOrder, setThread, validate };
}
module.exports = { createOrderThreadLink };
