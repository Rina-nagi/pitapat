// 界面对齐第七段样张：真终端（xterm）换字换色前后的对照截图。
// 不起任何后台、不开真 shell：终端内容照 printf 会吐的字节直接写进 xterm（bridge 是编造的桩）。
// 用法：node terminal-sample-xterm.mjs ABS_REPO ABS_OUTPUT before|after
import { testElectron } from './test-electron.mjs';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, writeFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const [repo, output, label] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '') || !['before', 'after'].includes(label)) throw Error('Usage: terminal-sample-xterm.mjs ABS_REPO ABS_OUTPUT before|after');
const renderer = path.join(repo, 'desktop/renderer'), scene = mkdtempSync(path.join(tmpdir(), 'mou358-xterm-'));
mkdirSync(output, { recursive: true });

const stdin = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import TerminalWorkspace from './TerminalWorkspace.jsx';
import TerminalSurface from './TerminalSurface.jsx';
import { createTerminalStore, DEVICE_TERMINAL_OWNER } from './terminalState.js';
import { createTerminalView } from './terminalView.js';
import './terminal.css';
import './theme.css';

let listener;
const bridge = {
  styleNonce: 'sample-nonce',
  onTerminalEvent(callback) { listener = callback; return () => {}; },
  async openTerminal() { return { id: 'term-1' }; },
  async closeTerminal() {}, async writeTerminal() {}, async resizeTerminal() {},
};
const store = createTerminalStore(bridge, () => ({ kind: 'local' }));
store.connect();
const createTerminal = async (host, nonce, options) => {
  const view = await createTerminalView(host, nonce, options);
  window.__term = view.terminal;
  return view;
};
const Surface = props => React.createElement(TerminalSurface, { ...props, createTerminal });
const Host = () => {
  const [, update] = React.useState(0);
  React.useLayoutEffect(() => store.subscribe(() => update(value => value + 1)), []);
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } },
    React.createElement(TerminalWorkspace, { store, activeWindow: DEVICE_TERMINAL_OWNER, deviceName: '这台电脑', Surface,
      fileContext: { deviceId: 'mac' }, onOpenFile: target => { window.__opened.push(target); } }));
};
window.__opened = [];
createRoot(document.getElementById('root')).render(React.createElement(Host));
store.show(DEVICE_TERMINAL_OWNER, '/sample', '这台电脑');

