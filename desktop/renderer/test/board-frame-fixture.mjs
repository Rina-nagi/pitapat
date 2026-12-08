import { projects as baseProjects, threads as baseThreads, asks, recipients } from './mobile-board-fixtures.mjs';
import { threadReads } from './thread-reads-fake.mjs';
export { asks, recipients };
export const noop = () => {};
export const projects = baseProjects.map((project, index) => ({ ...project, prefix: index ? 'COOK' : 'SHELL', repos: [] }));
export const detail = { ...baseThreads[0], discussion_log_count: 2, settled: '先让手机能拍板，再核电脑的层级。', blocked_by: '等合成接口确认', log: [...baseThreads[0].log, { date: '2026-11-02', who: '审核鼠', what: '保留输入与错误边界。' }], asks: asks.slice(0, 2) };
export const threads = [detail, baseThreads[1], { ...baseThreads[0], name: '样张 · 等结题', progress: { done: 4, total: 4, current_idx: null } }];
export const candidates = ['蘑菇图鉴', '纸船日记'].map((name, index) => ({ name, repo: '/synthetic/' + index, dirs: ['/synthetic/' + index], sources: ['codex'] }));
export const workspaces = [{ id: 'desk', displayName: '样张工作区', windows: ['frontend'], workDir: '/synthetic' }];
export const agents = Object.fromEntries(recipients.map(member => [member.id, { displayName: member.name, state: 'idle', transport: 'local' }]));
export const sideWindows = [{ id: 'side', workspace: 'desk', parent: 'frontend', displayName: '示例副窗', collected: false, thread: '另一条线' }];
export const caps = [{ workspace: 'desk', awake: 1, limit: 1 }];
export const queued = [{ parent: 'frontend', workspace: 'desk', thread: detail.name, count: 2, since: '2026-11-01T01:00:00Z' }, { parent: 'writer', workspace: 'desk', count: 1, since: '2026-11-01T02:00:00Z' }];
const logLine = (id, text) => ({ id, at: '2026-11-01 10:00:00', who: '合成鼠', what: text });
const longLogLines = ids => ids.map(id => logLine(id, `讨论日志第 ${id} 条：这条线在讨论里留下的一行。`));
export const longDiscussion = {
  ...detail, name: '表情包', kind: 'main', space: 'public', status: 'discussing', project: 'shell',
  goal: '给鼠鼠们做一套在聊天里自然出现的表情包。', next: '先画听歌和做饭，看看哪一套更像大家。',
  plan: [], orders: [], branches: [], asks: [], discussion_log_count: 0, settled: '',
  progress: { done: 0, total: 0, current_idx: null },
  log: longLogLines(Array.from({ length: 50 }, (_, i) => 71 + i)), log_count: 120, log_cursor: 'older-70',
};
const privateThreads = [{ name: '纸船试航', owner: 'frontend', status: 'doing', goal: '收好航行笔记', next: '记下风向' }, { name: '星图', owner: 'frontend', status: 'idea', goal: '画三颗星', next: '挑颜色' }].map(thread => ({ ...thread, space: 'private' }));
const reads = {
  threads: [...threads, ...privateThreads],
  maps: Object.fromEntries(projects.map(project => [project.id, { progress: { done: 1, total: 2 }, items: [] }])),
  watches: [1, 2].map(id => ({ id, thread: '纸船试航 ' + id, owner: 'frontend', waiting_for: '等风小一点，记录一段新的航行笔记', fire_at: '2030-11-02T01:00:00Z', state: 'active' })),
};
export async function api(route, options) {
  const kind = new URLSearchParams(location.search).get('case');
  if (route === '/api/main-agent') return { workspace: 'desk', window: 'frontend' };
  if (route === '/api/board/thread/side-window') return { queued: true };
  if (route === '/api/board/thread/forward') return { window: 'frontend', workspace: 'desk', target: 'main' };
  if (options?.method === 'PATCH') throw Object.assign(Error('prefix_taken'), { suggestion: 'NEW' });
  if (route === '/api/projects/candidates') return { consent: 'yes', candidates, skipped: [], homeDir: '/synthetic' };
  if (route.startsWith('/api/projects/folder-scan')) return { candidates, attachedCount: 0, unreadableCount: 0 };
  if (route.startsWith('/api/projects')) {
    if (kind === 'error') throw Error('合成断连：这一层读不到');
    return projects;
  }
  if (route.includes('?discussion=1')) { if (kind === 'discussion-error') throw Error('synthetic discussion failure'); return { discussion_log: detail.log, discussion_cursor: null }; }
  const read = threadReads(reads, route);
  if (read !== undefined) return read;
  if (route.startsWith('/api/threads/')) {
    const [rawName, query] = route.slice('/api/threads/'.length).split('?');
    const name = decodeURIComponent(rawName);
    if (['thread-long-log', 'detail-long-log'].includes(kind) && name === longDiscussion.name) {
      return query?.startsWith('log_cursor=') ? { ...longDiscussion, log: longLogLines(Array.from({ length: 70 }, (_, i) => 1 + i)), log_cursor: null } : longDiscussion;
    }
    return name === baseThreads[1].name ? { ...baseThreads[1], plan: detail.plan, orders: [], branches: [] } : detail;
  }
  if (route === '/api/asks/recipients') return { recipients };
  if (route === '/api/asks') { if (kind === 'error') throw Error('合成断连：待拍板读不到'); return { asks: kind === 'empty' ? [] : asks }; }
  if (route === '/api/home-group/settings') return { groups: { app: { senders: ['human', 'frontend'], fallbackMinutes: 10 } } };
  throw Error('Unconfigured synthetic route: ' + route);
}
export const bridge = { pickProjectDirectory: async () => ({ ok: true, value: '/synthetic' }), getProjectDropPath: noop };
export const meeting = { room: { id: 'sample', topic: '样张 · 页面层级', members: ['frontend', 'writer'], status: 'ended', conclusion: '普通说明不用卡片套卡片，真实输入和错误继续保留。' }, messages: [], connected: true, historyLoaded: true, draft: '', clearError: noop, setDraft: noop, pause: noop, send: async () => true };
