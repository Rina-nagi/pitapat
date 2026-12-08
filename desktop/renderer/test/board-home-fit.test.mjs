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

// 界面对齐第四段：最窄处不重叠。桌面 1100 宽侧栏和检查器全开时的看板项目卡 / 线那一行 / 待拍板一行，
// 手机 390 宽的 Dashboard 卡片和家里群一条消息：字不超出自己的格子、相邻格子不互相叠。
test('board rows, project cards, pending rows and mobile dashboard/home messages fit the narrowest layouts', { timeout: 90000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'board-home-fit-'));
  try {
    const src = fileURLToPath(new URL('../src', import.meta.url));
    await build({
      stdin: { contents: "import './style.css';import './inspector.css';import './side-panel.css';import './dashboard.css';import './board.css';import './board/project-management.css';import './home-group.css';", resolveDir: src },
      bundle: true, outfile: path.join(dir, 'app.js'), logLevel: 'silent',
      plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }],
      loader: { '.ttf': 'file', '.otf': 'file' },
    });
    await build({
      stdin: { contents: "import '../src/theme.css';import '../src/typography.css';import './mobile.css';import '../src/home-group.css';import './mobile-dashboard.css';", resolveDir: fileURLToPath(new URL('../mobile', import.meta.url)) },
      bundle: true, outfile: path.join(dir, 'mobile.js'), logLevel: 'silent',
      plugins: [{ name: 'public-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: fileURLToPath(new URL(`../public${args.path}`, import.meta.url)) })); } }],
      loader: { '.ttf': 'file', '.otf': 'file' },
    });
    const longName = '样张 · 界面对齐与阅读密度统一的一条很长的分支线名字';
    const longPlan = '第三步：把所有页面的字号收进八档角色里，并且把颜色全部换成主题里的名字，写得很长用来验证折行';
    const desktopHtml = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="root">'
      + '<div class="desktop side-panel-open inspector-open"><div class="windowbar"></div><div class="app-layout">'
      + '<aside class="sidebar"><nav class="tabs"><button>workspace</button><button>group</button><button>others</button></nav></aside>'
      + '<div class="side-panel-workspace"><main class="conversation-pane"><div class="board-page">'
      + '<div class="summary-strip"><div class="metric"><small>项目</small><strong>12</strong><span>3 个进行中</span></div><div class="metric"><small>待拍板</small><strong>4</strong><span>最长的标签文字</span></div></div>'
      + '<div class="project-grid">'
      + [`<button class="project-card"><h3>示例施工队综合服务与界面对齐项目</h3><div class="project-metrics"><span><strong>18</strong><small>条线</small></span><span><strong>6</strong><small>待拍板</small></span></div><span class="progress project-progress"><i style="width:42%"></i></span></button>`,
         `<button class="project-card"><h3>escape 第一赛季</h3><div class="project-metrics"><span><strong>9</strong><small>条线</small></span></div><span class="progress project-progress"><i style="width:80%"></i></span></button>`].join('')
      + '</div>'
      + '<div class="line-list">'
      + `<button class="line-row"><span class="line-row-name"><strong>${longName}</strong><span class="status-tag">施工中</span><span class="badge thread-waiting">等结题</span><span class="line-row-step">示例鼠 · 界面对齐长名字 · 第 3/8 步</span><span class="progress"><i style="width:62%"></i></span></span><small class="line-row-plan">${longPlan}</small></button>`
      + `<button class="line-row"><span class="line-row-name"><strong>蘑菇游戏厅</strong><span class="status-tag">施工中</span><span class="badge thread-blocked">卡住</span><span class="line-row-step">示例鼠 · 乙 · 第 1/2 步</span><span class="progress"><i style="width:10%"></i></span></span></button>`
      + '</div>'
      + '<div class="map-panel"><div class="map-node" style="--map-depth:1">'
      + `<button class="map-item-head"><span class="map-check done">✓</span><strong>样张 · 地图项名字写得比较长用来验证换行显示全</strong><small>2 条线</small><span class="map-twisty">▸</span></button>`
      + '</div></div>'
      + '<div class="thread-grid"><section class="box"><h3>整件事的计划</h3></section><div class="stack"><section class="box"><h3>分支与副窗</h3>'
      + `<div class="branch-row"><strong>样张 · 分支 · 界面对齐副窗的一条长名字</strong><span class="status-tag">施工中</span></div>`
      + '</section></div></div>'
      + '<div class="pending-table"><div class="pending-head"><span>问题</span><span>来自</span><span>项目</span><span>时间</span><span>状态</span><span></span></div>'
      + '<div class="pending-row-wrap"><div class="pending-row"><button class="pending-main"><strong>要不要把确认卡的按钮收成共用组件，还是继续各写各的样式</strong><span>示例鼠 · 甲</span><span>样张项目</span><span>10-27 03:12</span><span>等她拍板</span></button><button class="ask-reply-open">回复</button></div></div>'
      + '<div class="pending-row-wrap"><div class="pending-row"><button class="pending-main"><strong>手机端的阅读密度选哪一档</strong><span>示例鼠 · 乙</span><span>样张项目</span><span>10-27 01:40</span><span>已回复</span></button><button class="ask-reply-open">回复</button></div></div>'
      + '</div>'
      + '</div></main><div class="side-panel-divider"></div><aside class="side-panel"><div class="side-panel-tabs"><button>预览</button></div></aside></div>'
      + '<aside class="right-inspector"></aside>'
      + '</div></div></div>';
    const mobileHtml = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./mobile.css">'
      + '<div class="mobile-shell"><section class="mobile-dashboard mobile-page"><div class="mobile-dashboard-links">'
      + '<button>窗口与正在进行的工作</button><button>项目与线程看板</button><button>文件</button>'
      + '</div></section>'
      + '<div class="home-group"><div class="home-messages">'
      + `<article class="home-message"><span class="home-avatar">示</span><div class="home-message-body"><div class="home-message-meta"><strong>示例鼠 · 甲</strong><time>03:12</time></div><p class="home-message-text">界面对齐第四段的单已经派下去了，看板、文档阅读和家里群都换成同一套字和颜色，先截样张给她看，她点头之前不合。</p></div></article>`
      + `<article class="home-message home-outgoing"><span class="home-avatar">示</span><div class="home-message-body"><div class="home-message-meta"><strong>示例主</strong><time>03:15</time></div><p class="home-message-text">好，注意窄的地方别把字叠起来。</p><div class="home-delivery">已送到</div></div></article>`
      + '</div></div></div>';
    writeFileSync(path.join(dir, 'desktop.html'), desktopHtml);
    writeFileSync(path.join(dir, 'mobile.html'), mobileHtml);
    const checks = async function () {
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const fitScript = `(()=>{
        const rangeRect = node => { const r = document.createRange(); r.selectNodeContents(node); return r.getBoundingClientRect().toJSON(); };
        const measure = node => ({ text: node.textContent.slice(0, 24), box: node.getBoundingClientRect().toJSON(), textBox: rangeRect(node), clipped: node.scrollWidth > node.clientWidth + .5, ellipsis: getComputedStyle(node).textOverflow === 'ellipsis' && getComputedStyle(node).overflow !== 'visible', fontSize: getComputedStyle(node).fontSize });
        const pane = document.querySelector('.conversation-pane').getBoundingClientRect().toJSON();
        const cells = [...document.querySelectorAll('.line-row')].flatMap(row => [...row.children].flatMap(cell => cell.classList.contains('line-row-name') ? [...cell.children].map(inner => ({ ...measure(inner), rowRight: row.getBoundingClientRect().right })) : [{ ...measure(cell), rowRight: row.getBoundingClientRect().right }]));
        const pendingCells = [...document.querySelectorAll('.pending-main')].flatMap(row => [...row.children].map(cell => ({ ...measure(cell), rowRight: row.getBoundingClientRect().right })));
        const mapHeads = [...document.querySelectorAll('.map-item-head')].map(node => ({ row: node.getBoundingClientRect().toJSON(), small: node.querySelector('small') ? measure(node.querySelector('small')) : null, title: measure(node.querySelector('strong')) }));
        const branchRows = [...document.querySelectorAll('.branch-row')].map(node => ({ row: node.getBoundingClientRect().toJSON(), name: measure(node.querySelector('strong')) }));
        const threadGridLefts = [...document.querySelectorAll('.thread-grid > *')].map(node => node.getBoundingClientRect().left);
        const smallFonts = [...document.querySelectorAll('.board-page small')].map(node => ({ text: node.textContent.trim().slice(0, 20), cls: node.className, fontSize: parseFloat(getComputedStyle(node).fontSize) }));
        return {
          pane,
          cards: [...document.querySelectorAll('.project-card h3')].map(measure),
          lineCells: cells,
          pendingCells,
          mapHeads,
          branchRows,
          threadGridLefts,
          smallFonts,
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth + .5,
        };
      })()`;
      const mobileScript = `(()=>{
        const rangeRect = node => { const r = document.createRange(); r.selectNodeContents(node); return r.getBoundingClientRect().toJSON(); };
        const measure = node => ({ text: node.textContent.slice(0, 24), box: node.getBoundingClientRect().toJSON(), textBox: rangeRect(node), clipped: node.scrollWidth > node.clientWidth + .5, fontSize: getComputedStyle(node).fontSize });
        return {
          links: [...document.querySelectorAll('.mobile-dashboard-links button')].map(measure),
          meta: [...document.querySelectorAll('.home-message-meta strong, .home-message-meta time')].map(measure),
          texts: [...document.querySelectorAll('.home-message-text')].map(measure),
          bodyText: [...document.querySelectorAll('.home-message-body')].map(node => node.getBoundingClientRect().toJSON()),
          horizontalOverflow: document.documentElement.scrollWidth > innerWidth + .5,
        };
      })()`;
      const win = new BrowserWindow({ show: false, width: 1100, height: 900, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      await win.loadFile(path.join(dir, 'desktop.html'));
      await win.webContents.executeJavaScript('document.fonts.ready'); await delay(150);
      const desktop = await win.webContents.executeJavaScript(fitScript);
      win.setContentSize(390, 844); await delay(80);
      await win.loadFile(path.join(dir, 'mobile.html'));
      await win.webContents.executeJavaScript('document.fonts.ready'); await delay(150);
      const mobileResult = await win.webContents.executeJavaScript(mobileScript);
      win.destroy();
      return { desktop, mobile: mobileResult };
    };
    writeFileSync(path.join(dir, 'driver.cjs'), `const{app,BrowserWindow}=require('electron');const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');const dir=${JSON.stringify(dir)};for(const name of ['home','user-data'])fs.mkdirSync(path.join(dir,name));app.setPath('home',path.join(dir,'home'));app.setPath('userData',path.join(dir,'user-data'));assert.equal(app.getPath('home'),path.join(dir,'home'));assert.equal(app.getPath('userData'),path.join(dir,'user-data'));app.whenReady().then(async()=>{try{fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:true,report:await(${checks.toString()})()}));}catch(error){fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({pass:false,error:error.stack}));}finally{app.quit()}});`);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 60000 });
    const outcome = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(outcome.pass, true, JSON.stringify(outcome).slice(0, 3000)); assert.equal(result.status, 0, result.stderr.slice(-1500));
    const inside = (text, box) => text.left >= box.left - .5 && text.right <= box.right + .5;
    const { desktop, mobile } = outcome.report;

    await t.test('desktop 1100 with sidebar and inspector: project card titles stay inside their cards', () => {
      assert.ok(desktop.cards.length >= 2);
      for (const card of desktop.cards) assert.ok(inside(card.textBox, card.box), `card title outside: ${JSON.stringify(card)}`);
    });
    await t.test('desktop 1100 with sidebar and inspector: line row parts stay inside the row', () => {
      assert.ok(desktop.lineCells.length >= 10);
      for (const cell of desktop.lineCells) {
        assert.ok(cell.box.right <= cell.rowRight + .5, `cell spills past row: ${JSON.stringify(cell)}`);
        assert.ok(inside(cell.textBox, cell.box), `cell text outside its box: ${JSON.stringify(cell)}`);
        if (cell.text === '施工中' || cell.text === '卡住') assert.equal(cell.clipped, false, `status text clipped: ${JSON.stringify(cell)}`);
      }
      assert.equal(desktop.horizontalOverflow, false, 'board page scrolls sideways');
    });
    await t.test('desktop 1100 with sidebar and inspector: pending row cells stay inside with ellipsis where designed', () => {
      assert.ok(desktop.pendingCells.length >= 10);
      for (const cell of desktop.pendingCells) {
        assert.ok(cell.box.right <= cell.rowRight + .5, `pending cell spills past row: ${JSON.stringify(cell)}`);
        assert.ok(cell.ellipsis || inside(cell.textBox, cell.box), `pending cell text outside: ${JSON.stringify(cell)}`);
      }
    });
    await t.test('desktop 1100 with sidebar and inspector: map counts stay inside the row', () => {
      assert.ok(desktop.mapHeads.length >= 1);
      for (const head of desktop.mapHeads) {
        if (head.small) assert.ok(head.small.box.height <= 24 && head.small.box.right <= head.row.right + .5, `map count wrapped or spills: ${JSON.stringify(head)}`);
      }
    });
    await t.test('desktop 1100 with sidebar and inspector: branch names stay inside the row and thread grid stacks', () => {
      assert.ok(desktop.branchRows.length >= 1);
      for (const row of desktop.branchRows) assert.ok(inside(row.name.textBox, row.row), `branch name outside: ${JSON.stringify(row)}`);
      assert.ok(desktop.threadGridLefts.length >= 2 && new Set(desktop.threadGridLefts.map(left => Math.round(left))).size === 1, `thread grid not single column: ${desktop.threadGridLefts}`);
    });
    await t.test('desktop: every small on the board page measures at least the aux tier', () => {
      assert.ok(desktop.smallFonts.length >= 6);
      for (const small of desktop.smallFonts) assert.ok(small.fontSize >= 12, `small below aux tier: ${JSON.stringify(small)}`);
    });
    await t.test('mobile 390: dashboard links and home-group messages stay inside', () => {
      assert.ok(mobile.links.length >= 3);
      for (const link of mobile.links) assert.ok(inside(link.textBox, link.box), `dashboard link text outside: ${JSON.stringify(link)}`);
      assert.ok(mobile.meta.length >= 4 && mobile.texts.length >= 2);
      for (const node of [...mobile.meta, ...mobile.texts]) assert.ok(inside(node.textBox, node.box), `home message text outside: ${JSON.stringify(node)}`);
      assert.equal(mobile.horizontalOverflow, false, 'mobile page scrolls sideways');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