const palette = ['black','red','green','yellow','blue','magenta','cyan','white'];
const lines = [
  '$ printf "16 个 ANSI 色和粗体\\\\n"',
  ...palette.map((name, i) => \`\\x1b[3\${i}m● \${name}\\x1b[0m  sample text \${name}\`),
  ...palette.map((name, i) => \`\\x1b[9\${i}m● bright \${name}\\x1b[0m  sample text\`),
  '\\x1b[1m粗体 bold sample\\x1b[0m',
  '一行中文：终端看板接上主题以后的字和颜色',
  '相对路径能点 docs/no.md 和 /tmp/terminal-link.md:3',
  '$',
].join('\\r\\n') + '\\r\\n';
window.__writeSample = () => new Promise(resolve => {
  listener({ type: 'data', id: 'term-1', data: lines });
  setTimeout(resolve, 400);
});
window.__probe = () => {
  const term = window.__term;
  const dims = term._core._renderService.dimensions.css.cell;
  const styles = getComputedStyle(document.documentElement);
  const pick = selector => { const node = document.querySelector(selector); if (!node) return null; const c = getComputedStyle(node); return { fontSize: c.fontSize, lineHeight: c.lineHeight, fontFamily: c.fontFamily, color: c.color, background: c.backgroundColor }; };
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    options: { fontSize: term.options.fontSize, fontFamily: term.options.fontFamily, lineHeight: term.options.lineHeight },
    cell: { width: dims.width, height: dims.height }, cols: term.cols, rows: term.rows,
    computed: {
      '.terminal-workspace': pick('.terminal-workspace'),
      '.terminal-toolbar button': pick('.terminal-toolbar button'),
      '.terminal-tab [role=tab]': pick('.terminal-tab [role="tab"]'),
      '.terminal-workspace-name': pick('.terminal-workspace-name'),
      '.terminal-footnote': pick('.terminal-footnote'),
    },
  };
};
window.__select = () => { window.__term.select(0, 3, 18); window.__term.focus(); };
window.__store = store;
`;

const dir = path.join(scene, 'bundle'); mkdirSync(dir);
await build({ stdin: { contents: stdin, resolveDir: path.join(renderer, 'src'), loader: 'jsx' }, bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent',
  plugins: [{ name: 'sample-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }] });
writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script></html>');

const run = async function () {
  const { app, BrowserWindow } = require('electron'), fs = require('node:fs'), path = require('node:path');
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  if (paths.home !== home || paths.userData !== userData || !paths.home.startsWith(scene + path.sep)) throw Error('isolation failed');
  console.log(JSON.stringify({ paths }));
  await app.whenReady();
  let failed = false;
  try {
    const win = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    const js = code => win.webContents.executeJavaScript(code, true);
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    await win.loadFile(path.join(scene, 'bundle', 'index.html'));
    // 构造的 width 不保证内容宽（显示器限宽会被压到 1280）：setContentSize 后读回真实 viewport，不对就不拍
    win.setContentSize(1440, 960);
    for (let i = 0; i < 80; i++) { const v = await js('window.innerWidth'); if (v === 1440) break; await delay(50); }
    const size0 = await js('({w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio})');
    if (size0.w !== 1440) throw Error(`viewport width ${size0.w} != 1440`);
    await win.loadFile(path.join(scene, 'bundle', 'index.html'));
    for (let i = 0; i < 200 && !await js('!!window.__term'); i++) await delay(25);
    if (!await js('!!window.__term')) throw Error('terminal not mounted: ' + (await js('document.body.innerText')).slice(0, 200));
    for (let i = 0; i < 200 && await js(`document.body.innerText.includes('正在打开')`); i++) await delay(25);
    if (await js(`document.body.innerText.includes('正在打开')`)) {
      const debug = await js('JSON.stringify([...window.__store.tabs.values()].map(t=>({key:t.key,status:t.status,started:t.started,id:t.id,error:t.error})))');
      throw Error('terminal tab stuck opening: ' + debug + ' | ' + (await js('document.body.innerText')).slice(0, 200));
    }
    await js('window.__writeSample()');
    await js('window.__select()'); await delay(200);
    fs.writeFileSync(path.join(output, `${label}-xterm-1440.png`), (await win.webContents.capturePage()).toPNG());
    // 路径真的能点：按字格几何点到 /tmp/terminal-link.md:3 上，核回调收到的目标
    const geo = await js('(()=>{const r=document.querySelector(".xterm-screen").getBoundingClientRect();return {x:r.x,y:r.y,cw:r.width/window.__term.cols,ch:r.height/window.__term.rows}})()');
    const point = { x: Math.round(geo.x + 29.5 * geo.cw), y: Math.round(geo.y + 19.5 * geo.ch) };
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point }); await delay(250);
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    for (let i = 0; i < 80 && !await js('window.__opened.length'); i++) await delay(25);
    const opened = await js('JSON.stringify(window.__opened)');
    if (opened !== JSON.stringify([{ deviceId: 'mac', location: 'disk', path: 'tmp/terminal-link.md', line: 3 }])) throw Error('link click did not reach the sample path: ' + opened);
    const probe = await js('window.__probe()');
    fs.writeFileSync(path.join(output, `${label}-xterm.json`), JSON.stringify({ label, paths, opened: JSON.parse(opened), ...probe }, null, 2));
    console.log(JSON.stringify({ complete: true, probe }));
  } catch (error) { console.error(error); failed = true; }
  finally { app.exit(failed ? 1 : 0); }
};
const driver = path.join(scene, 'driver.cjs');
writeFileSync(driver, `const scene=${JSON.stringify(scene)},output=${JSON.stringify(output)},label=${JSON.stringify(label)};(${run.toString()})()`);
const result = spawnSync(testElectron(), [driver], { encoding: 'utf8', timeout: 120000 });
console.log(result.stdout); console.error(result.stderr);
if (result.error) throw result.error;
if (result.status !== 0) throw Error(`xterm sample runner failed: ${result.status}`);
console.log(`Scene retained: ${scene}`);
