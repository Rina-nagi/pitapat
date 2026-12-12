// 界面对齐第七段样张：终端看板换字换色前后的对照截图。
// 内容全是编出来的样张数据（⛔ 真聊天/真项目）。用法：
//   node theme-samples-terminal.mjs ABS_REPO ABS_OUTPUT before|after
// 截图来自真组件 + 真 CSS（esbuild 打 ui 包，Electron 离屏渲染），不另画 HTML。
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: theme-samples-terminal.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou358-samples-'));
mkdirSync(output, { recursive: true });

// ---- 样张数据（编造，不碰真数据） ----
const now = Date.now(), iso = ms => new Date(ms).toISOString();
const longTestOutput = [
  'ℹ tests 1389', 'ℹ suites 412', 'ℹ pass 1389', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 41208.4',
].join('\n');
const boardMessages = [
  { id: 'm-u1', role: 'user', text: '把终端看板的字和颜色接到主题上', date: iso(now - 300e3), phase: 'done' },
  { id: 'm-a1', role: 'assistant', text: '好，先看现在写死了哪些。', date: iso(now - 290e3), phase: 'done', turn: { id: 't-1', startedAt: iso(now - 295e3), durationMs: 47000, items: [
    { type: 'thought', id: 'i-th', text: '先读 terminal-board.css 和 terminalView.js，看八个色和十六个 ANSI 色各写死在哪。', status: 'done', startedAt: iso(now - 294e3), durationMs: 9000 },
    { type: 'tool', id: 'i-r1', name: 'Read', input: { path: '/sample/work/src/terminal-board.css' }, output: '.terminal-board { --board-fg: #474347; … }', status: 'done', startedAt: iso(now - 293e3), durationMs: 800 },
    { type: 'tool', id: 'i-b1', name: 'Bash', input: { command: 'npm --prefix desktop run test:renderer' }, output: longTestOutput, status: 'done', startedAt: iso(now - 292e3), durationMs: 31200 },
    { type: 'tool', id: 'i-b2', name: 'Bash', input: { command: 'npm --prefix desktop run build' }, output: 'Error: Cannot find module \'linkedom\'', status: 'error', startedAt: iso(now - 260e3), durationMs: 2100 },
    { type: 'flow', kind: 'retry', text: 'retry 1/8 · build failed: module not found' },
    { type: 'tool', id: 'i-b3', name: 'Bash', input: { command: 'npm --prefix desktop run build' }, output: '✓ built in 6.8s', status: 'done', startedAt: iso(now - 258e3), durationMs: 6900 },
  ] } },
  { id: 'm-g1', role: 'system', text: '收到一条群消息：示例鼠 · 乙：样张好了叫我看', delivery: 'group', date: iso(now - 60e3), phase: 'done' },
];

const crewFixture = {
  agents: { sample: { displayName: '示例助手 · 终端样张', transport: 'local', runner: 'pi', provider: 'openai-codex', model: 'gpt-5', state: 'idle', launchReady: true, workDir: '/sample/work', sessionId: 'a1b2c3d4e5f6' } },
  workspaces: [{ id: 'desk', displayName: '小桌子 · Workspace', windows: ['sample'], workDir: '/sample' }],
  group: [], orders: [], quotas: {}, sessions: {}, avatars: { sample: './assets/dashboard-mascot.png' },
  profile: { name: '终端样张', avatar: './assets/dashboard-mascot.png' },
  transport: 'ready', projectsReady: true, agentsReady: true, ordersReady: true, approvalStream: 'sample', notice: '',
  rooms: { sample: { disconnected: false, approvals: {}, messages: boardMessages, context: { tokens: 48200, window: 200000 }, localSessionId: 'a1b2c3d4e5f6' } },
  meetingUpdates: { connection: 0, ids: {} }, meetingRequests: [], meetingRequestsReady: true, projectRevision: 1,
  sideWindows: [], sideWindowQueued: [], sideWindowWorkspaces: [],
};
const homeFixture = { enabled: false, connected: false, name: '', unread: 0, draft: '', messages: [], outbox: [], members: [], setDraft() {}, send() {}, retry() {} };

