'use strict';

// side-briefing.js — the words a side window opens or reopens on. It only
// composes text; side-window.js decides when to send it and what data to fetch.

const renderHomeReplyHint = require('./home-reply-hint');

const ORDER_STATES = ['draft', 'in_progress', 'submitted', 'auditing', 'rejected', 'paused', 'pending_restart', 'closed'];

// The four log-line tags a side writes on its own line; the collect report
// matches them by line start and quotes them back to the main window. The
// briefing words and LOG_TAGS both come from this one table.
const LOG_TAG_RULES = [
  { tag: '【意图改动】', when: '动了这条线定下的「要什么」（合同或拆单书里【要交的】【不做】【验收】的意思；照单上已有的裁定接着做、报进度都不算）', form: '改了什么 / 为什么 / 依据（人的原话还是你的推论）' },
  { tag: '【bug 修复】', when: '修了一个已经复现、或者碍着干活的 bug', form: '现象 / 病根 / 修在哪（单号或提交；没修就写没修、交给了谁）' },
  { tag: '【经验】', when: '学到的', form: '' },
  { tag: '【规矩】', when: '觉得以后该记住的规矩', form: '规矩和为什么' },
];
const LOG_TAGS = LOG_TAG_RULES.map((rule) => rule.tag);

function tagRules(lineName) {
  return [
    `- 干活时这四种当场记到你这条线「${lineName}」上（thread_log），一行开头就是那几个字：`,
    ...LOG_TAG_RULES.map(({ tag, when, form }) => `  · ${tag}${when}${form ? ` ⇒ ${form}` : ''}`),
    '  收窗时 App 只读这条线上这样开头的，原文报给主窗；事情归别的线的，那条线上另记一笔，这条线上照样写这一行。',
  ];
}

function line(label, value) {
  return value ? `- ${label}：${value}` : null;
}

function threadBlock(title, thread, { logLimit = 3, plan = true, nextLabel = '下一步' } = {}) {
  if (!thread) return [`【${title}】（还没建）`];
  const rows = [`【${title}】${thread.name}${thread.status ? `（${thread.status}）` : ''}`];
  for (const l of [
    line('目标', thread.goal),
    plan && Array.isArray(thread.plan) && thread.plan.length
      ? `- 计划：${thread.plan.map((p) => `${p.checked ? '✓' : '○'} ${p.text || p}`).join('；')}`
      : null,
    line(nextLabel, thread.next),
  ]) if (l) rows.push(l);
  const logs = logLimit === 0 ? [] : (thread.log || []).slice(-logLimit);
  if (logs.length) {
    rows.push('- 最近记录：');
    for (const entry of logs) {
      rows.push(`  · ${entry.who || entry.agent || ''}：${entry.what || entry.detail || ''}`);
    }
  }
  return rows;
}

function ordersBlock(title, orders) {
  const rows = [`【${title}】`];
  if (!orders || !orders.length) {
    rows.push('- 这条线上还没有单子');
    return rows;
  }
  for (const order of orders) {
    rows.push(`- ${order.id}｜${order.status}｜${order.title || ''}`);
  }
  return rows;
}

// 家是壳子时回话自动返回；外面那种家的回话方式由 replyHints 给，不配就不提。
function replyLine(ctx) {
  if (!ctx.homeName) return null;
  if (ctx.homeKind === 'mousecrew') {
    return '- 家里的群叫醒你的那一轮，你最后的回复会自动以你的名字回到家里的群，不用另外发';
  }
  return ctx.groupReplyHint ? `- ${renderHomeReplyHint(ctx.groupReplyHint,
    { name: ctx.homeName, as: ctx.sideName })}` : null;
}

// The sentence that tells a side window who it is. A normally rotated session
// gets no opening message, so its handoff summary leads with this same line.
function sideIdentityLine({ sideName, name, branch, parentThread, discussing = false }) {
  const who = name ? `「${sideName}」——「${name}」` : `「${sideName}」`;
  if (branch === parentThread) return `你是${who}拿着${discussing ? '讨论中的' : ''}线「${branch}」的副窗。`;
  return `你是${who}在「${parentThread || branch}」这条主线下拿着分支「${branch}」的副窗。`;
}

