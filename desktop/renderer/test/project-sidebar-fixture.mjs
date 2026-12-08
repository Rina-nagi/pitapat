import { sidebarSampleData } from './sidebar-sample-data.mjs';
import { threadReads } from './thread-reads-fake.mjs';

export function projectSidebarCrew() {
  const data = sidebarSampleData();
  const base = data.agents.sample;
  const names = { owner: '方案鼠', maker: '实现鼠', sleepy: '协作鼠', asker: '讨论鼠' };
  data.agents = Object.fromEntries(Object.entries(names).map(([id, displayName]) => [id, { ...base, displayName, state: id === 'maker' ? 'busy' : 'idle' }]));
  data.workspaces = [
    { id: 'plan', mouseName: '方案鼠', homeIdentity: { id: 'planner', aliases: ['方案师'] }, displayName: '方案', windows: ['owner'], workDir: '/sample/plan' },
    { id: 'build', mouseName: '实现鼠', homeIdentity: { id: 'builder', aliases: ['实现鼠'] }, displayName: '实现', windows: ['maker'], workDir: '/sample/build' },
    { id: 'review', mouseName: '协作鼠', homeIdentity: { id: 'reviewer', aliases: [] }, displayName: '协作', windows: ['sleepy'], workDir: '/sample/review' },
    { id: 'talk', mouseName: '讨论鼠', displayName: '讨论', windows: ['asker'], workDir: '/sample/talk' },
  ];
  data.sideWindows = [
    { id: 'maker', workspace: 'build', displayName: '实现鼠 · 发布准备', mouseName: '实现鼠', side: { parent: 'owner', branch: '实现鼠 · 发布准备', parentThread: '发布准备', collected: false } },
    { id: 'sleepy', workspace: 'review', displayName: '协作鼠 · 发布准备', mouseName: '协作鼠', side: { parent: 'owner', branch: '协作鼠 · 发布准备', parentThread: '发布准备', collected: true } },
    { id: 'asker', workspace: 'talk', displayName: '讨论鼠 · 安装体验', mouseName: '讨论鼠', side: { branch: '讨论鼠 · 安装体验', parentThread: '安装体验', collected: false } },
  ];
  data.rooms = Object.fromEntries(Object.keys(names).map(id => [id, { ...data.rooms.sleep, state: 'idle', approvals: {}, messages: [{ id: id + '-message', role: 'assistant', name: names[id], text: '这是隔离样张里的合成对话，没有发送给真实窗口。', date: '2026-11-01T00:00:00Z' }] }]));
  if (new URL(location.href).searchParams.get('mode') === 'thread') data.rooms.maker.messages = [
    { id: 'prewrite', flow: { kind: 'process', ts: '2026-11-01T00:00:00Z', text: '交接预写完成 branch=sample session=sample tokens=257567 ' + 'long-session-id-'.repeat(30) } },
    { id: 'wide-table', role: 'assistant', name: names.maker, date: '2026-11-01T00:00:00Z', phase: 'done', turn: { items: [
      { id: 'body', type: 'text', text: '长正文：' + 'long-path/'.repeat(60) + '\n\n```text\n' + 'long-code-'.repeat(60) + '\n```\n\n|' + Array(24).fill('列').join('|') + '|\n|' + Array(24).fill('---').join('|') + '|\n|' + Array(24).fill('内容').join('|') + '|' },
    ] } },
  ];
  data.avatars = Object.fromEntries(Object.keys(names).map((id, i) => [id, `./assets/${['architect', 'codex', 'reviewer', 'backend'][i]}.png`]));
  data.orders = [{ id: 'EX-008', title: '把新版本交到用户手上', status: 'in_progress', assignee: 'builder', thread: '发布准备' }, { id: 'EX-006', title: '独立复核通过', status: 'closed', assignee: 'reviewer', thread: '发布准备' }];
  data.sideWindowWorkspaces = [{ workspace: 'review', limit: 3, awake: 0 }];
  data.group = []; data.meetingRequests = [];
  for (const name of ['setNotice', 'saveProfileAvatar', 'saveProfileName', 'saveSidebarAvatar', 'saveSidebarName', 'saveAvatar', 'saveName', 'refreshOrders', 'send', 'abort', 'loadSessions', 'refreshCrew', 'answerApproval', 'answerMeeting', 'refreshSideWindows']) data[name] = async () => {};
  return data;
}

export const projects = [{ id: 'quiet', name: '小小游戏' }, { id: 'shell', name: 'mousecrew 示例施工队' }];
export const threads = [
  { name: '发布准备', project: 'shell', kind: 'main', status: 'building', owner: '方案师', next: '等候选通过审核，再核重开后的实际体验。' },
  { name: '安装体验', project: 'shell', kind: 'main', status: 'building', owner: 'planner', next: '先确定安装方式。' },
  { name: '浏览区细节', project: 'shell', kind: 'main', status: 'discussing', owner: 'planner', next: '聊好长文件的阅读体验。' },
  { name: '同步资料', project: 'shell', kind: 'main', status: 'building', owner: 'planner', blocked_by: '等接口说明' },
  { name: '游戏节奏', project: 'quiet', kind: 'main', status: 'discussing', owner: 'planner', next: '先定等待也有趣的玩法。' },
  { name: '桌边小想法', kind: 'main', status: 'discussing', owner: '不在本机的鼠' },
  { name: '已经收尾', project: 'shell', kind: 'main', status: 'done' },
].map((thread, index) => ({ ...thread, updated_at: `2026-11-0${9 - index}T00:00:00Z` }));

export function projectSidebarApi() {
  const created = [], calls = [];
  const mode = new URL(location.href).searchParams.get('mode');
  const api = async (route, options) => {
    calls.push({ route, method: options?.method || 'GET' });
    if (route === '/api/projects?archived=all' && mode === 'readonly') throw Object.assign(Error('项目在家那台上建'), { status: 409 });
    if (route === '/api/projects' && options?.method === 'POST') { const project = { id: 'new', ...options.body }; created.push(project); return project; }
    if (route.startsWith('/api/projects/prefix-suggestion')) return { prefix: 'PJ' };
    if (route.startsWith('/api/projects')) return [...projects, ...created];
    if (route.startsWith('/api/threads?kind=branch&parent=')) return { threads: [{ name: '实现鼠 · 发布准备', next: '补齐样张后交审。' }, { name: '协作鼠 · 发布准备', next: '复核已交回。' }, { name: '讨论鼠 · 安装体验', next: '等她决定。' }], nextCursor: null };
    if (route.startsWith('/api/threads?')) return threadReads({ threads }, route);
    if (route === '/api/asks') return { asks: [{ id: 'ask', thread: '安装体验', state: 'open', text: '你希望第一版直接安装，还是先保留本地试用？' }] };
    if (route === '/api/meetings') return { meetings: [] };
    if (route === '/api/main-agent') return { workspace: 'plan', window: 'owner' };
    throw Error('未配置的合成接口：' + route);
  };
  return { api, calls };
}
