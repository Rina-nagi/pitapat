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

test('system-font sidebar tabs and workspace labels fit with the inspector open', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sidebar-functional-'));
  try {
    await build({ stdin: { contents: `import React from 'react';import{createRoot}from'react-dom/client';import Button from './Button.jsx';import IconButton from './IconButton.jsx';import SegmentedControl from './SegmentedControl.jsx';import{threePaneStyle}from'./threePaneLayout.js';import './style.css';import './inspector.css';
      createRoot(document.getElementById('root')).render(<div className="desktop inspector-open" style={threePaneStyle}><div className="windowbar"/><div className="app-layout"><aside className="sidebar"><SegmentedControl className="tabs">{['workspace','project','group'].map(text=><Button key={text}>{text}</Button>)}</SegmentedControl><div className="sidebar-scroll">{[['小桌子 · Workspace',''],['Companion','en'],['小桌子','']].map(([text,lang])=><section className="workspace" key={text}><div className="workspace-heading"><button className="workspace-toggle"><span lang={lang}>{text}</span></button><div className="workspace-actions"><IconButton aria-label="添加">+</IconButton></div></div></section>)}</div></aside><main/><aside className="right-inspector"/></div></div>);`, loader: 'jsx', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }, bundle: true, format: 'esm', outfile: path.join(dir, 'app.js'), plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }], loader: { '.ttf': 'file', '.otf': 'file' }, logLevel: 'silent' });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
    const checks = async function () {
      const result = [];
      for (let i = 0; i < 100 && !await w.webContents.executeJavaScript('document.querySelector(".tabs button") !== null'); i++) await new Promise(resolve => setTimeout(resolve, 20));
      for (const width of [1100, 750]) {
        w.setContentSize(width, 650); await w.webContents.executeJavaScript('document.fonts.ready');
        result.push(await w.webContents.executeJavaScript(`(()=>{const measure=n=>{const range=document.createRange();range.selectNodeContents(n);return {text:n.textContent,textBox:range.getBoundingClientRect().toJSON(),box:n.getBoundingClientRect().toJSON(),parent:n.parentElement.getBoundingClientRect().toJSON(),clipped:n.scrollWidth>n.clientWidth}};return {width:innerWidth,sidebar:document.querySelector('.sidebar').getBoundingClientRect().width,tabs:[...document.querySelectorAll('.tabs button')].map(measure),workspaces:[...document.querySelectorAll('.workspace-toggle span')].map(n=>({...measure(n),actions:n.closest('.workspace-heading').querySelector('.workspace-actions').getBoundingClientRect().toJSON()}))}})()`));
      }
      return result;
    };
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');const dir=${JSON.stringify(dir)};for(const name of ['home','user-data'])fs.mkdirSync(path.join(dir,name));app.setPath('home',path.join(dir,'home'));app.setPath('userData',path.join(dir,'user-data'));assert.equal(app.getPath('home'),path.join(dir,'home'));assert.equal(app.getPath('userData'),path.join(dir,'user-data'));let w;app.whenReady().then(async()=>{try{w=new BrowserWindow({show:false,width:1100,height:650,webPreferences:{backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(path.join(dir,'index.html'));fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:true,layouts:await(${checks.toString()})()}));}catch(error){fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr.slice(-1500));
    const inside = (text, box) => text.left >= box.left - .5 && text.right <= box.right + .5 && text.top >= box.top - .5 && text.bottom <= box.bottom + .5;
    await t.test('three tab text boxes stay inside their buttons and never overlap', () => {
      for (const layout of report.layouts) {
        assert.equal(layout.tabs.length, 3);
        for (const [i, tab] of layout.tabs.entries()) {
          assert.ok(inside(tab.textBox, tab.box), `tab text outside button: ${JSON.stringify({ width: layout.width, tab })}`);
          assert.equal(tab.clipped, false, tab.text);
          if (i) assert.ok(layout.tabs[i - 1].textBox.right <= tab.textBox.left, `tab text overlaps at ${layout.width}`);
        }
      }
    });
    await t.test('mixed-language workspace label stays complete without covering its action', () => {
      for (const layout of report.layouts) {
        assert.equal(layout.workspaces.length, 3);
        for (const heading of layout.workspaces) {
          assert.equal(heading.clipped, false, `workspace ellipsis: ${JSON.stringify({ width: layout.width, heading })}`);
          assert.ok(inside(heading.textBox, heading.box) && inside(heading.textBox, heading.parent), `workspace text outside button: ${JSON.stringify(heading)}`);
          assert.ok(heading.textBox.right <= heading.actions.left, `workspace action covered: ${heading.text}`);
        }
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
