import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const entry = `import React from 'react';import{createRoot}from'react-dom/client';import Button from './Button.jsx';import GroupCard from './GroupCard.jsx';import SegmentedControl from './SegmentedControl.jsx';import{threePaneStyle}from'./threePaneLayout.js';import './style.css';import './inspector.css';import './device-sidebar.css';import './profile.css';import './side-panel.css';import './sidebar-search.css';
const rows=Array.from({length:14},(_,i)=><section className="workspace" key={i}><div className="workspace-heading"><button className="workspace-toggle"><span>工作区 {i}</span></button></div><GroupCard avatars><div className="window-row"><span/><button className="window-select"><span className="window-name">Frontend</span></button><span className="status-dot"/></div><div className="window-row"><span/><button className="window-select"><span className="window-name">「桌面三栏比例和默认窗口尺寸」</span></button><span className="status-dot"/></div></GroupCard></section>);
createRoot(document.getElementById('root')).render(<div className="desktop" style={threePaneStyle}><div className="windowbar"/><div className="app-layout"><aside className="sidebar"><div className="sidebar-search" role="search"><input type="search" aria-label="搜窗口和聊天记录"/></div><SegmentedControl className="tabs">{['workspace','project','group'].map(text=><Button key={text}>{text}</Button>)}</SegmentedControl><div className="sidebar-scroll">{rows}</div></aside><main className="conversation-pane"/></div></div>);`;

const measure = String.raw`(()=>{const box=n=>n.getBoundingClientRect().toJSON(),q=s=>document.querySelector(s),scroll=q('.sidebar-scroll'),sidebar=q('.sidebar'),scrollBox=box(scroll);
return {sidebar:box(sidebar),visibility:getComputedStyle(sidebar).visibility,windowbar:parseFloat(getComputedStyle(q('.desktop')).getPropertyValue('--windowbar-height')),main:box(q('.conversation-pane')),search:box(q('.sidebar-search')),tabs:box(q('.tabs')),
cards:[...document.querySelectorAll('.group-card')].map(box),scroll:scrollBox,overflowing:scroll.scrollHeight>scroll.clientHeight,contentRight:scrollBox.left+scroll.clientLeft+scroll.clientWidth,gutter:scroll.offsetWidth-scroll.clientWidth}})()`;

test('the left column cards line up with the search box and the scrollbar lives in the column edge, docked and floating', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'three-pane-sidebar-'));
  try {
    await build({ stdin: { contents: entry, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }], loader: { '.ttf': 'file', '.otf': 'file' }, logLevel: 'silent' });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    const checks = async function () {
      for (let i = 0; i < 100 && !await w.webContents.executeJavaScript('document.querySelector(".group-card") !== null'); i++) await new Promise(resolve => setTimeout(resolve, 20));
      await w.webContents.executeJavaScript('document.fonts.ready');
      const docked = await w.webContents.executeJavaScript(MEASURE);
      await w.webContents.executeJavaScript(`document.querySelector('.desktop').classList.add('sidebar-hidden')`);
      const folded = await w.webContents.executeJavaScript(MEASURE);
      await w.webContents.executeJavaScript(`document.querySelector('.desktop').classList.add('sidebar-floating')`);
      const floating = await w.webContents.executeJavaScript(MEASURE);
      return { docked, folded, floating };
    };
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');const dir=${JSON.stringify(dir)};const MEASURE=${JSON.stringify(measure)};for(const name of ['home','user-data'])fs.mkdirSync(path.join(dir,name));app.setPath('home',path.join(dir,'home'));app.setPath('userData',path.join(dir,'user-data'));assert.equal(app.getPath('home'),path.join(dir,'home'));assert.equal(app.getPath('userData'),path.join(dir,'user-data'));let w;app.whenReady().then(async()=>{try{w=new BrowserWindow({show:false,width:1280,height:745,useContentSize:true,webPreferences:{backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(path.join(dir,'index.html'));fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:true,...await(${checks.toString()})()}));}catch(error){fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
    const near = (a, b) => Math.abs(a - b) <= 0.5;
    for (const [name, layout] of [['docked', report.docked], ['floating', report.floating]]) {
      await t.test(`${name}: the list really scrolls, and every card shares the search box's left and right edges`, () => {
        assert.equal(layout.overflowing, true, 'the sample has to overflow or the scrollbar is not being tested');
        assert.ok(near(layout.tabs.right, layout.search.right), JSON.stringify({ tabs: layout.tabs, search: layout.search }));
        for (const card of layout.cards) {
          assert.ok(near(card.right, layout.search.right) && near(card.left, layout.search.left), JSON.stringify({ card, search: layout.search, gutter: layout.gutter }));
        }
      });
      await t.test(`${name}: no card reaches under the scrollbar`, () => {
        for (const card of layout.cards) assert.ok(card.right <= layout.contentRight + 0.5, JSON.stringify({ card, contentRight: layout.contentRight, gutter: layout.gutter }));
        assert.ok(near(layout.scroll.right, layout.sidebar.right - 1), 'the scroll area reaches the column edge');
      });
    }
    await t.test('a folded column takes no room, and floating brings it back over the centre below the window bar', () => {
      assert.equal(report.folded.visibility, 'hidden');
      assert.ok(near(report.folded.main.left, 0), JSON.stringify(report.folded.main));
      assert.equal(report.floating.visibility, 'visible');
      assert.ok(near(report.floating.sidebar.width, report.docked.sidebar.width), JSON.stringify(report.floating.sidebar));
      assert.ok(near(report.floating.sidebar.top, report.floating.windowbar), 'the window bar and its toggle stay uncovered');
      assert.ok(near(report.floating.main.left, 0), 'floating does not give the column its room back');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
