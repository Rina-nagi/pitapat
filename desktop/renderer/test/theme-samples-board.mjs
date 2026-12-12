// 界面对齐第四段样张：看板、文档阅读、家里群换字换色前后的对照截图。
// 内容全是编出来的样张数据（⛔ 真聊天/真项目）。用法：
//   node theme-samples-board.mjs ABS_REPO ABS_OUTPUT before|after
// 截图来自真组件 + 真 CSS（esbuild 打 ui 包，Electron 离屏渲染），不另画 HTML。
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: theme-samples-board.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'board-samples-'));
mkdirSync(output, { recursive: true });

// ---- 样张数据（编造，不碰真数据） ----
const now = Date.now(), iso = ms => new Date(ms).toISOString();
const projects = [
  { id: 'shell-atelier', name: '壳子工坊', prefix: 'SA', repos: [], archived: false },
  { id: 'garden-notes', name: '蘑菇图鉴', prefix: 'MG', repos: [], archived: false },
];
const threads = [
  { name: '样张 · 界面对齐与阅读密度', project: 'shell-atelier', kind: 'main', status: 'building', holder: '示例鼠 · 甲', next: '检查窄窗的阅读顺序', progress: { done: 3, total: 5, current_idx: 4 } },
  { name: '样张 · 夜间探索与道具经济', project: 'shell-atelier', kind: 'main', status: 'building', holder: '示例鼠 · 乙', blocked_by: '等示例接口返回夜间地图', next: '核对道具表', progress: { done: 0, total: 5, current_idx: 1 } },
  { name: '样张 · 鼠鼠表情符号讨论', project: 'shell-atelier', kind: 'main', status: 'discussing', holder: '', next: '先画两种表情，文字标签再定', progress: { done: 0, total: 0 } },
  { name: '样张 · 图鉴第一季', project: 'garden-notes', kind: 'main', status: 'done', holder: '示例鼠 · 丙', progress: { done: 4, total: 4, current_idx: null } },
  { name: '样张 · 画册封面', project: 'shell-atelier', kind: 'main', status: 'building', holder: '示例鼠 · 丙', next: '检查封面', progress: { done: 2, total: 2, current_idx: null } },
];
const mapRow = ({ name, status, holder, progress }) => ({ name, status, holder, progress });
const maps = {
  'shell-atelier': {
    progress: { done: 5, total: 11 },
    items: [
      { id: 1, text: '界面与阅读', done: false, children: [
        { id: 11, text: '字阶与颜色对齐', done: false, threads: [threads[0], threads[1], threads[4]].map(mapRow), children: [
          { id: 111, text: '对话页（已换完）', done: true, threads: [] },
          { id: 112, text: '看板、文档、家里群', done: false, threads: [] },
        ] },
        { id: 12, text: '通用控件收成一种', done: false, threads: [] },
      ] },
      { id: 2, text: '核心体验', done: true, children: [
        { id: 21, text: '登录与设备', done: true, threads: [] },
      ] },
    ],
  },
  'garden-notes': { progress: { done: 4, total: 4 }, items: [
    { id: 3, text: '第一季内容', done: true, children: [ { id: 31, text: '蘑菇图鉴条目', done: true, threads: [mapRow(threads[3])] } ] },
  ] },
};
const threadDetail = {
  ...threads[0], map_item: 11, design_doc: '~/样张工坊/设计/很长的阅读密度与看板方案说明书.md',
  settled: '先保留完整的计划文字，窄窗里自然折行。', discussion_log_count: 3,
  goal: '把壳子的字和颜色统一成白底深字、读得清的那一套；每段先给她看样张再合。（样张内容）',
  next: '样张：看板、文档、家里群换上新值，截 1440 / 1100 / 390 三档给她挑。',
  progress: threads[0].progress,
  plan: [
    { idx: 1, text: '对话页换上新字和颜色', done: true, order_id: 'SA-049' },
    { idx: 2, text: '确认卡换新样子', done: true, order_id: 'SA-050' },
    { idx: 3, text: '量过窄窗里的长计划文字和状态', done: true, order_id: '' },
    { idx: 4, text: '看板、文档阅读、家里群换上新值', done: false, order_id: 'SA-051' },
    { idx: 5, text: '通用控件收成一种', done: false, order_id: '' },
  ],
  orders: [
    { id: 'SA-049', title: '对话页换上新字和颜色', status: 'closed' },
    { id: 'SA-050', title: '确认卡换新样子', status: 'closed' },
    { id: 'SA-051', title: '看板、文档阅读、家里群换上新值', status: 'in_progress' },
  ],
  branches: [{ name: '样张 · 分支 · 界面对齐副窗', holder: '示例鼠 · 甲', status: 'building' }],
  asks: [{ id: 'ask-1', text: '窄窗的时候侧栏页签要不要跟着缩？', asked_by: 'sample-b', asked_at: iso(now - 3600e3 * 5), state: 'open' }],
};
const discussionLog = [
  { at: '2026-11-01 12:40:00', who: '示例鼠 · 甲', what: '先定主次：计划文字放左边，单号和状态放右边。' },
  { date: '2026-11-01', who: '示例鼠 · 乙', what: '长方案路径自然折行，不缩小字号。' },
  { at: '2026-11-01 13:10:00', who: '示例鼠 · 丙', what: '讨论结论保留在卡片，施工时随手能翻。' },
];
const discussionDetail = { ...threads[2], goal: '先确定能在窄窗看清的表情，再补文字标签。', settled: '', discussion_log_count: 0, log: discussionLog, plan: [], orders: [], branches: [], asks: [] };
const details = { [threads[0].name]: threadDetail, [threads[2].name]: discussionDetail };
const asks = [
  { id: 'ask-1', text: '窄窗的时候侧栏页签要不要跟着缩，还是保持现在这套宽度不动？', asked_by: 'sample-b', asked_at: iso(now - 3600e3 * 5), project: 'shell-atelier', thread: threads[0].name, state: 'open' },
  { id: 'ask-2', text: '文档正文的行距用 24 还是 26？', asked_by: 'sample-a', asked_at: iso(now - 3600e3 * 26), project: 'shell-atelier', thread: threads[0].name, state: 'replied', reply: { to: 'sample-a', cc: [], text: '先用 24，样张里两档都截给你看过了。' } },
  { id: 'ask-3', text: '图鉴第一季的条目要不要加栖息地一栏？', asked_by: 'sample-c', asked_at: iso(now - 3600e3 * 50), project: 'garden-notes', thread: threads[3].name, state: 'open' },
];
const recipients = [
  { id: 'sample-a', name: '示例鼠 · 甲' }, { id: 'sample-b', name: '示例鼠 · 乙' }, { id: 'sample-c', name: '示例鼠 · 丙' },
];
const privateThreads = [
  { name: '样张 · 纸船/试航', owner: 'sample-a', status: 'doing', goal: '收好纸船的航行笔记', next: '记录风向' },
  { name: '样张 · 星图', owner: 'sample-b', status: 'idea', goal: '画一张想象中的星图', next: '挑三颗星星' },
  { name: '样张 · 种子', owner: 'sample-c', status: 'done', goal: '把种子装进小信封', next: '' },
];
const watches = [
  { id: 1, owner: 'sample-a', thread: privateThreads[0].name, waiting_for: '等风小一点再看看纸船。'.repeat(20).slice(0, 200), fire_at: '2030-11-02T01:00:00.000Z', state: 'active', ended_at: null, ended_why: null, pending: false },
  { id: 2, owner: 'sample-b', thread: '样张 · 雨声', waiting_for: '窗口空下来时记录一段雨声', fire_at: '2030-11-01T01:00:00.000Z', state: 'firing', ended_at: null, ended_why: null, pending: true },
  { id: 3, owner: 'sample-c', thread: '样张 · 钟声', waiting_for: '收好今天的笔记', fire_at: '2026-10-30T01:00:00.000Z', state: 'done', ended_at: '2026-10-30T01:00:01.000Z', ended_why: 'fired', pending: false },
  { id: 4, owner: 'sample-a', thread: '样张 · 月亮', waiting_for: '看看窗外', fire_at: '2030-11-02T01:00:00.000Z', state: 'stopped', ended_at: '2026-10-29T01:00:00.000Z', ended_why: 'unwatched', pending: false },
  { id: 5, owner: 'sample-c', thread: privateThreads[2].name, waiting_for: '装好信封', fire_at: '2030-11-02T01:00:00.000Z', state: 'stopped', ended_at: '2026-10-28T01:00:00.000Z', ended_why: 'thread_done', pending: false },
];
const markdown = `# 样张 · 界面对齐说明书\n\n这是一份编出来的长文档，专门用来看 Markdown 在新字阶下读不读得顺。\n\n## 为什么要对齐\n\n字只有八个角色，颜色只从一份主题里取。列表跟着正文走：\n\n- 标题三级各有映射，不压成一种\n- 表格跟正文同字号，行内代码如 \`--font-document\` 也跟上\n- 长代码块横着滚，不缩成小字\n\n### 一条更细的说明\n\n窄窗口里正文不跟着变小；放不下就折行。\n\n| 角色 | 桌面 | 手机 |\n| --- | --- | --- |\n| 辅助 | 12 / 18 | 12 / 18 |\n| 正文 | 14 / 22 | 16 / 26 |\n| 文档 | 15 / 24 | 16 / 26 |\n\n\`\`\`js\n// 一段故意写得特别长的代码，长到必须横向滚动才能看完，用来验证代码块不缩字、不被裁掉 const palette = { ink: '#2c2c2a', surface: '#ffffff', accent: '#756271' };\nconsole.log(palette);\n\`\`\`\n\n\`\`\`mermaid\ngraph LR\n  A[主题值一份] --> B[对话页]\n  A --> C[看板]\n  A --> D[文档与家里群]\n\`\`\`\n\n> 引用块：规则是真相的碎片投影，字要让人愿意读完。`;
const homeMessages = [
  { id: 'm1', sender: 'sample-b', displayName: '示例鼠 · 乙', time: iso(now - 3600e3 * 2), timeSource: 'home', system: false, attachments: [], content: '样张出来了，看板那几页白底深字，你先看 1440 那张。' },
  { id: 'm2', sender: 'sample-a', displayName: '示例鼠 · 甲', time: iso(now - 3600e3 * 1.5), timeSource: 'home', system: false, attachments: [{ url: 'sample-attachment-1', name: '阅读密度对照.png' }], content: '带附件的一条：这是两档阅读密度的对照图，点开能看大图。' },
  { id: 'm3', sender: 'sample-owner', displayName: '示例主 · 奈（样张）', time: iso(now - 3600e3), timeSource: 'home', system: false, attachments: [], content: '好呀，我一会儿看。' },
  { id: 'm4', sender: 'sample-c', displayName: '示例鼠 · 丙', time: iso(now - 1800e3), timeSource: 'home', system: false, attachments: [], content: '这条专门写得很长，用来验证长消息在家里群这一页怎么折行、跟时间那一行怎么对齐。'.repeat(6) },
  { id: 'm5', sender: 'sample-b', displayName: '示例鼠 · 乙', time: iso(now - 600e3), timeSource: 'home', system: false, attachments: [], content: '收到，那我先把窄窗的样张补一张。' },
];
const homeOutbox = [{ id: 'o1', clientMessageId: 'o1', sender: 'me', displayName: '你', time: iso(now - 120e3), timeSource: 'local', system: false, attachments: [], content: '辛苦，看完跟我说哪档顺眼。', delivery: 'sending' }];

