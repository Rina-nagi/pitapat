import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { localSourceModule } from './device-fixture.mjs';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: theme-samples.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou349-samples-'));
mkdirSync(output, { recursive: true });
const text = '把界面里的字留得清楚一点。\n\n清晨的窗边很安静。我们把长段落、状态和代码放在一起，看看从一句话读到下一句话时，会不会觉得挤。这里是专门编写的样张内容，不是真实聊天记录。\n\n- 正文保持深色，辅助信息仍然能读清。\n- 代码可以横向滚动，不靠缩小文字塞进去。\n- 做完与失败分别保留明确文字。\n\n可以从 `theme.css` 查看共享样式，也可以打开[示例链接](https://example.com)。\n\n```js\nconst message = "你好，小鼠";\nconsole.log(message);\n```';
const data = {
  agents: { sample: { displayName: '示例助手 · 阅读样张', transport: 'local', runner: 'pi', provider: 'openai-codex', model: 'gpt-5', state: 'busy', launchReady: true } },
  workspaces: [{ id: 'desk', displayName: '小桌子 · Workspace', windows: ['sample'], workDir: '/sample' }],
  meetingUpdates: { connection: 0, ids: {} }, group: [], orders: [], quotas: {}, sessions: {}, avatars: { sample: './assets/dashboard-mascot.png' },
  profile: { name: '阅读样张', avatar: './assets/dashboard-mascot.png' },
  transport: 'ready', projectsReady: true, agentsReady: true, ordersReady: true, approvalStream: 'sample', notice: '',
  rooms: { sample: { state: 'busy', disconnected: false, approvalsReady: true,
    context: { tokens: 24500, window: 200000, sessionBytes: 32768 },
    messages: [
      { id: 'human', role: 'user', name: '示例用户', date: '2026-10-26T16:00:00Z', text: '想看看白底、深色字读起来是什么感觉。请给我两档密度。' },
      { id: 'answer', role: 'assistant', name: '示例助手 · 阅读样张', date: '2026-10-26T16:00:08Z', text, phase: 'done' },
      { id: 'process', role: 'assistant', name: '示例助手 · 阅读样张', date: '2026-10-26T16:00:10Z', text: '样张只验证阅读感，不触发任何工具或批准操作。', phase: 'streaming', traces: [
        { id: 'running', type: 'tool', status: 'running', startedAt: '2026-10-26T16:00:08Z', label: '读取文件 · theme.css', name: '读取文件 · theme.css', input: 'read theme.css', output: '正在读取共享字阶与三档字色…' },
        { id: 'done', type: 'tool', status: 'done', durationMs: 2000, label: '检查对比度 · 完成', name: '检查对比度 · 完成', output: '六组文字与底色组合达到 4.5:1。' },
        { id: 'error', type: 'tool', status: 'error', label: '读取示例文件 · 失败', name: '读取示例文件 · 失败', output: '示例文件不存在；保留错误，等待重试。' },
      ] },
    ],
    approvals: { sample: { requestId: 'sample', tool: 'read', title: '等待批准 · 读取样张目录', input: { path: '/sample/readability' } } },
  } },
};
const fixture = `Date.now=()=>1793030411000;const crew=${JSON.stringify(data)};for(const name of ['saveProfileAvatar','saveProfileName','saveAvatar','saveName','refreshOrders','setNotice','send','answerApproval','abort','saveSettings','noteKeep','noteKeepGroup'])crew[name]=()=>{};crew.listCommands=async()=>[];export default()=>crew;`;
for (const platform of ['desktop', 'mobile']) {
  const dir = path.join(scene, platform); mkdirSync(dir);
  await build({ entryPoints: [path.join(renderer, platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx')], bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'readability-fixtures', setup(builder) {
    builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
    builder.onResolve({ filter: /\/useCrew\.js$/ }, () => ({ path: 'crew', namespace: 'fixture' }));
    builder.onResolve({ filter: /\/useHomeGroup\.js$/ }, () => ({ path: 'home', namespace: 'fixture' }));
    if (platform === 'desktop') builder.onResolve({ filter: /^\.\/deviceSource\.js$/ }, () => ({ path: 'source', namespace: 'fixture' }));
    else {
      builder.onResolve({ filter: /\/webDeviceSource\.js$/ }, () => ({ path: 'web', namespace: 'fixture' }));
      builder.onResolve({ filter: /\/deviceClient\.js$/ }, () => ({ path: 'client', namespace: 'fixture' }));
    }
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: id }) => ({ contents: {
      crew: fixture, home: 'export default()=>({enabled:false});', source: localSourceModule,
      web: 'import {mobileSourceFixture} from "../test/mobile-source-fixture.mjs";export const createWebDeviceSource=mobileSourceFixture;',
      client: 'export const createDeviceClient=()=>({deviceId:"home",subscribe:()=>()=>{},api:async()=>({meetings:[]}),revision:()=>1,key:(...v)=>v.join(":"),dispose(){},device:()=>({id:"home",name:"样张设备",capabilities:[]})});',
    }[id], loader: 'js', resolveDir: path.join(renderer, 'src') }));
  } }] });
  cpSync(path.join(renderer, 'public/assets'), path.join(dir, 'assets'), { recursive: true });
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data: blob:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');
}
const run = async function () {
  const { app, BrowserWindow } = require('electron'), fs = require('node:fs'), path = require('node:path');
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  if (paths.home !== home || paths.userData !== userData || !paths.home.startsWith(scene + path.sep)) throw Error('isolation failed');
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], fonts: [], navigation: [], cards: [], errors: [] };
  app.on('window-all-closed', () => {});
  await app.whenReady();
  let failed = false;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    for (const platform of ['desktop', 'mobile']) {
      const win = new BrowserWindow({ show: false, width: 1440, height: 1300, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      const js = code => win.webContents.executeJavaScript(code, true);
      win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push({ platform, message: event.message }); });
      await win.loadFile(path.join(scene, platform, 'index.html'));
      const ready = platform === 'mobile' ? '.mobile-window' : '[data-window=sample] .window-select';
      for (let i = 0; i < 150 && !await js(`!!document.querySelector(${JSON.stringify(ready)})`); i++) await delay(20);
      if (!await js(`!!document.querySelector(${JSON.stringify(ready)})`)) throw Error(platform + ' failed to mount: ' + await js('document.body.innerText'));
      const inspectFonts = async selectors => {
        const fonts = await js(`(()=>{const ui=getComputedStyle(document.body).fontFamily;return [...document.querySelectorAll(${JSON.stringify(selectors)})].map(n=>({text:n.textContent,font:getComputedStyle(n).fontFamily,system:getComputedStyle(n).fontFamily===ui}))})()`);
        if (!fonts.length || (label === 'after' && fonts.some(item => !item.system))) throw Error('functional font failed: ' + JSON.stringify(fonts));
        report.fonts.push({ platform, fonts });
      };
      const inspectNavigation = async selector => {
        const items = await js(`(()=>{const nodes=[...document.querySelectorAll(${JSON.stringify(selector)})];return nodes.map((n,i)=>{const r=document.createRange();r.selectNodeContents(n);const text=r.getBoundingClientRect(),box=n.getBoundingClientRect(),parent=n.parentElement.getBoundingClientRect();const next=nodes[i+1];const nextText=next&&next.parentElement===n.parentElement?(()=>{const r=document.createRange();r.selectNodeContents(next);return r.getBoundingClientRect()})():null;return{text:n.textContent,size:getComputedStyle(n).fontSize,textBox:text.toJSON(),box:box.toJSON(),inside:text.left>=box.left-.5&&text.right<=box.right+.5&&text.top>=box.top-.5&&text.bottom<=box.bottom+.5&&text.right<=parent.right+.5,clipped:n.scrollWidth>n.clientWidth,overlap:!!nextText&&text.right>nextText.left}})})()`);
        if (!items.length || (label === 'after' && items.some(item => !item.inside || item.clipped || item.overlap))) throw Error('navigation text does not fit: ' + JSON.stringify(items));
        report.navigation.push({ platform, items });
      };
      if (platform === 'mobile') {
        win.setContentSize(390, 1100); await delay(100); await js('document.fonts.ready');
        await inspectFonts('.mobile-nav button,.mobile-windows h3');
        await inspectNavigation('.mobile-nav button');
        fs.writeFileSync(path.join(output, `${label}-mobile-navigation.png`), (await win.webContents.capturePage()).toPNG());
      }
      await js(`document.querySelector(${JSON.stringify(ready)}).click()`); await delay(250);
      await js('document.fonts.ready');
      await js(`document.querySelectorAll('.turn-process-group>details:not([open])>summary').forEach(node=>node.click())`);
      const widths = platform === 'mobile' ? [390] : [1440, 1100];
      for (const width of widths) {
        win.setContentSize(width, platform === 'mobile' ? 1100 : 1300); await delay(100);
        for (const density of label === 'before' ? ['original'] : ['A']) {
          const selector = platform === 'mobile' ? '.mobile-messages' : '.conversation-content';
          const measurements = await js(`(()=>{const pick=selector=>{const node=document.querySelector(selector);if(!node)return null;const s=getComputedStyle(node);return{fontSize:s.fontSize,lineHeight:s.lineHeight,color:s.color}};return{input:pick(${JSON.stringify(platform === 'mobile' ? '.mobile-composer textarea' : '.composer-textarea')}),body:pick('.message-text'),time:pick('.message-identity time'),usage:pick('.usage-strip'),controlTargets:[...document.querySelectorAll('.mobile-input-seat button')].map(n=>({label:n.getAttribute('aria-label'),width:n.getBoundingClientRect().width,height:n.getBoundingClientRect().height})),horizontalOverflow:document.documentElement.scrollWidth>innerWidth}})()`);
          if (platform === 'mobile') delete measurements.usage;
          if (label === 'after') {
            for (const key of ['body', 'time']) if (parseFloat(measurements[key]?.fontSize) < 12) throw Error('small ' + key);
            if (platform === 'mobile' && (parseFloat(measurements.input?.fontSize) < 16 || measurements.controlTargets.some(target => target.width < 44 || target.height < 44))) throw Error('mobile minimum failed');
          }
          for (const position of ['start', 'end']) {
            await js(`document.querySelector(${JSON.stringify(selector)}).scrollTop=${position === 'start' ? '0' : '100000'}`); await delay(100);
            const name = `${label}-${platform}-${width}-${density}-${position}.png`;
            fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG());
            const cards = platform === 'desktop' ? (width === 1440 && position === 'start' ? ['tool', 'approval'] : []) : [position === 'start' ? 'tool' : 'approval'];
            for (const kind of cards) {
              const card = await js(`(()=>{const node=document.querySelector(${JSON.stringify(kind === 'tool' ? '.trace-block' : '.approval-card')});const r=node.getBoundingClientRect(),s=getComputedStyle(node);const area=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();if(r.top<area.top||r.bottom>area.bottom)throw Error('card is clipped');const x=Math.max(0,Math.floor(r.x)-8),y=Math.max(0,Math.floor(r.y)-8);return{background:s.backgroundColor,image:s.backgroundImage,heading:${kind === 'tool' ? 'getComputedStyle(node.querySelector("summary")).backgroundColor' : 'null'},bounds:{x,y,width:Math.min(innerWidth-x,Math.ceil(r.right)+8-x),height:Math.min(innerHeight-y,Math.ceil(r.bottom)+8-y)}}})()`);
              if (label === 'after' && (card.background !== 'rgb(255, 255, 255)' || card.image !== 'none')) throw Error(kind + ' background is not plain white');
              report.cards.push({ platform, kind, source: name, ...card });
              fs.writeFileSync(path.join(output, `${label}-${platform}-${kind}.png`), (await win.webContents.capturePage(card.bounds)).toPNG());
            }
          }
          report.samples.push({ platform, width, density, measurements });
          if (platform === 'desktop' && width === 1100 && density !== 'original') {
            await js(`document.querySelector('.inspector-toggle').click()`); await delay(80);
            await inspectNavigation('.tabs button,.workspace-toggle span');
            const narrow = await js(`Object.fromEntries(['.usage-strip','.message-text'].map(selector=>[selector,getComputedStyle(document.querySelector(selector)).fontSize]))`);
            if (Object.values(narrow).some(size => parseFloat(size) < 12)) throw Error('narrow text below auxiliary size');
            report.samples.push({ platform, width, density, sidebarAndInspector: true, narrow });
            fs.writeFileSync(path.join(output, `${label}-desktop-${width}-${density}-inspector.png`), (await win.webContents.capturePage()).toPNG());
            await js(`document.querySelector('.inspector-toggle').click()`); await delay(80);
          }
        }
        if (platform === 'desktop' && width === 1440) {
          await js(`document.querySelector('.conversation-content').scrollTop=0`); await delay(80);
          await inspectFonts('.workspace-toggle span,.tabs button');
          const identity = await js(`getComputedStyle(document.querySelector('.identity h1')).fontFamily`);
          if (!identity.includes('Cormorant')) throw Error('identity font changed');
          report.fonts.push({ platform, identity });
          fs.writeFileSync(path.join(output, `${label}-functional-fonts.png`), (await win.webContents.capturePage({ x: 12, y: 56, width: 330, height: 520 })).toPNG());
          if (label === 'after') {
            report.palette = await js(`(()=>{const node=document.createElement('div');document.body.append(node);const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');const palette=['accent-tint','surface-code','surface-selected','surface-button','surface-tabs','rose','surface-send','surface-send-hover','surface-send-disabled','on-accent'].map(token=>{node.style.backgroundColor='var(--'+token+')';const css=getComputedStyle(node).backgroundColor;ctx.fillStyle='#ffffff';ctx.fillRect(0,0,1,1);ctx.fillStyle=css;ctx.fillRect(0,0,1,1);const hex='#'+[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(n=>n.toString(16).padStart(2,'0')).join('');return{token,css,hex}});node.remove();return palette})()`);
            for (const [token, hex] of Object.entries({ 'surface-code': '#f8f5fa', 'surface-selected': '#f6f2f8', 'surface-button': '#f2eef5', 'surface-send': '#eae3ef' })) if (report.palette.find(item => item.token === token)?.hex !== hex) throw Error('lavender recipe mismatch: ' + token);
          }
        }
      }
      win.destroy();
    }
    if (label === 'after' && report.cards.filter(card => card.kind === 'tool').some(card => card.heading !== card.background)) throw Error('tool heading is not the shared white surface');
    fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ complete: true, samples: report.samples.length, errors: report.errors }));
  } catch (error) {
    fs.writeFileSync(path.join(output, `${label}-failure.json`), JSON.stringify({ error: error.stack, report }, null, 2));
    console.error(error); failed = true;
  } finally { app.exit(failed ? 1 : 0); }
};
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `const scene=${JSON.stringify(scene)},output=${JSON.stringify(output)},label=${JSON.stringify(label)};(${run.toString()})()`);
const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 90000 });
console.log(result.stdout); console.error(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) throw Error(`sample runner failed: ${result.status}`);
console.log(`Scene retained: ${scene}`);
