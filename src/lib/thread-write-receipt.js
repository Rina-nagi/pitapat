const WRITE_TOOLS = new Set([
  'thread_new', 'thread_set', 'thread_plan', 'thread_uncheck', 'thread_log', 'thread_promote',
  'thread_demote', 'thread_start', 'thread_tick', 'thread_done', 'thread_finish', 'thread_archive',
]);
const REPLACES_PLAN = {
  thread_plan: () => true,
  thread_log: (args) => args.plan !== undefined,
  thread_promote: (args) => args.plan_items !== undefined,
};
const TOUCHED_ITEM = {
  thread_log: (args, body) => (args.check === undefined ? undefined : body.plan_idx ?? args.check),
  thread_uncheck: (args) => args.n,
};

function isThread(data) {
  return Boolean(data) && typeof data.name === 'string' && Array.isArray(data.plan) && Array.isArray(data.log);
}

function planItem(item) {
  return { n: item.idx, done: item.done, text: item.text, ...(item.order ? { order: item.order } : {}) };
}

// 服务器那个家：日志行没有 id、时刻叫 date，整条不分页、不带 log_count；勾到哪项回在外层 plan_idx。
function receipt(name, args, body) {
  const thread = body.data;
  const last = thread.log.at(-1);
  const out = {
    name: thread.name,
    status: thread.status,
    owner: thread.owner,
    next: thread.next,
    progress: thread.progress,
    log_count: thread.log_count ?? thread.log.length,
    last_log: last ? { id: last.id ?? null, at: last.at ?? last.date, who: last.who, what: last.what } : null,
  };
  if (thread.blocked_by) out.blocked_by = thread.blocked_by;
  if (thread.archived) out.archived = true;
  if (name === 'thread_set') out[args.field] = thread[args.field];
  if (REPLACES_PLAN[name]?.(args)) out.plan = thread.plan.map(planItem);
  const touched = TOUCHED_ITEM[name]?.(args, body);
  const item = touched === undefined ? null : thread.plan.find((entry) => entry.idx === touched);
  if (item) out.plan_item = planItem(item);
  out.more = '全文用 thread_show';
  return out;
}

function threadWriteReceipt(name, args, result) {
  const body = result.data;
  if (!WRITE_TOOLS.has(name) || !result.ok || body?.ok !== true || !isThread(body.data)) return result;
  return { ...result, data: { ...body, data: receipt(name, args, body) } };
}

module.exports = { threadWriteReceipt };