const crewFixture = {
  agents: { sample: { displayName: '示例助手 · 阅读样张', transport: 'local', runner: 'pi', provider: 'openai-codex', model: 'gpt-5', state: 'busy', launchReady: true } },
  workspaces: [{ id: 'desk', displayName: '小桌子 · Workspace', windows: ['sample'], workDir: '/sample' }],
  group: [], orders: [], quotas: {}, sessions: {}, avatars: { sample: './assets/dashboard-mascot.png' },
  profile: { name: '阅读样张', avatar: './assets/dashboard-mascot.png' },
  transport: 'ready', projectsReady: true, agentsReady: true, ordersReady: true, approvalStream: 'sample', notice: '',
  rooms: {}, meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, projectRevision: 1,
  sideWindows: [], sideWindowQueued: [], sideWindowWorkspaces: [],
};
const homeFixture = { enabled: true, connected: true, name: '示例施工队（样张）', unread: 2, draft: '', messages: homeMessages, outbox: homeOutbox, members: ['示例鼠 · 甲', '示例鼠 · 乙', '示例鼠 · 丙'], setDraft() {}, send() {}, retry() {} };

// api 桩：按路径回样张数据
const stubFetch = `(url, options) => {
  const u = new URL(url), p = u.pathname;
  const json = (data, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  if (p === '/api/meetings') return json({ meetings: [] });
  if (p === '/healthz') return json({ ok: true });
  if (p === '/api/projects/candidates') return json({ error: 'readonly' }, 409);
  if (p === '/api/projects') return json(${JSON.stringify(projects)});
  const sampleCase = new URLSearchParams(location.search).get('sample') || '';
  const read = data => json(threadReads(data, p + u.search));
  if (p === '/api/threads' && u.searchParams.get('space') === 'private') {
    if (sampleCase === 'private-error' || sampleCase === 'watch-private-error') return json({ error: 'sample read failed' }, 500);
    if (sampleCase === 'private-offline') return json({ error: '家里连不上' }, 503);
    if (sampleCase === 'private-loading') return new Promise(() => {});
    return read(sampleCase === 'private-empty' ? { ...sampleReads, threads: sampleReads.threads.filter(thread => thread.space !== 'private') } : sampleReads);
  }
  if (p === '/api/thread-watches') {
    if (sampleCase === 'watch-error') return json({ error: 'sample read failed' }, 500);
    if (sampleCase === 'watch-loading') return new Promise(() => {});
    return read(sampleCase === 'watch-empty' ? { ...sampleReads, watches: [] } : sampleReads);
  }
  if (p.startsWith('/api/thread-watches/') && options?.method === 'DELETE') return json({ error: 'sample stop failed' }, 500);
  if (p === '/api/threads' || p.startsWith('/api/maps/')) return read(sampleReads);
  if (p === '/api/asks/recipients') return json({ recipients: ${JSON.stringify(recipients)} });
  if (p === '/api/asks') return json({ asks: ${JSON.stringify(asks)} });
  if (p.startsWith('/api/threads/')) {
    if (u.searchParams.get('discussion') === '1') return globalThis.sampleDiscussionFailure ? json({ error: '样张：讨论期读失败' }, 503) : json({ discussion_log: ${JSON.stringify(discussionLog)} });
    return json(${JSON.stringify(details)}[decodeURIComponent(p.split('/').pop())] || { name: '样张 · 不存在的线', status: '', plan: [], orders: [], branches: [], asks: [], progress: { done: 0, total: 0 } });
  }
  if (p === '/api/main-agent') return json({ workspace: null, window: null, problem: 'missing' });
  if (p === '/api/files/locations') return json({ locations: [{ id: 'projects', name: '项目' }, { id: 'bench', name: '工位文件夹' }] });
  if (p === '/api/files/directory') {
    const location = u.searchParams.get('location'), dir = u.searchParams.get('path') || '';
    if (location === 'projects' && !dir) return json({ entries: [{ name: '壳子工坊', kind: 'directory' }, { name: '蘑菇图鉴', kind: 'directory' }] });
    if (location === 'projects') return json({ entries: [{ name: 'feature-map.md', kind: 'file', size: ${String(markdown.length)} }, { name: '架构图.md', kind: 'file', size: 1024 }] });
    return json({ entries: [{ name: '笔记.md', kind: 'file', size: 512 }, { name: '素材', kind: 'directory' }] });
  }
  if (p === '/api/project-tree/projects') return json({ projects: [{ id: 'shell-atelier', name: '壳子工坊', hasFeatureMap: true, modifiedAt: ${JSON.stringify(iso(now - 7200e3))} }, { id: 'garden-notes', name: '蘑菇图鉴', hasFeatureMap: false, modifiedAt: ${JSON.stringify(iso(now - 86400e3))} }] });
  const docMatch = p.match(/^\\/api\\/project-tree\\/projects\\/([^/]+)\\/documents\\/([^/]+)$/);
  if (docMatch) return json({ document: { name: decodeURIComponent(docMatch[2]), markdown: ${JSON.stringify(markdown)}, contentHash: 'sample-hash', confirmation: { state: 'unconfirmed' } } });
  if (p === '/api/files/file') return json({ name: '笔记.md', content: '# 样张笔记\\n\\n工位里的普通文件。', size: 512 });
  return json({ error: 'not found' }, 404);
}`;

