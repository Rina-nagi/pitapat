import { threadReads } from './thread-reads-fake.mjs';
export const projects = [{ id: 'shell', name: '壳子' }, { id: 'cook', name: '鼠鼠大厨' }];
export const recipients = [{ id: 'frontend', name: '前端鼠' }, { id: 'planner', name: '方案鼠' }, { id: 'writer', name: '写作鼠' }, { id: 'reviewer', name: '审核鼠' }];
export const asks = [
  { id: 'ASK-1', project: 'shell', thread: '压缩与换窗', asked_by: 'frontend', asked_at: '2026-11-01T00:00:00Z', text: '收了的副窗要不要留在窗口列表？', state: 'open' },
  { id: 'ASK-2', project: 'shell', thread: '表情包', asked_by: 'frontend', asked_at: '2026-11-01T01:00:00Z', text: '第一套先画听歌还是做饭的鼠鼠？', state: 'open' },
  { id: 'ASK-3', project: 'cook', thread: '菜谱整理', asked_by: 'writer', asked_at: '2026-11-01T02:00:00Z', text: '菜谱线按章节还是按菜系分？', state: 'open' },
];
export const threads = [
  { name: '压缩与换窗', kind: 'main', space: 'public', status: 'building', holder: '实现鼠', project: 'shell', goal: '让每个窗口留下能接续的交接，压缩和换窗不再丢手上的事。', next: '交接收口后更新日用树。', progress: { done: 2, total: 4, current_idx: 3 }, plan: [{ idx: 1, text: '压缩卡片', order_id: 'EX-255', done: true }, { idx: 2, text: '交接索引', done: true }, { idx: 3, text: '交接收口', order_id: 'EX-268', done: false }, { idx: 4, text: '日用树收口', done: false }], orders: [{ id: 'EX-255', status: 'closed' }, { id: 'EX-268', status: 'auditing' }], log: [{ date: '2026-11-01', who: '实现鼠', what: '交接读取接好了，继续验恢复。' }], branches: [{ name: '实现鼠 · 压缩与换窗', status: 'building' }] },
  { name: '表情包', kind: 'main', space: 'public', status: 'discussing', project: 'shell', goal: '给鼠鼠们做一套在聊天里自然出现的表情包。', next: '先画听歌和做饭，看看哪一套更像大家。', progress: { done: 0, total: 0, current_idx: null }, log: [{ date: '2026-11-01', who: '前端鼠', what: '想保留每只鼠的颜色和小爱好，不只换个表情。' }] },
  { name: '菜谱整理', kind: 'main', space: 'public', status: 'discussing', project: 'cook', next: '先聊目录的分法。' },
  { name: '私有想法', kind: 'main', space: 'private', status: 'discussing' },
  { name: '完成的线', kind: 'main', status: 'done' },
  { name: '分支不在列表', kind: 'branch', status: 'building' },
];
export const maps = {
  shell: { progress: { done: 1, total: 3 }, items: [
    { id: 1, text: '窗口和交接', children: [
      { id: 11, text: '压缩卡片', done: true },
      { id: 12, text: '换窗不丢手上的事', threads: [{ name: '压缩与换窗', status: 'building', holder: '实现鼠', progress: { done: 2, total: 4, current_idx: 3 } }] },
    ] },
    { id: 2, text: '聊天里的小东西', threads: [{ name: '表情包', status: 'discussing' }] },
  ] },
  cook: { items: [{ id: 1, text: '菜谱', threads: [{ name: '菜谱整理', status: 'discussing' }] }] },
};
export const orders = [
  { id: 'EX-268', title: '交接收口', status: 'auditing', assignee: 'frontend' },
  { id: 'EX-255', title: '压缩卡片', status: 'closed', assignee: 'frontend' },
  { id: 'EX-301-WITH-A-VERY-LONG-ORDER-NUMBER', title: '一个很长很长的工单标题，用来看三百九十宽里能不能折行，不把右边的状态挤出屏幕，也不让整页横向滚动', status: 'in_progress', assignee: 'planner' },
];
const longProject = { id: 'shell', name: '壳子：一个特别特别长的项目名字，用来看项目卡在三百九十宽里怎么折行' };
const longThread = { name: '一条名字特别特别长的施工中主线，用来看线行在窄屏里会不会把右边的进度挤出去', kind: 'main', space: 'public', status: 'building', holder: '实现鼠', project: 'shell', progress: { done: 1, total: 3, current_idx: 2 } };
const mapItems = { 压缩与换窗: 12, 表情包: '2' };
const inListOrder = rows => rows.map((row, index) => ({ ...row, updated_at: String(9000 - index) }));
const placed = thread => thread.name in mapItems ? { ...thread, map_item: mapItems[thread.name] } : thread;
export function makeBoardApi() {
  const pending = structuredClone(asks);
  return async (route, options) => {
    const mode = globalThis.window?.__boardMode || 'normal';
    if (route === '/api/asks/recipients') return { recipients };
    if (route.startsWith('/api/asks/') && options?.method === 'POST') {
      globalThis.window.__boardPosts = (globalThis.window.__boardPosts || 0) + 1;
      if (mode === 'reply-error') throw Object.assign(Error('暂时没有递出去，请保留这段回复'), { status: 503 });
      if (mode === 'reply-conflict') { pending.splice(0, 1); throw Object.assign(Error('这件已经收了'), { status: 409 }); }
      const ask = pending.find(ask => route.includes(ask.id));
      ask.state = 'replied'; ask.reply = options.body;
      return { undelivered: ['planner'] };
    }
    if (mode === 'loading' && (route === '/api/asks' || route.startsWith('/api/threads?'))) return new Promise(() => {});
    if (mode === 'offline' && route !== '/api/projects') throw Error('家里连不上');
    if (mode === 'error' && route === '/api/asks') throw Error('读不到');
    if (route === '/api/projects') return mode === 'long' ? [longProject, projects[1]] : projects;
    if (route === '/api/orders/meta/states') return { states: ['in_progress', 'auditing', 'closed'] };
    if (route.startsWith('/api/orders?')) {
      if (mode === 'orders-loading') return new Promise(() => {});
      if (mode === 'orders-error') throw Error('家里的后台没有回话');
      const query = new URLSearchParams(route.split('?')[1]), q = query.get('q'), status = query.get('status');
      if (query.get('open') === '1') return orders.filter(order => order.status !== 'closed');
      return { orders: orders.filter(order => (!q || order.title.includes(q) || order.id.includes(q)) && (!status || order.status === status)), nextCursor: null };
    }
    if (route === '/api/main-agent') {
      if (mode === 'read-fail') throw Object.assign(Error('后台暂时没回话'), { status: 503 });
      return { workspace: 'shell-ws', window: 'shell-main' };
    }
    if (route === '/api/board/thread/side-window') return mode === 'queue' ? { queued: true } : { id: 'shell-side', existing: true };
    if (route === '/api/board/thread/forward') {
      if (mode === 'forward-error') throw Object.assign(Error('这个工作区没有窗口，主 agent 也没设好'), { status: 409, code: 'main_agent_unavailable', problem: 'ambiguous' });
      if (mode === 'forward-retry') throw Object.assign(Error('后台暂时没回话'), { status: 503 });
      return { window: 'shell-main', workspace: 'shell-ws', target: 'main' };
    }
    if (route === '/api/asks') return { asks: mode === 'empty' ? [] : pending };
    const read = threadReads({ threads: inListOrder([...threads.map(placed), ...(mode === 'long' ? [longThread] : [])]), maps }, route);
    if (read !== undefined) return read;
    if (route.startsWith('/api/threads/')) {
      const name = decodeURIComponent(route.split('/api/threads/')[1].split('?')[0]);
      const detail = structuredClone(threads.map(placed).find(thread => thread.name === name));
      if (!detail) throw Error('这条线读不到');
      detail.asks = pending.filter(ask => ask.thread === name);
      if (mode === 'promoted') { detail.discussion_log_count = 2; detail.settled = '先让手机能拍板，再做其他。'; detail.discussion_log = [{ date: '2026-11-01', who: '前端鼠', what: '确定只同步待拍板和只读线。' }]; }
      if (mode === 'blocked') detail.blocked_by = '等接口合同确认';
      if (mode === 'waiting') detail.progress = { done: 4, total: 4, current_idx: null };
      return detail;
    }
    return {};
  };
}