function identityLine(ctx) {
  const holdsThread = ctx.branch === ctx.parentThread?.name;
  const identity = sideIdentityLine({ sideName: ctx.sideName, name: ctx.name, branch: ctx.branch,
    parentThread: ctx.parentThread?.name, discussing: true });
  return holdsThread ? `${identity}这条线还在讨论，没有分支，你直接拿着它。` : identity;
}

function identityBlock(ctx) {
  return [
    '身份：',
    `- 你叫「${ctx.sideName}」`,
    replyLine(ctx),
    `- 接单、交单用这只鼠的名字（${ctx.homeName || ctx.name}），服务器只认负责人本人`,
  ];
}

function rulesBlock(ctx) {
  const holdsThread = ctx.branch === ctx.parentThread?.name;
  return [
    '规矩：',
    ...(holdsThread ? [
      '- 聊完改「定到哪了」（thread_set，field=next）：接手的鼠先读那一格。日志照旧只往后加（thread_log）。',
      '- 定下方案、写好计划后用 thread_promote 升格（要带方案路径或功能地图，加计划）。讨论中的线开不了单。',
      '- 升格以后这个窗口还拿着这条线，下次被收起再接回时才长分支，不用你管。',
    ] : [
      '- 交审（order_advance）的同时，在你这条分支线上记一行「处理到 C-00x」（mousecrew_crew 的 thread_log），写单上最新那条裁定的编号，单上还没有裁定写「处理到 无」。单上来了新的裁定，先对着这一行看哪几条还没处理。',
      '- 单合了也不结题：这条分支线不结，同一条主线后面派给你的单还进这条分支；主线结题时由主线的负责人一起结。',
    ]),
    '- 要这只鼠的主窗知道或裁的事用 `main_window_message`；别的副窗规矩先读说明书目录里「主窗、副窗各管什么」那份。',
    ...tagRules(ctx.branch),
  ];
}

/**
 * What a freshly opened side window reads first: its own branch thread, the
 * parent thread, the live order states on that thread, and who it is.
 * `ctx` = { name, sideName, branchThread, parentThread, orders, homeName, homeKind, groupReplyHint }.
 */
function openingMessage(ctx) {
  const holdsThread = ctx.branch === ctx.parentThread?.name;
  const parentOwner = String(ctx.parentThread?.owner || '').trim();
  const rows = [
    identityLine(ctx),
    '',
    ...threadBlock(holdsThread ? '这条线' : '你这条分支线', ctx.branchThread,
      holdsThread ? { nextLabel: '定到哪了' } : {}),
    ...(holdsThread ? [] : ['', ...threadBlock('主线', ctx.parentThread, { logLimit: 0,
      nextLabel: `下一步（主线负责人${parentOwner ? `「${parentOwner}」` : ''}的，不是交给你的）` })]),
    '',
    ...ordersBlock('这条线上的单子', ctx.orders),
    '',
    ...identityBlock(ctx),
    '',
    ...rulesBlock(ctx),
    '',
    holdsThread
      ? '接着上面三样往下做；⛔ 不另起一条线，也不等别的窗口再交代一遍。'
      : '接着你这条分支线和派给你的单往下做；主线上还没开单的项归主线负责人，⛔ 替它开单；⛔ 不另起一条线，也不等别的窗口再交代一遍。',
  ];
  return rows.filter(Boolean).join('\n');
}

// 不点名任何抬头的样子：写出来就是给模型一个照着编的样子。
function freshTurnNote(waking) {
  const head = waking
    ? '这一轮没有别人发来的话，叫醒你的那条下一轮才进来：这一轮读完、对着现场核一遍就收，往下做从下一轮开始。'
    : '这一轮没有别人发来的话，也没有谁在等你回：读完、对着现场核一遍就接着做。';
  return `${head}回复里出现的都是你自己写的话，⛔ 替别人写一条收到的消息。`;
}

/**
 * The opening for a side window that was held when she switched it to an empty
 * session: it still has to know who it is and the rules, but the old
 * thread's next step, logs and orders are left out, and the last line keeps it
 * from picking that old work back up on its own.
 */
function heldOpeningMessage(ctx) {
  return [
    identityLine(ctx),
    '',
    ...identityBlock(ctx),
    '',
    ...rulesBlock(ctx),
    '',
    '这扇窗刚被模型的安全检查拦停，她换了新会话。⛔ 自己接着做线上、单上的事，等她发话；她让你接着做，再用 thread_show、order_show 自己读。',
  ].filter(Boolean).join('\n');
}

