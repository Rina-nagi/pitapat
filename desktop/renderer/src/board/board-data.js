// 看板数据整形：纯函数，不碰 React。回包字段进这里之前都当外面来的字。

export const OFFLINE_TEXT = '家里连不上';

// 线的数只从 /api/threads?counts=project 来（只数公共线、不数归档的线）；项目表里没有的 project（含 ''）算未分组。
export function countOf(counts, project) {
  return (Array.isArray(counts) ? counts : []).find(entry => entry?.project === project) || null;
}

export function boardTotals(projects, counts) {
  const known = new Set(projects.map(project => project.id));
  const archived = new Set(projects.filter(project => project.archived).map(project => project.id));
  const rows = (Array.isArray(counts) ? counts : []).filter(entry => entry && typeof entry === 'object');
  const building = rows.filter(entry => !archived.has(entry.project) && entry.building > 0);
  return {
    active: building.reduce((sum, entry) => sum + entry.building, 0),
    activeProjects: building.filter(entry => entry.project).length,
    ungroupedLines: rows.filter(entry => !known.has(entry.project)).reduce((sum, entry) => sum + (entry.lines || 0), 0),
  };
}

export function ungroupedItems(projects, counts, blankThreads, orders) {
  const known = new Set(projects.map(project => project.id));
  return {
    lineCount: boardTotals(projects, counts).ungroupedLines,
    blankThreads,
    strayProjects: (Array.isArray(counts) ? counts : []).filter(entry => entry?.project && !known.has(entry.project) && entry.lines > 0).map(entry => entry.project),
    orders: orders.filter(order => !known.has(order.project_id)),
  };
}

export function projectPath(path, homeDir) {
  if (!homeDir) return path;
  if (path === homeDir) return '~';
  return path.startsWith(`${homeDir}/`) ? `~${path.slice(homeDir.length)}` : path;
}

export function candidateSources(candidate, workspaces) {
  const labels = candidate.sources.filter(source => source !== 'workspace')
    .map(source => source === 'claude-code' ? 'Claude Code' : source === 'codex' ? 'Codex' : source);
  const activity = labels.length ? `${labels.join('、')} 在这干过` : '';
  if (!candidate.sources.includes('workspace')) return activity;
  const names = workspaces.filter(workspace => candidate.dirs.includes(workspace.workDir))
    .map(workspace => workspace.displayName || workspace.id);
  const workspace = names.length ? `${names.join('、')}的工作区在这里` : 'App 的工作区在这里';
  return [workspace, activity].filter(Boolean).join(' · ');
}

export function isOfflineError(error) {
  return !!error && String(error.message || error).includes(OFFLINE_TEXT);
}

// 主线进度百分比：后台 progress {done,total} 换算，total 0 就是 0，⛔ 界面另算别的数。
export function percent(progress) {
  const total = progress?.total || 0;
  if (!total) return 0;
  return Math.round(((progress?.done || 0) / total) * 100);
}

// 「第 6 张 / 共 7 张」：current_idx 是后台给的「第一条没做完的计划项的 idx」（plan idx，不是数组下标）。
// 全做完 current_idx 为 null；没有 progress 说「还没计划」。⛔ 自己拿 done+1 凑。
export function stepText(progress) {
  const total = progress?.total || 0;
  if (!total) return '还没计划';
  if (progress?.current_idx == null) return `共 ${total} 张 · 全做完`;
  return `第 ${progress.current_idx} 张 / 共 ${total} 张`;
}

export function planOrderId(item) {
  const id = item?.order_id || item?.order;
  return typeof id === 'string' ? id : '';
}

// 计划行的文字：「计划：APP-255 / 256 / …」。没有挂单的项写「还没计划」。
export function planOrdersText(plan) {
  const ids = (Array.isArray(plan) ? plan : []).map(planOrderId).filter(Boolean);
  return ids.length ? `计划：${ids.join(' / ')}` : '还没计划';
}

// 项目卡的三个数：条线数（counts 那一行）、待拍板件数（/api/asks 读回来的件数；传 null 是读不到，
// 「读不到」不是 0）、项目进度（地图 root=1 的 progress）。
// rootResult 是 {ok:true,root} 或 {ok:false}：读取失败不是「还没地图」，两种说法分开。
export function projectCard(project, counts, rootResult, asks) {
  const count = countOf(counts, project.id);
  const root = rootResult?.ok ? rootResult.root : null;
  return {
    project,
    lineCount: count?.lines || 0,
    pendingItems: Array.isArray(asks) ? asks.filter(ask => ask && ask.project === project.id).length : 0,
    // 待拍板三态：读到了（含 0 件）/ 读取中（第一次还没回来）/ 读不到——读取中 ⛔ 画成「没有」或「读不到」。
    pendingState: Array.isArray(asks) ? 'ok' : asks === 'loading' ? 'loading' : 'failed',
    discussionCount: count?.discussing_main || 0,
    hasMap: rootResult?.ok === true && root?.has_items === true,
    mapFailed: rootResult?.ok === false,
    progress: root?.progress || null,
  };
}

export function threadLogTime(entry) {
  if (!entry.at) return entry.date ? entry.date.slice(5, 10) : '';
  const stamp = entry.at.replace(' ', 'T');
  const date = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(stamp) ? stamp : `${stamp}Z`);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = value => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 待拍板总览：/api/asks 读回来的件，一件一行；排序按 asked_at 从早到晚（等得最久的在前），
// ⛔ 再按项目、线名排。解析不了的时刻排最前（怪数据显眼，不藏）。
export function pendingOverview(asks, projects) {
  const nameOf = new Map((Array.isArray(projects) ? projects : []).map(p => [p.id, p.name || p.id]));
  return (Array.isArray(asks) ? asks : [])
    .filter(ask => ask && typeof ask === 'object')
    .map(ask => ({ ...ask, projectName: nameOf.get(ask.project) || ask.project || '—' }))
    .sort((a, b) => (Date.parse(a.asked_at) || 0) - (Date.parse(b.asked_at) || 0));
}

// 主线详情的权威事实全在后台：计划顺序＝plan（按 idx），完成态＝item.done（pending_restart / closed 才算合好，accepted 只是过审；作废的 closed 不算），
// 进度＝progress.{done,total,current_idx}。orders 只是创建顺序的单子清单（带创建序号 n），用来给挂的单补标题和状态，
// ⛔ 拿它的顺序当计划顺序、⛔ 另立一套完成判据、⛔ 给没有 n 的单补造序号。
export function planView(detail) {
  const plan = Array.isArray(detail?.plan) ? detail.plan : [];
  const ordersById = new Map((Array.isArray(detail?.orders) ? detail.orders : []).map(order => [order.id, order]));
  const items = plan.map((item, index) => {
    const orderId = planOrderId(item);
    const linked = orderId ? ordersById.get(orderId) : null;
    return {
      key: orderId || `plan-${item?.idx ?? index}`,
      seq: typeof item?.idx === 'number' ? item.idx : null,
      text: item?.text || linked?.title || orderId || '',
      orderId: orderId || '',
      title: linked?.title || '',
      orderStatus: linked?.status || '',
      handChecked: !!item?.done && !orderId,
      done: !!item?.done,
      current: detail?.progress?.current_idx != null && item?.idx === detail.progress.current_idx,
    };
  });
  const current = items.find(item => item.current) || null;
  return {
    items,
    progress: detail?.progress || null,
    current,
  };
}
