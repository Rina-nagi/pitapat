'use strict';

const { createSideFailureRoute } = require('./side-failure-route');
const { createAppSideRoutes } = require('./app-side-routes');
const { selectionOf, isOrderAssignee } = require('./order-brain');
const { mentionedOrderSide } = require('./mentioned-order-side');
const { createOfflineRetention, isTemporaryFailure } = require('./side-offline-retention');

// Resolve a home message to its side window, including retry and final failure routing.
// Delivery bytes and durable queue state remain owned by HomeDelivery.
const ROUTE_TIMEOUT_MS = 40_000; // home polling is 15s; stay below three rounds
const RETRY_DELAYS_MS = Object.freeze([15_000, 45_000, 120_000]);
const RETRY_WINDOW_MS = 6 * 60_000;

function createSideDispatch({
  openings, rosterStore, homeBridge, threads, queue, say = () => {},
  reportGroup = async () => {}, reportMain = async () => {},
  timeoutMs = ROUTE_TIMEOUT_MS, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
  wait = (ms) => new Promise((resolve) => setTimer(resolve, ms)),
  timing = null,
}) {
  // Per-workspace chains preserve receive order while thread and branch reads
  // are asynchronous; otherwise a later message can overtake an earlier one.
  const chains = new Map();
  // 等家里连得上的那几条（record → 这一条的来路和目标线）。留着时排在待递行里
  // （diverting 挂着），不动盘上的顺序；连回家以后按收到的先后一条一条再试。
  // 留着等网的那几条归 side-offline-retention：一条待递行一行，按收下的先后排。
  const retention = createOfflineRetention({ now, say, lineOf });
  let entrySeq = 0;
  // 分窗失败以后那一段归 side-failure-route（话归谁、说给谁听、原话落到哪个窗口）。
  const { failMessage, reportFailure } = createSideFailureRoute({
    rosterStore, reportGroup, reportMain, say, frontMain,
  });

  function fallbackFor(cfg) {
    if (!cfg?.side) return cfg?.id || null;
    const fallback = frontMain(cfg.workspace)?.id || null;
    return fallback === cfg.id ? null : fallback;
  }

  async function routeTopic({ workspace, parentId, thread, project, brain, message, timedOut, progress }) {
    progress.step = 'open_side';
    progress.destination = thread;
    if (timedOut()) return { type: 'timeout', step: progress.step, destination: thread };
    const orderRefs = [message?.record?.message?.orderRef?.id].filter(Boolean);
    const result = await openings.open({
      workspaceId: workspace,
      parentId,
      topic: thread,
      project,
      brain,
      orderRefs,
      message,
      cancelled: timedOut,
      timing: message?.timing || null,
    });
    if (result?.queued) return { type: 'queued' };
    // 等了同工作区正在跑的那一趟、拿回来的又是它开出来的窗（这一趟自己没跑接回）：
    // 这就是「接上了别人正在跑的那一趟」，点里写明。
    if (result?.ok) {
      return { type: 'window', id: result.id, joined: result.waited === true && result.ranResume !== true,
        ...(result.opening ? { opening: result.opening } : {}) };
    }
    const error = new Error(result?.error || `open side failed ${result?.status}`);
    error.step = result?.code === 'thread_archived' ? 'main_thread' : 'open_side';
    error.code = result?.code || `http_${result?.status}`;
    error.destination = thread;
    throw error;
  }

  async function routeWorkspaceOrder(record, workspace, parentId, timedOut = () => false,
    message = null, progress = {}) {
    const orderId = record.message.orderRef.id;
    progress.step = 'order_lookup';
    const fail = (error) => { if (error && !error.step) error.step = progress.step; throw error; };
    const order = await threads.orderRow(orderId, message?.timing?.station('order_lookup') || null).catch(fail);
    const thread = typeof order.thread === 'string' && order.thread.trim() ? order.thread.trim() : null;
    const brain = isOrderAssignee(order, workspace, rosterStore) ? selectionOf(order).brain : null;
    if (!thread) {
      const main = frontMain(workspace)
        || rosterStore.roster.find(agent => agent.id === parentId
          && agent.workspace === workspace && !agent.side);
      if (main) return { type: 'window', id: main.id };
      const error = new Error('派给没有主窗的工作区时，单要挂一条线');
      error.step = 'order_lookup';
      error.code = 'order_thread_missing';
      throw error;
    }
    progress.step = 'main_thread';
    progress.destination = thread;
    const behind = message?.lineRead?.(thread, timedOut);
    if (behind) return behind;
    return routeTopic({ workspace, parentId, thread, project: '', brain, message, timedOut, progress });
  }

  // Resolve an order addressed to any window of the mouse through the shared opener.
  async function routeMain(record, parentId, timedOut = () => false, message = null, progress = {}) {
    const parent = rosterStore.roster.find((agent) => agent.id === parentId);
    if (!parent) throw new Error(`unknown window ${parentId}`);
    return routeWorkspaceOrder(record, parent.workspace, parent.side ? null : parent.id,
      timedOut, message, progress);
  }

  // A collected side also goes through the shared opener, so archived-main,
  // branch occupancy, capacity and queue rules are identical to order routing.
  async function routeToSide(side, timedOut = () => false, message = null, progress = {}) {
    progress.destination = side.side.branch || side.side.parentThread;
    const behind = message?.lineRead?.(side.side.parentThread, timedOut);
    if (behind) return behind;
    if (side.side.collected !== true) return { type: 'window', id: side.id };
    return routeTopic({
      workspace: side.workspace,
      parentId: side.side.parent || null,
      thread: side.side.parentThread,
      project: '',
      message,
      timedOut,
      progress,
    });
  }

  function step(record, windowId, deadline, message, routeOrders, mentionedOrderId) {
    const cfg = rosterStore.roster.find((agent) => agent.id === windowId);
    const progress = { step: 'start', destination: null };
    const attempt = message?.timing || null;
    let expired = false;
    const timedOut = () => expired || now() >= deadline;
    const work = (async () => {
      if (!cfg) throw new Error(`unknown window ${windowId}`);
      const orderRef = record.message?.orderRef;
      if (routeOrders && record.kind === 'group' && orderRef?.id && homeBridge) {
        return routeMain(record, cfg.id, timedOut, message, progress);
      }
      if (mentionedOrderId) {
        const side = await mentionedOrderSide({ orderId: mentionedOrderId, workspace: cfg.workspace,
          sender: record.message?.sender, threads, getWindows: () => rosterStore.roster, say, setTimer, clearTimer });
        if (side) return routeToSide(side, timedOut, message, progress);
      }
      if (cfg.side) return routeToSide(cfg, timedOut, message, progress);
      return { type: 'window', id: cfg.id };
    })();
    let handle;
    // 这一趟分窗自己落定的时候，这一趟的点也就落了：开出来了 / 排队了 / 失败了。
    // 抛出来的也算落定（超时以后被取消那一趟就走到这儿）——不落就成了没头没尾的一段。
    void work.then((out) => attempt?.settle(out),
      (error) => attempt?.settle({ type: 'fail', error }));
    const timer = new Promise((resolve) => {
      // The raced timer is authoritative. Timer-wheel rounding can fire just
      // before now() reaches the numeric deadline; the explicit flag prevents
      // the still-running route from opening or resuming after timeout.
      handle = setTimer(() => {
        expired = true;
        attempt?.timeout();
        resolve({ type: 'timeout', step: progress.step, destination: progress.destination });
      }, timeoutMs);
    });
    return Promise.race([
      work.catch((error) => ({ type: 'fail', error,
        step: error?.step || progress.step, destination: error?.destination || progress.destination })),
      timer,
    ]).finally(() => clearTimer(handle));
  }

  function frontMain(workspaceId) {
    const candidateId = openings.fallbackWindow?.(workspaceId) || null;
    const candidate = rosterStore.roster.find((agent) => agent.id === candidateId) || null;
    return candidate?.side || (candidate?.transport || 'local') !== 'local' ? null : candidate;
  }

  function retryDelay(attempts) {
    return RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
  }

  async function routeWithRetry(record, windowId, message, routeOrders, startedAt, mentionedOrderId) {
    const deadline = startedAt + RETRY_WINDOW_MS;
    let attempts = 0;
    while (true) {
      attempts += 1;
      // 重试的每一趟自己一串点；接上正在跑的那一趟的时候，上面会把 joined 写在同一个 attempt 上。
      if (message?.run) message.timing = message.run.at(attempts);
      let out;
      try {
        out = await step(record, windowId, now() + timeoutMs, message, routeOrders, mentionedOrderId);
      } catch (error) {
        out = { type: 'fail', error, step: error?.step };
      }
      if (out.type === 'window' || out.type === 'queued' || out.type === 'behind') return { out, attempts };
      if (!isTemporaryFailure(out) || now() >= deadline) return { out, attempts };
      const delay = Math.min(retryDelay(attempts), Math.max(0, deadline - now()));
      const code = out.type === 'timeout' ? 'timeout' : out.error?.code;
      say(`分窗重试（第 ${attempts} 次失败，在 ${out.step || out.error?.step || '分窗'}：${code || out.error?.name || 'Error'}；${Math.round(delay / 1000)} 秒后再试）`);
      await wait(delay);
    }
  }

  // 一条分窗的落定：开出来了 / 排队了 / 该留着等 / 该走失败退路。
  // 前面两种和补送成功都写进待递；网络类失败过了重试期限的留着，等连回家；
  // 别的失败（线归档、名册里没有、改投不收）照旧的退路走。
  function lineOf(entry) {
    if (entry.line) return `线「${entry.line}」`;
    const orderId = entry.record?.message?.orderRef?.id;
    return orderId ? `工单 ${orderId} 那条线` : '目标副窗';
  }

  function minutesOf(entry) {
    return Math.max(1, Math.round((now() - entry.since) / 60_000));
  }

  // 路由读出这条话自己的目标线、开窗之前问一句：前面留着的要它先排着，就回 behind。
  function lineReadFor(entry) {
    return (line, timedOut) => {
      if (!line || timedOut()) return null;
      entry.line = line;
      return retention.holdIfBehind(entry) ? { type: 'behind' } : null;
    };
  }

  async function settle(entry, out, attempts) {
    if (out.type === 'behind') {
      // 读出线以后排到了前面留着的那条后面：到点的那几条（含被叫去再试一趟的）接着送。
      retryDeferred();
      return;
    }
    const destination = out.destination || out.error?.destination;
    if (destination) entry.line = destination;
    entry.attempts = Math.max(entry.attempts, attempts);
    const delivered = (out.type === 'window' && entry.enqueue(out.id, null, out.opening) !== false)
      || out.type === 'queued';
    if (delivered) {
      // 送进去了：副窗自己那条线的名字就是这一行要写的目标线。
      const target = rosterStore.roster.find((agent) => agent.id === out.id);
      entry.line = entry.line || target?.side?.parentThread || target?.side?.branch || null;
      if (retention.remove(entry) || entry.recovered) {
        say(`分窗补送（${lineOf(entry)}，留了 ${minutesOf(entry)} 分钟）`);
      }
      return;
    }
    if (isTemporaryFailure(out)) {
      retention.add(entry);
      return;
    }
    retention.remove(entry);
    await failMessage(entry.message, {
      ...out,
      ...(out.type === 'window' ? { type: 'fail', step: '改投', code: 'enqueue_rejected' } : {
        code: out.type === 'timeout' ? 'timeout' : out.error?.code,
      }),
      attempts: entry.attempts,
      workspace: entry.workspace,
      sourceId: entry.windowId,
    });
  }

  // 留着的那一条再试一趟：就一趟，不重新开六分钟的窗；还连不上就再等一分钟。
  function probe(entry) {
    const prev = chains.get(entry.workspace) || Promise.resolve();
    const next = prev.then(async () => {
      entry.probePending = false;
      if (!retention.has(entry) || entry.nextAt > now()) return;
      const out = await step(entry.record, entry.windowId, now() + timeoutMs,
        { record: entry.record, enqueue: entry.enqueue, homeDelivery: true, lineRead: lineReadFor(entry) },
        entry.routeOrders, entry.mentionedOrderId)
        .catch((error) => ({ type: 'fail', error, step: error?.step, destination: error?.destination }));
      await settle(entry, out, entry.attempts + 1);
    });
    const settled = next.catch((error) => say(`分窗补送异常（${error?.name || 'Error'}）`));
    chains.set(entry.workspace, settled);
    void settled.finally(() => {
      if (chains.get(entry.workspace) === settled) chains.delete(entry.workspace);
      // 这一条落定了，同一条线后面还留着的立刻接上，不白等一拍。
      if (retention.size()) retryDeferred();
    });
  }

  // 家桥那边连上了就调一下：到点的排进同一条链，按收到的先后送。
  // 一条线同时只送一趟——前一条还没落定（或还在等网），同线后面那条不动，
  // 免得前一条补送又撞上网络错时，后面那条先跑进去把先后弄反；别的线照常送。
  function retryDeferred() {
    for (const entry of retention.due()) {
      retention.markAttempt(entry);
      probe(entry);
    }
  }

  function divert(record, windowId, prepare, routeOrders) {
    const cfg = rosterStore.roster.find((agent) => agent.id === windowId);
    if (!cfg) return false;
    const workspace = rosterStore.workspaces.find((item) => item.id === cfg.workspace);
    const mentionedOrderId = routeOrders && record.kind === 'group' && !record.message?.orderRef?.id
      && record.message?.orderRef?.mentions?.length === 1 && workspace?.homeIdentity
      ? record.message.orderRef.mentions[0] : null;
    const divertable = cfg.side?.collected === true || !!mentionedOrderId
      || (routeOrders && record.kind === 'group' && !!record.message?.orderRef?.id && !!workspace?.homeIdentity);
    if (!divertable) return false;
    const startedAt = now();
    // 这一趟叫回从这里开始算（家桥收下那一刻在 record.receivedAt）；写待递和递话
    // 那两头都拿着这一趟的点，好把两头的时间接起来。
    const run = timing?.run({ target: windowId, fingerprint: record.fingerprint || null,
      receivedAt: record.receivedAt || null }) || null;
    const enqueue = prepare(run);
    const waitStep = run?.station('divert_wait');
    const message = { record, enqueue, homeDelivery: true, run };
    // 重起后从盘上捡回来的那一趟：留着的起点是它当初排进待递的时刻。
    const recoveredAt = record.recovered ? Date.parse(record.recoveredAt) : NaN;
    const entry = { record, windowId, workspace: cfg.workspace, enqueue, routeOrders,
      mentionedOrderId, message, line: null, since: Number.isFinite(recoveredAt) ? recoveredAt : startedAt,
      recovered: record.recovered === true, attempts: 0, nextAt: 0, seq: ++entrySeq };
    message.lineRead = lineReadFor(entry);
    const chainKey = cfg.workspace;
    const prev = chains.get(chainKey) || Promise.resolve();
    const next = prev.then(async () => {
      waitStep?.({});
      const { out, attempts } = await routeWithRetry(record, windowId,
        message, routeOrders, startedAt, mentionedOrderId);
      await settle(entry, out, attempts);
    });
    const settled = next.catch((error) => say(`分窗失败处理异常（${error?.name || 'Error'}）`));
    chains.set(chainKey, settled);
    void settled.finally(() => { if (chains.get(chainKey) === settled) chains.delete(chainKey); });
    return true;
  }

  const appRoutes = createAppSideRoutes({ chains, rosterStore, threads, timing, routeToSide,
    routeMain, routeWorkspaceOrder, failMessage, say, setTimer, clearTimer });

  return {
    divertMouse: (record, windowId, prepare) => divert(record, windowId, prepare, true),
    divertWindow: (record, windowId, prepare) => divert(record, windowId, prepare, false),
    ...appRoutes, failMessage, reportFailure, retryDeferred,
    fallbackForSide(sideId) {
      return fallbackFor(rosterStore.roster.find((agent) => agent.id === sideId));
    },
    onCollected: queue.onCollected,
    queued: queue.queued,
  };
}

module.exports = { createSideDispatch };