// api 桩：样张流程走不到的路径一律 404/空
const stubFetch = `(url, options) => {
  const u = new URL(url), p = u.pathname;
  const json = (data, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  if (p === '/api/meetings') return json({ meetings: [] });
  if (p === '/healthz') return json({ ok: true });
  if (p === '/api/projects/candidates') return json({ error: 'readonly' }, 409);
  if (p === '/api/projects') return json([]);
  if (p === '/api/threads') return json([]);
  if (p === '/api/asks/recipients') return json({ recipients: [] });
  if (p === '/api/asks') return json({ asks: [] });
  return json({ error: 'not found' }, 404);
}`;

const crewModule = `const crew=${JSON.stringify(crewFixture)};for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','answerApproval','abort','saveSettings','refreshSideWindows','answerMeeting','resumeSideWindow','sendShell','abortShell'])crew[name]=()=>{};crew.listCommands=async()=>[];crew.loadAttachment=async()=>new Blob();crew.loadSessions=async()=>{};crew.archive=async()=>{};export default()=>crew;`;
const homeModule = `const home=${JSON.stringify({ ...homeFixture, setDraft: undefined, send: undefined, retry: undefined })};home.setDraft=()=>{};home.send=()=>{};home.retry=()=>{};export default()=>home;`;
const deviceClientModule = `
import { createDeviceClient as realCreateDeviceClient } from ${JSON.stringify(path.join(renderer, 'src/deviceClient.js'))};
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
  const report = { label, paths, views: [], computed: {}, fit: {}, errors: [] };
  app.on('window-all-closed', () => {});
  await app.whenReady();
  let failed = false;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const win = new BrowserWindow({ show: false, width: 1440, height: 1400, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    const js = code => win.webContents.executeJavaScript(code, true);
    // 构造的 width 不保证内容宽（显示器限宽会被压）；每个场景都 setContentSize 再读回真实 viewport 断言，不信场景名字
    report.viewport = {};
    const setSize = async (name, w, h) => {
      win.setContentSize(w, h);
      for (let i = 0; i < 80; i++) { if (await js('window.innerWidth') === w) break; await delay(50); }
      const actual = await js('({w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio})');
      if (actual.w !== w) throw Error(`${name}: viewport width ${actual.w} != ${w}`);
      report.viewport[name] = actual;
    };
    win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push(event.message); });
    const waitFor = async selector => {
      for (let i = 0; i < 200 && !await js(`!!document.querySelector(${JSON.stringify(selector)})`); i++) await delay(25);
      if (!await js(`!!document.querySelector(${JSON.stringify(selector)})`)) throw Error('not mounted: ' + selector + ' — ' + (await js('document.body.innerText')).slice(0, 300));
    };
    const shot = async name => fs.writeFileSync(path.join(output, `${label}-${name}.png`), (await win.webContents.capturePage()).toPNG());
    const computed = async (name, selectors) => {
      report.computed[name] = await js(`(()=>Object.fromEntries(${JSON.stringify(selectors)}.map(s=>{const n=document.querySelector(s);if(!n)return[s,null];const c=getComputedStyle(n);return[s,{fontSize:c.fontSize,lineHeight:c.lineHeight,fontFamily:c.fontFamily,color:c.color,background:c.backgroundColor,width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height,svgWidth:n.querySelector('svg')?.getBoundingClientRect().width,pressed:n.getAttribute('aria-pressed')}]})))()`);
    };
    const fit = async name => {
      report.fit[name] = await js(`(()=>{const stream=document.querySelector('.board-stream');if(!stream)return null;
        const rows=[...document.querySelectorAll('.board-line')].map(line=>{const mark=line.querySelector('.board-mark'),text=line.querySelector('span:last-child');if(!mark||!text)return null;const mr=mark.getBoundingClientRect(),tr=text.getBoundingClientRect();return {overlap:mr.right>tr.left+0.5};}).filter(Boolean);
        const more=document.querySelector('.board-more'),sr=stream.getBoundingClientRect(),moreRect=more?more.getBoundingClientRect():null;
        const field=document.querySelector('.board-composer textarea');
        return { lines:rows.length, overlaps:rows.filter(row=>row.overlap).length,
          streamOverflow:stream.scrollWidth-stream.clientWidth,
          moreInside:moreRect?(moreRect.right<=sr.right+1&&moreRect.left>=sr.left-1):null,
          placeholder:field?field.getAttribute('placeholder'):null };})()`);
    };
    const boardSelectors = ['.terminal-board', '.board-welcome strong', '.board-welcome p', '.board-line > span:last-child', '.board-status', '.board-composer textarea', '[aria-label="回到对话"]', '[aria-label="会话菜单"]', '.board-more', '.board-user', '.board-user .board-mark'];
    const openDesktopBoard = async () => {
      await waitFor('.window-row[data-window="sample"]');
      await js(`document.querySelector('.window-row[data-window="sample"]').click()`); await delay(250);
      await waitFor('[aria-label="切换到终端"]');
      await js(`document.querySelector('[aria-label="切换到终端"]').click()`); await delay(250);
      await waitFor('.terminal-board .board-welcome'); await delay(200);
    };
    const scrollTopShot = async name => {
      await js(`document.querySelector('.board-stream').scrollTop=0`); await delay(150);
      await shot(name);
      await js(`document.querySelector('.board-stream').scrollTop=document.querySelector('.board-stream').scrollHeight`); await delay(100);
    };
    // 桌面 1440（构造的 width 不保证内容宽：loadFile 后 setContentSize 再读回真实 viewport，不对就不拍）
    await win.loadFile(path.join(scene, 'desktop', 'index.html'));
    await setSize('desktop-1440', 1440, 1400);
    await openDesktopBoard();
    await shot('desktop-1440-board');
    await scrollTopShot('desktop-1440-board-top');
    await computed('desktop-1440', boardSelectors);
    await fit('desktop-1440');
    // 桌面 1100 + 检查器全开
    await setSize('desktop-1100-inspector', 1100, 1400);
    await js('localStorage.clear(); sessionStorage.clear()');
    await win.loadFile(path.join(scene, 'desktop', 'index.html'));
    await waitFor('.inspector-toggle');
    await js(`document.querySelector('.inspector-toggle').click()`); await delay(200);
    await openDesktopBoard();
    await shot('desktop-1100-inspector-board');
    await scrollTopShot('desktop-1100-inspector-board-top');
    await computed('desktop-1100-inspector', boardSelectors);
    await fit('desktop-1100-inspector');
    // 手机 390
    await setSize('mobile-390', 390, 900);
    await js('localStorage.clear(); sessionStorage.clear()');
    await win.loadFile(path.join(scene, 'mobile', 'index.html'));
    await waitFor('.mobile-window[data-window="sample"]'); await delay(150);
    await js(`document.querySelector('.mobile-window[data-window="sample"]').click()`); await delay(250);
    await waitFor('.mobile-header-actions button[aria-label="窗口菜单"]');
    await js(`document.querySelector('.mobile-header-actions button[aria-label="窗口菜单"]').click()`); await waitFor('[role="menuitem"]');
    await js(`[...document.querySelectorAll('[role="menuitem"]')].find(n=>n.textContent==='终端看板').click()`); await delay(250);
    await waitFor('.mobile-shell .terminal-board .board-welcome'); await delay(200);
    await shot('mobile-390-board');
    await scrollTopShot('mobile-390-board-top');
    await computed('mobile-390', boardSelectors);
    await fit('mobile-390');
    fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ complete: true, errors: report.errors }));
  } catch (error) {
    fs.writeFileSync(path.join(output, `${label}-failure.json`), JSON.stringify({ error: error.stack, report }, null, 2));
    console.error(error); failed = true;
  } finally { app.exit(failed ? 1 : 0); }
};
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `const scene=${JSON.stringify(scene)},output=${JSON.stringify(output)},label=${JSON.stringify(label)};(${run.toString()})()`);
const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 180000 });
console.log(result.stdout); console.error(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) throw Error(`sample runner failed: ${result.status}`);
console.log(`Scene retained: ${scene}`);