const crewModule = `const crew=${JSON.stringify(crewFixture)};for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','answerApproval','abort','saveSettings','refreshSideWindows','answerMeeting','resumeSideWindow'])crew[name]=()=>{};crew.listCommands=async()=>[];crew.loadAttachment=async()=>new Blob();crew.loadSessions=async()=>{};crew.archive=async()=>{};export default()=>crew;`;
const homeModule = `const home=${JSON.stringify({ ...homeFixture, setDraft: undefined, send: undefined, retry: undefined })};home.setDraft=()=>{};home.send=()=>{};home.retry=()=>{};export default()=>home;`;
const deviceClientModule = `
import { createDeviceClient as realCreateDeviceClient } from ${JSON.stringify(path.join(renderer, 'src/deviceClient.js'))};
import { threadReads } from ${JSON.stringify(path.join(renderer, 'test/thread-reads-fake.mjs'))};
const sampleReads = ${JSON.stringify({ threads: [...threads, ...privateThreads.map(thread => ({ ...thread, space: 'private' }))], maps, watches })};
const stubFetch = ${stubFetch};
export const createDeviceClient = (source, id) => realCreateDeviceClient(
  { ...source, kind: undefined, connection: async () => ({ baseUrl: 'http://127.0.0.1:9', token: 'sample-token' }) },
  id, (url, options) => stubFetch(url, options));
`;

