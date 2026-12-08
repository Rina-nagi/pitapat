'use strict';

// side-collect-report.js — when the main agent's own side window is collected,
// the App tells its main window what that whole thread landed: every order on
// the main thread that merged (pending_restart called out), every tagged log
// line written on the main thread or any of its unarchived branches (labelled
// with its source), the own branch's next step, and still-unclosed asks. It listens
// on side:collect 'end' — the collect path in side-window.js is unchanged,
// and a failure here only lands one logbook line, never blocks.
// Wired from side-collect-on-merge.js.

const crypto = require('node:crypto');
const { closeKind, related } = require('./thread-metadata');
const { isCancelClose } = require('./order-state-machine');
const { LOG_TAGS } = require('./side-briefing');
const { threadArchived } = require('./side-threads');
const { unclosedAsksOf } = require('./thread-asks');
const { oneLine } = require('./ask-dm');

// "Already reported" is remembered on the roster row as a short fingerprint
// (date + text hashed), never the line itself — agents.json is her roster
// file, read by every window; raw lines would only keep growing in it.
function logKey(entry) {
  const text = `${entry?.date || entry?.at || ''} ${entry?.what || ''}`;
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// closeKind parses order.timeline; the home server already answers with an
// array — normalize once instead of teaching it a second shape.
function withTimelineString(order) {
  if (order && Array.isArray(order.timeline)) return { ...order, timeline: JSON.stringify(order.timeline) };
  return order;
}

function merged(order) {
  if (!order) return false;
  if (order.status === 'pending_restart') return true;
  return order.status === 'closed' && closeKind(withTimelineString(order), isCancelClose) === 'closed_done';
}

// An order in a terminal state is worth remembering as "read once": closed is
// final, merged stays merged. Anything still in flight gets another read next
// collect so a later merge is never missed.
function terminal(order) {
  return order?.status === 'closed' || merged(order);
}

// Once a thread promotes, its discussion-period lines fold out of `log` into
// `discussion_log` (home build) — they still belong to this side's batch.
// The local store keeps them inside `log`, so the union covers both shapes.
function logEntries(thread) {
  return [...(thread?.discussion_log || []), ...(thread?.log || [])];
}

function tagLines(thread) {
  const byTag = new Map(LOG_TAGS.map((tag) => [tag, []]));
  for (const entry of logEntries(thread)) {
    const what = entry?.what;
    if (typeof what !== 'string') continue;
    for (const tag of LOG_TAGS) {
      if (what.startsWith(tag)) { byTag.get(tag).push(entry); break; }
    }
  }
  return byTag;
}

// The same tagged lines, but across the whole line (main + branches) and
// filtered against this side's reported marks. A line identical on two
// threads reports under the first thread read — the fingerprint keys on
// date+text, so within one batch each physical line lands once.
function collectTags(rows, seenLogs) {
  const claimed = new Set(seenLogs);
  const byTag = new Map(LOG_TAGS.map((tag) => [tag, []]));
  for (const row of rows) {
    for (const [tag, entries] of tagLines(row)) {
      for (const entry of entries) {
        const key = logKey(entry);
        if (claimed.has(key)) continue;
        claimed.add(key);
        byTag.get(tag).push({ thread: row.name, what: entry.what });
      }
    }
  }
  return byTag;
}

function reportText({ sideName, branch, parentThread, orders, newTags, next, asks = [] }) {
  const rows = [
    `【壳子报的，不是 ${sideName} 自己说的】副窗收起来了：`,
    `- 线：分支「${branch}」，主线「${parentThread}」`,
    '- 这一批合了的单：',
    ...(orders.length
      ? orders.map((order) => `  · ${order.id}｜${order.title || ''}`)
      : ['  ·（没有）']),
    '- 其中要她重开 App 才生效的：',
  ];
  const restarting = orders.filter((order) => order.status === 'pending_restart');
  if (restarting.length) {
    for (const order of restarting) rows.push(`  · ${order.id}｜${order.title || ''}`);
  } else {
    rows.push('  ·（没有）');
  }
  rows.push('- 分支线的「下一步」（原文）：', next);
  rows.push('- 这条线还挂着的待拍板：');
  if (asks.length) {
    for (const ask of asks) rows.push(`  · #${ask.id}｜「${ask.thread}」${oneLine(ask.text)}`);
  } else {
    rows.push('  ·（没有）');
  }
  rows.push('- 这一批线上新写的标注：');
  for (const tag of LOG_TAGS) {
    const lines = newTags.get(tag) || [];
    rows.push(`  ${tag}`);
    if (lines.length) for (const line of lines) rows.push(`    ·（${line.thread}）${line.what}`);
    else rows.push('    （没有）');
  }
  return rows.join('\n');
}

function createSideCollectReport({ manager, threads, mainAgent, rosterStore, identity,
  say = () => {} }) {
  // Same write shape as side-window.js commitSide: mutate the roster's
  // current row at write time — never the row this collect started from,
  // because a resume may already have flipped collected/branch back.
  // Union the batch into whatever the roster row already remembers at write
  // time — never replace it wholesale: a serialized earlier run may land its
  // mark after this one read its snapshot, and replacing would roll back ids
  // the other report already counted.
  function markReported(sideId, batch) {
    const roster = rosterStore.roster.map((agent) => {
      if (agent.id !== sideId) return agent;
      const prior = agent.side?.reported && typeof agent.side.reported === 'object' ? agent.side.reported : {};
      const orders = [...(Array.isArray(prior.orders) ? prior.orders : [])];
      for (const id of batch.orders) if (!orders.includes(id)) orders.push(id);
      const logs = [...(Array.isArray(prior.logs) ? prior.logs : [])];
      for (const key of batch.logs) if (!logs.includes(key)) logs.push(key);
      return { ...agent, side: { ...agent.side, reported: { orders, logs } } };
    });
    rosterStore.commitRoster(roster, rosterStore.workspaces, (agents) => {
      const cfg = agents.find((agent) => agent.id === sideId);
      if (!manager.rename(sideId, cfg)) throw new Error('side window became removable during update');
    });
  }

  async function report(sideId) {
    const cfg = manager.get(sideId);
    if (!cfg?.side || cfg.side.collected !== true) return;
    const main = mainAgent.resolve();
    if (!main.window) {
      say(`收窗报主窗：${cfg.displayName || sideId} 跳过（主 agent：${main.problem || '没设'}）`);
      return;
    }
    if (cfg.workspace !== main.workspace) return;
    const mainCfg = manager.get(main.window);
    // A resolver fallback may pick a side window (possibly the one just
    // collected). Delivering there wakes it — treat that as "no main window".
    if (mainCfg?.side) {
      say(`收窗报主窗：${cfg.displayName || sideId} 跳过（主窗不在：挑出来的是副窗）`);
      return;
    }
    if (!mainCfg || (mainCfg.transport || 'local') !== 'local') {
      say(`收窗报主窗：${cfg.displayName || sideId} 跳过（主窗不在本机）`);
      return;
    }

    const reported = cfg.side.reported && typeof cfg.side.reported === 'object' ? cfg.side.reported : {};
    const seenOrders = new Set(Array.isArray(reported.orders) ? reported.orders : []);
    const seenLogs = new Set(Array.isArray(reported.logs) ? reported.logs : []);

    const [orders, parentRow] = await Promise.all([
      threads.threadOrders(cfg.side.parentThread),
      threads.getThreadWithDiscussion(cfg.side.parentThread),
    ]);
    // The whole thread's batch: every order on the main thread, whoever it
    // was assigned to. The collecting side reports the line's batch, not
    // just the orders dispatched to its own mouse.
    const candidates = orders.filter((order) => !seenOrders.has(order.id));
    const mergedOrders = [];
    const terminalIds = [];
    for (const order of candidates) {
      const row = await threads.orderRow(order.id);
      if (merged(row)) mergedOrders.push({ id: row.id, title: row.title, status: row.status });
      if (terminal(row)) terminalIds.push(row.id);
    }

    // Tags come from the main thread and every unarchived branch on it — the
    // batch belongs to the line, not to this side's own branch. The home
    // server lists branches on the main thread's reply (name under `thread`,
    // or `name` on older shapes); the local store has no `branches` on the
    // row, so the same read the thread route uses (thread-metadata.related)
    // supplies them. A still-discussing main thread has no branches and
    // reads once. This side's own branch is kept as a fallback: it is this
    // thread's branch even if the listing missed it.
    const names = [cfg.side.parentThread];
    let branchItems = parentRow?.branches;
    if (!Array.isArray(branchItems) && !threads.homeBridge && threads.store && parentRow) {
      branchItems = related(threads.store, parentRow, isCancelClose).branches;
    }
    for (const item of branchItems || []) {
      const name = item?.thread || item?.name;
      if (name && !names.includes(name) && !threadArchived(item)) names.push(name);
    }
    if (cfg.side.branch && !names.includes(cfg.side.branch)) names.push(cfg.side.branch);
    const rows = [];
    let next = '读不到';
    for (const name of names) {
      const row = name === cfg.side.parentThread && parentRow
        ? parentRow : await threads.getThreadWithDiscussion(name).catch(() => null);
      if (name === cfg.side.branch && row) next = typeof row.next === 'string' && row.next.trim() ? row.next : '（没写）';
      // Archived branches never join the report: the own-branch fallback
      // obeys the same archive rule as listed branches — its old tags and
      // asks are not this batch.
      if (row && (name === cfg.side.parentThread || !threadArchived(row))) rows.push(row);
    }

    // Unclosed asks on every line we read, listed as they stand right now —
    // deliberately not deduplicated against reported batches (they age out
    // by closing, not by being seen). The home server carries them on each
    // thread's reply; the generic build reads the same board through
    // thread-asks' own reader — never a second SQL on thread_asks.
    const asks = [];
    for (const row of rows) {
      if (Array.isArray(row.asks)) asks.push(...row.asks);
      else if (!threads.homeBridge && threads.store) asks.push(...unclosedAsksOf(threads.store, row.name));
    }

    const newTags = new Map();
    for (const [tag, entries] of collectTags(rows, seenLogs)) {
      if (entries.length) newTags.set(tag, entries);
    }
    // Asks alone never fire a report: the moment an ask lands the earlier
    // order already pings the main window; the section exists so a real
    // report shows what is still hanging.
    if (!mergedOrders.length && !newTags.size) return;

    const text = reportText({
      sideName: cfg.displayName || sideId, branch: cfg.side.branch,
      parentThread: cfg.side.parentThread, orders: mergedOrders,
      newTags, next, asks,
    });
    let accepted = true;
    try {
      // "Accepted" = the call did not throw and the turn is queued. Deliberately
      // not awaited for the turn's end: the main window's turn may run long,
      // and a second collect in between must still see this batch as reported.
      const delivery = manager.sendBackgroundMessage(main.window, text,
        { showReply: true, caller: 'side-collect-report' });
      delivery.catch((error) => {
        accepted = false;
        say(`收窗报主窗：${cfg.displayName || sideId} 递不进主窗（${error.message}）`);
      });
      // A refusal raised while enqueueing has settled by the first macrotask;
      // anything still pending after that is the main window's long turn,
      // which must not delay the reported mark.
      await new Promise((resolve) => setImmediate(resolve));
    } catch (error) {
      say(`收窗报主窗：${cfg.displayName || sideId} 递不进主窗（${error.message}）`);
      return;
    }
    if (!accepted) return;

    const nextOrders = [];
    for (const id of terminalIds) nextOrders.push(id);
    const nextLogs = [];
    for (const row of rows) {
      for (const entry of logEntries(row)) {
        const what = entry?.what;
        if (typeof what === 'string' && LOG_TAGS.some((tag) => what.startsWith(tag))) {
          const key = logKey(entry);
          if (!nextLogs.includes(key)) nextLogs.push(key);
        }
      }
    }
    markReported(sideId, { orders: nextOrders, logs: nextLogs });
    say(`收窗报主窗：${cfg.displayName || sideId} 已报（${mergedOrders.length} 张单、${[...newTags.values()].flat().length} 行标注）`);
  }

  // One collect fires one 'end'; resume → collect again fires another while a
  // slower first report may still be reading orders. Running both at once
  // would report the same batch twice (stale snapshot) — serialize per side
  // and always read the roster row fresh at the start of each run.
  const inFlight = new Map();
  manager.on('side:collect', ({ agent, phase }) => {
    if (phase !== 'end') return;
    const run = () => report(agent).catch((error) => say(`收窗报主窗：${agent} 失败（${error.message}）`));
    const prev = inFlight.get(agent);
    if (!prev) { inFlight.set(agent, run()); return; }
    const chained = prev.then(run);
    inFlight.set(agent, chained);
    chained.catch(() => {}).finally(() => {
      if (inFlight.get(agent) === chained) inFlight.delete(agent);
    });
  });
}

module.exports = { createSideCollectReport, merged, tagLines, collectTags, reportText, logKey };