/**
 * The shorter version for resuming an existing session: just the current order
 * states (the branch and parent are one message up in the scrollback).
 */
function resumeOrdersMessage(ctx) {
  return [
    `你回来了。这条线上的单子现在的状态：`,
    ...ordersBlock('单子', ctx.orders).slice(1),
    '接着做。',
  ].join('\n');
}

/**
 * Before a side window idles out: merge what the merged orders taught back
 * onto the main thread, one log line of "next" on its branch, and — past one
 * third of the wash line — a handoff file for the next session. `orders` is
 * the order list on the main thread (null = the read failed), `assignees` the
 * ids that count as this window's mouse.
 */
// The ids an order's assignee can match to count as this side's mouse: the
// generic build writes the workspace id; the home build writes its home id.
function collectAssignees(window) {
  if (!window) return [];
  return [window.workspace, window.workspaceIdentity?.id].filter(Boolean);
}

// Which orders on the main thread count as this side's — the same filter the
// collect message uses; the collect report reads it from here.
function mineOrders(orders, assignees, sameMouse) {
  const same = sameMouse || ((left, right) => left === right);
  return (orders || []).filter((order) => order.assignee != null
    && assignees.some(assignee => same(order.assignee, assignee)));
}

function collectMessage({ sideName, branch, handoff, handoffPath, parentThread, orders = [], assignees = [],
  sameMouse = (left, right) => left === right }) {
  const mine = mineOrders(orders, assignees, sameMouse);
  const orderRows = orders === null
    ? ['这条主线上的单这会儿读不到，用 order_list 自己看一眼再照下面做']
    : mine.length ? mine.map((order) => `${order.id} · ${order.status} · ${order.title || ''}`) : ['（没有）'];
  const rows = [
    `这个副窗要被收起来了（单合了，或者闲满一小时）。先做这几件：`,
    `1. 先把这一窗该记还没记的四种标注（${LOG_TAGS.join('')}）补到你这条线「${branch}」上，一行开头就是那几个字；没有就不写。`,
    `2. 这条主线「${parentThread}」上派给你的单现在是这样：`,
    ...orderRows,
    `已经合了的（pending_restart，或者 closed 但不是撤掉的；拿不准用 order_show 看），把这张里别人也用得着的——学到的、留下的、细节在哪——用 thread_log 追加到主线「${parentThread}」上，一张一行，开头写单号。主线上已经有你这张单号那一行的，不重写。`,
    branch === parentThread
      ? `3. 在这条线「${branch}」上改 next（mousecrew_crew 的 thread_set，field=next）：讨论中写定到哪了，施工中写下一步。`
      : `3. 在你的分支线「${branch}」上记一行「下一步」——下次接手那只副窗照着这句接着干（mousecrew_crew 的 thread_set，field=next）。`,
  ];
  if (handoff) {
    rows.push(
      `4. 你的上下文已经过了换窗线约三分之一，下次会开新会话。照你换窗 skill 的写法把这一窗写成一份交接，存到 ${handoffPath}。写完就好。`,
    );
  } else {
    rows.push(`4. 你的会话不大，不写交接——下次接回原会话接着做。记完「下一步」就好。`);
  }
  rows.push(`（${sideName} · 收）`);
  return rows.join('\n');
}

// The home server returns { idx, done, text } plan items and a `plan_items`
// array; the local store returns { checked } rows. Both land on this shape.
function normalizeThreadRow(row) {
  if (!row || !(row.name || row.thread)) return null;
  const planItems = Array.isArray(row.plan) ? row.plan
    : Array.isArray(row.plan_items) ? row.plan_items : [];
  return {
    ...row,
    name: row.name || row.thread,
    plan: planItems.map((p) => ({ checked: !!(p.checked ?? p.done), text: p.text || p })),
    log: Array.isArray(row.log) ? row.log : [],
  };
}

module.exports = { openingMessage, freshTurnNote, heldOpeningMessage, sideIdentityLine, resumeOrdersMessage, collectMessage, collectAssignees, normalizeThreadRow,
  mineOrders, ORDER_STATES, LOG_TAGS };