for (const platform of ['desktop', 'mobile']) {
  const dir = path.join(scene, platform); mkdirSync(dir);
  await build({
    entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')],
    bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
    loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'sample-fixtures', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
      builder.onResolve({ filter: /^\.\.?\/(src\/)?deviceClient\.js$/ }, args => args.namespace === 'fixture' ? null : ({ path: 'client', namespace: 'fixture' }));
      if (platform === 'desktop') builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
      else {
        builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      }
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
        crew: crewModule, home: homeModule, client: deviceClientModule,
        source: `const devices=[{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:['login']}];const bridge={onOpenVoiceSettings:()=>()=>{},startLogin(){},importConversation(){},navigateBrowser(){}};export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};`,
        web: 'const session={phase:"connected",revision:1};const devices=[{id:"home",kind:"web",name:"样张设备",state:"ready",enabled:true,capabilities:[]}];const bridge={onOpenVoiceSettings:()=>()=>{},startLogin(){},importConversation(){},navigateBrowser(){}};const source={kind:"web",devices:()=>devices,offers:()=>[],localBridge:()=>bridge,session:()=>session,subscribe:()=>()=>{},start(){},retry(){}};export const createWebDeviceSource=()=>source;',
      }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
    } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
}

const run = async function () {
  const { app, BrowserWindow } = require('electron'), fs = require('node:fs'), path = require('node:path');
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  if (paths.home !== home || paths.userData !== userData || !paths.home.startsWith(scene + path.sep)) throw Error('isolation failed');
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, views: [], computed: {}, fontMeasurements: {}, errors: [] };
  app.on('window-all-closed', () => {});
  await app.whenReady();
  let failed = false;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const win = new BrowserWindow({ show: false, width: 1440, height: 1300, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    const js = code => win.webContents.executeJavaScript(code, true);
    win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push(event.message); });
    const waitFor = async selector => {
      for (let i = 0; i < 200 && !await js(`!!document.querySelector(${JSON.stringify(selector)})`); i++) await delay(25);
      if (!await js(`!!document.querySelector(${JSON.stringify(selector)})`)) throw Error('not mounted: ' + selector + ' — ' + (await js('document.body.innerText')).slice(0, 300));
    };
    const clickText = async (selector, text) => {
      const ok = await js(`(()=>{const node=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.includes(${JSON.stringify(text)}));if(!node)return false;node.click();return true})()`);
      if (!ok) throw Error('click target missing: ' + selector + ' × ' + text);
      await delay(200);
    };
    const clickAria = async label => {
      const ok = await js(`(()=>{const node=[...document.querySelectorAll('button')].find(n=>(n.getAttribute('aria-label')||'').includes(${JSON.stringify(label)}));if(!node)return false;node.click();return true})()`);
      if (!ok) throw Error('click aria target missing: ' + label);
      await delay(200);
    };
    const openFormattedSample = async () => {
      await clickText('.file-tile.file', 'feature-map.md'); await waitFor('.file-preview-mode');
      await js('document.querySelector(".file-preview-mode[aria-pressed=true]")?.click()');
    };
    const shot = async name => {
      const fit = await js(`(()=>{const selectors=['.thread-head','.thread-head .fact-list','.discussion-card','.thread-log-line','.order-plan li','.active-thread-card'];return selectors.flatMap(s=>[...document.querySelectorAll(s)].map(n=>({selector:s,width:n.clientWidth,scroll:n.scrollWidth}))).filter(n=>n.width && n.scroll>n.width+1)})()`);
      if (fit.length) throw Error('board content overflow: ' + JSON.stringify(fit));
      report.fontMeasurements[name] = await js(`(${measureFonts.toString()})()`);
      fs.writeFileSync(path.join(output, `${label}-${name}.png`), (await win.webContents.capturePage()).toPNG());
      report.views.push(name);
    };
    const computed = async (name, selectors) => {
      report.computed[name] = await js(`(()=>Object.fromEntries(${JSON.stringify(selectors)}.map(s=>{const n=document.querySelector(s);if(!n)return[s,null];const c=getComputedStyle(n);return[s,{fontSize:c.fontSize,lineHeight:c.lineHeight,color:c.color,background:c.backgroundColor}]})))()`);
    };
    const flow = async tag => {
      // Dashboard
      await waitFor('.dashboard-card');
      await js('document.fonts.ready'); await delay(120);
      await shot(`${tag}-dashboard`);
      // 看板：项目层
      await clickText('.dashboard-card', '项目与线程'); await waitFor('.project-grid .project-card'); await delay(250);
      await shot(`${tag}-board-projects`);
      await computed(`${tag}-board-projects`, ['.project-card h3', '.metric strong', '.board-top > strong', '.project-metrics small']);
      if (await js(`!!document.querySelector('.inspector-board-tabs')`)) {
        await clickText('.inspector-board-tabs button', '施工中'); await waitFor('.active-thread-card');
        await shot(`${tag}-inspector-states`);
      }
      // 地图逐层点开；没挂地图的讨论线从「其他」入口进。
      await js(`document.querySelector('.project-grid .project-card .project-card-open').click()`); await waitFor('.map-layout'); await delay(250);
      await clickText('.map-item-head', '界面与阅读');
      await clickText('.map-item-head', '字阶与颜色对齐'); await waitFor('.map-panel .line-list .line-row'); await delay(250);
      await shot(`${tag}-board-map`);
      await computed(`${tag}-board-map`, ['.map-item-head small', '.line-row-name strong', '.line-row-plan']);
      // 讨论页和施工页
      await clickText('.map-views button', '其他');
      await clickText('.map-panel .line-row', '鼠鼠表情符号讨论'); await waitFor('.idea-detail');
      await shot(`${tag}-board-discussion`);
      await clickText('.board-crumbs .crumb-link', '壳子工坊'); await waitFor('.map-layout');
      await clickText('.map-item-head', '界面与阅读');
      await clickText('.map-item-head', '字阶与颜色对齐'); await waitFor('.map-panel .line-list .line-row');
      await clickText('.map-panel .line-row', '界面对齐与阅读密度'); await waitFor('.thread-grid'); await delay(250);
      await shot(`${tag}-board-thread`);
      await clickText('.discussion-head', '讨论期'); await waitFor('.discussion-body .thread-log-line');
      await shot(`${tag}-discussion-open`);
      await js('globalThis.sampleDiscussionFailure=true');
      await clickText('.board-crumbs .crumb-link', '壳子工坊'); await waitFor('.map-layout');
      await clickText('.map-item-head', '界面与阅读');
      await clickText('.map-item-head', '字阶与颜色对齐'); await waitFor('.map-panel .line-list .line-row');
      await clickText('.map-panel .line-row', '界面对齐与阅读密度'); await waitFor('.discussion-head');
      await clickText('.discussion-head', '讨论期'); await waitFor('.discussion-retry');
      await shot(`${tag}-discussion-failed`);
      await js('globalThis.sampleDiscussionFailure=false');
      await clickText('.discussion-retry', '点一下再试'); await waitFor('.discussion-body .thread-log-line');
      // 待拍板
      await clickText('.board-nav button', '项目'); await waitFor('.metric');
      await clickText('.metric', '待拍板'); await waitFor('.pending-table'); await delay(200);
      await shot(`${tag}-board-pending`);
      await computed(`${tag}-board-pending`, ['.pending-main strong', '.pending-main span', '.section-head h2']);
      // 文件页
      await js(`document.querySelector('.header-actions button[aria-label="返回"]').click()`); await waitFor('.dashboard-card');
      await clickText('.dashboard-card', '文件'); await waitFor('.file-grid'); await delay(200);
      await shot(`${tag}-files-root`);
      await clickText('.file-tile', '项目'); await waitFor('.file-tile.directory'); await delay(200);
      await clickText('.file-tile.directory', '壳子工坊'); await waitFor('.file-tile.file'); await delay(200);
      await shot(`${tag}-files-project`);
      await openFormattedSample(); await waitFor('.document-markdown pre'); await delay(400);
      await shot(`${tag}-document`);
      await computed(`${tag}-document`, ['.document-markdown', '.document-markdown h1', '.document-markdown h2', '.document-markdown pre', '.files-page']);
      // 家里群
      await clickText('.tabs button', 'group'); await delay(150);
      await clickText('.sidebar .session', '示例施工队'); await waitFor('.home-message'); await delay(250);
      await js(`document.querySelector('.home-messages').scrollTop=0`); await delay(100);
      await shot(`${tag}-home-group`);
      await computed(`${tag}-home`, ['.home-message-text', '.home-message-meta time', '.home-group-heading h2', '.home-avatar']);
    };
    // 桌面 1440
    await win.loadFile(path.join(scene, 'desktop', 'index.html'));
    await flow('desktop-1440');
    // 桌面 1100 开检查器：中栏留不下 560，左栏按三栏规则自动收
    win.setContentSize(1100, 1300);
    await win.webContents.session.clearStorageData();
    await win.loadFile(path.join(scene, 'desktop', 'index.html'));
    await waitFor('.dashboard-card');
    await js(`document.querySelector('.inspector-toggle').click()`); await delay(200);
    const layout = await js(`(()=>{const d=document.querySelector('.desktop');return {width:innerWidth,sidebar:document.querySelector('.sidebar').getBoundingClientRect().width,inspector:document.querySelector('.right-inspector').getBoundingClientRect().width,hidden:d.classList.contains('sidebar-hidden')}})()`);
    if (layout.width !== 1100 || layout.inspector <= 0 || !layout.hidden) throw Error('1100 with the order panel should fold the left column: ' + JSON.stringify(layout));
    report.layout1100 = layout;
    await clickText('.inspector-tabs button', 'Threads'); await waitFor('.inspector-board-tabs');
    await flow('desktop-1100-inspector');
    // 手机 390
    win.setContentSize(390, 844);
    await win.webContents.session.clearStorageData();
    await win.loadFile(path.join(scene, 'mobile', 'index.html'));
    await waitFor('.mobile-nav');
    await js('document.fonts.ready'); await delay(150);
    await shot('mobile-390-home-header');
    // Dashboard
    await clickAria('Dashboard'); await waitFor('.mobile-dashboard-links button'); await delay(200);
    await shot('mobile-390-dashboard');
    // 文件
    await clickText('.mobile-dashboard-links button', '文件'); await waitFor('.file-grid, .files-page'); await delay(250);
    await shot('mobile-390-files');
    // 文档：项目 → 壳子工坊 → feature-map.md
    await clickText('.file-tile', '项目'); await waitFor('.file-tile.directory'); await delay(200);
    await clickText('.file-tile.directory', '壳子工坊'); await waitFor('.file-tile.file'); await delay(200);
    await openFormattedSample(); await waitFor('.document-markdown'); await delay(400);
    await shot('mobile-390-document');
    await computed('mobile-390-document', ['.document-markdown', '.document-markdown pre', '.mobile-shell .files-page']);
    // 家里群：一路返回到底部导航露出来 → 群 → 施工队
    const moving = `!!document.querySelector('.mnav-under, .mobile-shell.files-leaving')`;
    const screen = `JSON.stringify([document.querySelector('.mnav-current .mobile-header')?.textContent, !!document.querySelector('.mobile-file-page')])`;
    for (let i = 0; i < 5 && !await js(`!!document.querySelector('.mnav-current .mobile-nav')`); i++) {
      const before = await js(screen);
      await clickAria('返回');
      for (let j = 0; await js(screen) === before || await js(moving); j++) {
        if (j === 400) throw Error('返回没落地：' + before + ' → ' + await js(screen) + '，转场或文件页退场还在：' + await js(moving));
        await delay(25);
      }
    }
    await waitFor('.mnav-current .mobile-nav');
    await clickText('.mnav-current .mobile-nav button', 'group'); await delay(200);
    await shot('mobile-390-groups');
    await clickText('.mobile-group-row', '示例施工队'); await waitFor('.home-message'); await delay(250);
    await js(`document.querySelector('.home-messages') && (document.querySelector('.home-messages').scrollTop=0)`); await delay(100);
    await shot('mobile-390-home-group');
    await computed('mobile-390-home', ['.home-message-text', '.home-message-meta time', '.home-avatar']);
    fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ complete: true, views: report.views, errors: report.errors }));
  } catch (error) {
    fs.writeFileSync(path.join(output, `${label}-failure.json`), JSON.stringify({ error: error.stack, report }, null, 2));
    console.error(error); failed = true;
  } finally { app.exit(failed ? 1 : 0); }
};
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `const scene=${JSON.stringify(scene)},output=${JSON.stringify(output)},label=${JSON.stringify(label)};const measureFonts=${require('./font-sample-measurement.cjs').toString()};(${run.toString()})()`);
try {
const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 180000 });
console.log(result.stdout); console.error(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) throw Error(`sample runner failed: ${result.status}`);
const runPrivateWatch = async function () {
  const { app, BrowserWindow } = require('electron'), fs = require('node:fs'), path = require('node:path');
  const home = path.join(storage, 'home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  if (app.getPath('home') !== home || app.getPath('userData') !== userData) throw Error('sample isolation failed');
  await app.whenReady();
  const report = { sampleCase, home, userData, errors: [] };
  let failed = false;
  try {
    const win = new BrowserWindow({ show: false, useContentSize: true, width: 1100, height: 1900, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push(event.message); });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async condition => {
      for (let i = 0; i < 200; i++) { if (await js(condition)) return; await new Promise(resolve => setTimeout(resolve, 25)); }
      throw Error('sample not ready: ' + condition);
    };
    const click = async (selector, text) => {
      const clicked = await js(`(() => { const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.includes(${JSON.stringify(text)})); if (!node) return false; node.click(); return true; })()`);
      if (!clicked) throw Error('sample button missing: ' + text);
    };
    await win.loadFile(path.join(scene, 'desktop/index.html'), { query: { sample: sampleCase } });
    await wait(`!!document.querySelector('.dashboard-card')`);
    await js(`document.querySelector('.inspector-toggle').click()`);
    await click('.dashboard-card', '项目与线程');
    await wait(`!!document.querySelector('.board-nav')`);
    await click('.board-nav button', sampleCase.startsWith('private') ? '私有线' : '盯梢');
    const expected = {
      'private': '纸船/试航', 'watch': '线做完了', 'private-empty': '还没有私有线', 'watch-empty': '还没有盯梢',
      'private-error': '私有线读不到', 'watch-error': '盯梢列表读不到', 'private-offline': '家里连不上',
      'private-loading': '正在读取私有线', 'watch-loading': '正在读取盯梢', 'watch-private-error': '线做完了', 'watch-stop-failure': '线做完了',
    }[sampleCase];
    await wait(`document.querySelector('.private-watch-page')?.textContent.includes(${JSON.stringify(expected)})`);
    if (sampleCase === 'watch-stop-failure') {
      await js(`document.querySelector('.watch-row button').click()`);
      await wait(`document.querySelector('.watch-row')?.textContent.includes('停不掉，等下再试')`);
    }
    await js('document.fonts.ready');
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await new Promise(resolve => setTimeout(resolve, 250));
    report.layout = await js(`(() => {
      const page = document.querySelector('.private-watch-page'), rect = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right }; };
      return { viewport: innerWidth, page: rect(page), sidebar: rect(document.querySelector('.sidebar')), inspector: rect(document.querySelector('.right-inspector')), overflow: page.scrollWidth > page.clientWidth, navigation: [...document.querySelectorAll('.board-nav button')].map(rect), rows: [...page.querySelectorAll('.watch-row,.private-row')].map(rect), text: page.textContent };
    })()`);
    if (report.layout.viewport !== 1100 || report.layout.overflow || !report.layout.sidebar.width || !report.layout.inspector.width) throw Error('sample layout failed');
    for (const rect of [...report.layout.navigation, ...report.layout.rows]) {
      if (rect.x < report.layout.page.x - 1 || rect.right > report.layout.page.right + 1) throw Error('sample row/navigation overflow');
    }
    if (report.errors.length) throw Error('sample console errors: ' + report.errors.join(' | '));
    fs.writeFileSync(path.join(output, `${label}-desktop-1100-${sampleCase}.png`), (await win.webContents.capturePage()).toPNG());
    console.log(JSON.stringify({ sampleCase, complete: true, errors: report.errors }));
  } catch (error) { report.error = error.stack; console.error(error); failed = true; }
  finally { fs.writeFileSync(path.join(output, `${label}-${sampleCase}.json`), JSON.stringify(report, null, 2)); app.exit(failed ? 1 : 0); }
};
for (const sampleCase of ['private', 'watch', 'private-empty', 'watch-empty', 'private-error', 'watch-error', 'private-offline', 'watch-stop-failure', 'watch-private-error', 'private-loading', 'watch-loading']) {
  const storage = mkdtempSync(path.join(tmpdir(), 'private-watch-sample-'));
  try {
    const driver = path.join(storage, 'driver.cjs');
    writeFileSync(driver, `const scene=${JSON.stringify(scene)},output=${JSON.stringify(output)},label=${JSON.stringify(label)},storage=${JSON.stringify(storage)},sampleCase=${JSON.stringify(sampleCase)};(${runPrivateWatch.toString()})()`);
    const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 30000 });
    console.log(result.stdout); console.error(result.stderr);
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(`private/watch sample failed: ${sampleCase}`);
  } finally { rmSync(storage, { recursive: true, force: true }); }
}
} finally {
  rmSync(scene, { recursive: true, force: true });
  console.log(`Scene removed: ${scene}`);
}
