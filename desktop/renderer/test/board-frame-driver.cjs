const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = async function ({ scene, output, label, screenshots }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], console: [], storage: [] }, delay = ms => new Promise(r => setTimeout(r, ms));
  app.on('window-all-closed', () => {}); await app.whenReady();
  const partitions = path.join(userData, 'Partitions'); fs.mkdirSync(partitions); let win;
  const cases = [
    ...[1100, 1440].flatMap(width => ['dashboard', 'projects', 'empty', 'error', 'active', 'queued', 'pending', 'thread', 'discussion-error', 'idea', 'queue', 'forward', 'settings', 'private', 'watches', 'watch-narrow', 'scan', 'prefix', 'inspector-projects', 'inspector-active', 'inspector-pending', 'system', 'interjection', 'meeting'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...['pending', 'lines', 'detail', 'reply', 'system', 'meeting', 'orders', 'detail-long-log'].map(kind => ({ platform: 'mobile', kind, width: 390 })),
    { platform: 'desktop', kind: 'thread-long-log', width: 1440 },
  ];
  const selectors = ['.board-state', label === 'before' ? '.board-state.error h2' : '.board-state [role=alert] h2', '.badge', '.badge.thread-blocked', '.badge.thread-waiting', '.badge.queue', '.board-nav button', '.board-nav button.active', '.metric', '.board-summary-row', '.discussion-card', '.discussion-head', '.discussion-retry', '.thread-head', '.box', '.queue-window-list', '.idea-state-panel', '.pending-table', '.pending-head', '.pending-row-wrap', '.ask-reply-open', '.setting-box', '.board-callout', '.stepper', '.private-row', '.watch-status', '.watch-row', '.watch-table td', '.project-dialog', '.project-dialog .project-candidate', '.project-dialog .close-button', '.project-dialog .project-candidate-footer button', '.project-dialog [role=alert] button', '.project-dialog [role=alert]', '.project-dialog input', '.project-card', '.project-fold', '.project-candidate', '.project-candidate-footer button', '.project-drop-zone', '.project-drop-zone button', '.thread-goto-button', '.thread-actions-select', '.mini-project-card', '.active-thread-card', '.inspector-pending', '.inspector-pending button', '.inspector-board-tabs button', '.inspector-board-tabs button.active', '.dashboard-card', '.home-system-full', '.home-system>button', '.group-interjection-senders', '.ui-dialog', '.meeting-room', '.meeting-room-actions button', '.meeting-conclusion', '.composer', '.mobile-board-card', '.mobile-thread-head', '.mobile-thread-plan', '.mobile-thread-plan li', '.mobile-thread-log', '.thread-log-more button', '.mobile-pending-actions', '.mobile-board-boundary', '.mobile-reply-cc label', '.mobile-reply-cc input', '.mobile-ask-reply blockquote', '.mobile-ask-reply textarea', '.group-order-card', '.board-pending', '.board-crumbs'];
  try {
    for (const { platform, kind, width } of cases) {
      const mobile = platform === 'mobile', height = mobile ? 844 : 1100, context = `${platform}-${kind}-${width}`;
      let moreButton = null;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const capture = async () => { for (let attempt = 0; attempt < 20; attempt++) { const image = await win.webContents.capturePage(); const pixels = image.toBitmap(); if (pixels.some((value, index) => index % 4 !== 3 && value < 200)) return image.toPNG(); await delay(100); } throw Error(context + ' screenshot stayed blank'); };
      const wait = async condition => { for (let i = 0; i < 180; i++) { if (await js(condition)) return; await delay(25); } throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText')); };
      const click = async (selector, text) => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); const ok = await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>${text ? `n.textContent.includes(${JSON.stringify(text)})` : 'true'});if(!n)return false;n.click();return true})()`); assert.ok(ok, selector + ' ' + text); await delay(60); };
      await win.loadFile(path.join(scene, platform, kind === 'dashboard' ? 'app.html' : 'gallery.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.deepEqual(await js('boardInitialStorage'), { local: 0, session: 0 }); await wait('!!document.querySelector("#root>*")');
      const ready = { dashboard: '.dashboard-card', projects: '.project-card', empty: '.board-state', error: label === 'before' ? '.board-state.error' : '.board-state [role=alert]', active: '.board-summary-row', queued: '.board-summary-row', pending: mobile ? '.mobile-pending-card' : '.pending-table', thread: '.thread-head', 'discussion-error': '.discussion-head', idea: '.idea-detail', 'thread-long-log': '.thread-log-line', 'detail-long-log': '.mobile-thread-log', queue: '.thread-actions-select', forward: '.thread-actions-select', settings: '.setting-box input', private: '.private-row', watches: '.watch-row', 'watch-narrow': '.watch-row', scan: '.project-drop-zone button', prefix: '.project-dialog input', lines: '.mobile-thread-card', detail: '.mobile-thread-log', reply: '.mobile-reply-cc label', system: '.home-system>button', interjection: '.group-interjection-entry', meeting: '.meeting-room-actions', orders: '.group-order-card' }[kind] || '.inspector-board-tabs';
      await wait(`!!document.querySelector(${JSON.stringify(ready)})`);
      if (kind === 'projects') await click('.project-fold');
      if (kind === 'scan') { await click('.project-drop-zone button'); await wait('!!document.querySelector(".project-folder-scan-dialog .close-button")'); }
      if (kind === 'prefix') { await click('.project-dialog button[type=submit]'); await wait('!!document.querySelector(".project-dialog [role=alert] button")'); }
      if (kind === 'system') await click('.home-system>button');
      if (kind === 'interjection') { await click('.group-interjection-entry'); await wait('!!document.querySelector(".group-interjection-senders")'); }
      if (kind === 'discussion-error') { await click('.discussion-head'); await wait('!!document.querySelector(".discussion-retry")'); }
      if ((kind === 'thread-long-log' || kind === 'detail-long-log') && label === 'after') {
        moreButton = await js('(()=>{const b=document.querySelector(".thread-log-more button");if(!b)return null;const r=b.getBoundingClientRect();return{width:r.width,height:r.height}})()');
        await click('button', '更早的日志');
        await wait('document.body.innerText.includes("讨论日志第 1 条")');
        await js('document.querySelector(".thread-log-line, .mobile-thread-log").scrollIntoView({block:"start"})');
      }
      if (kind === 'queue' || kind === 'forward') {
        await wait('document.querySelector(".thread-actions-select")?.value === "desk"');
        await click('.thread-actions-row button', kind === 'queue' ? '开副窗聊' : '和主窗聊');
        await wait(`!!document.querySelector('${kind === 'queue' ? '.queue-window-list' : '.thread-goto-button'}')`);
      }
      if (kind === 'inspector-projects') { await click('.inspector-board-tabs button', '项目'); await wait('!!document.querySelector(".mini-project-card")'); }
      if (kind === 'inspector-active' || kind === 'inspector-pending') { await click('.inspector-board-tabs button', kind === 'inspector-active' ? '施工中' : '待拍板'); await wait(`!!document.querySelector('${kind === 'inspector-active' ? '.active-thread-card' : '.inspector-pending'}')`); }
      if (kind === 'queue') await js('document.querySelector(".idea-state-panel").scrollIntoView({block:"end"})');
      await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)');
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const read = async () => js(`(()=>{const style=n=>{const s=getComputedStyle(n),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),border:s.borderTopWidth,left:s.borderLeftWidth,bottomBorder:s.borderBottomWidth,shadow:s.boxShadow,background:s.backgroundColor,color:s.color,radius:s.borderRadius,padding:s.padding,paddingLeft:s.paddingLeft,width:r.width,height:r.height,x:r.x,y:r.y,bottom:r.bottom,outline:s.outlineStyle};};return{viewport:{width:innerWidth,height:innerHeight},surfaces:Object.fromEntries(${JSON.stringify(selectors)}.map(selector=>{const n=document.querySelector(selector);return[selector,n&&style(n)];}).filter(([,n])=>n)),allCards:[...document.querySelectorAll('.box,.mobile-board-card,.board-summary-row,.private-row,.project-dialog .project-candidate')].map(style),text:document.body.innerText};})()`);
      const item = await read(); item.context = context; item.file = `${label}-${context}.png`; assert.deepEqual(item.viewport, { width, height });
      if (moreButton) item.moreButton = moreButton;
      item.noHScroll = await js('document.documentElement.scrollWidth <= innerWidth');
      if (kind === 'scan') item.closeCircle = await js(`(()=>{const s=getComputedStyle(document.querySelector('.close-button'),'::before');return{border:s.borderTopWidth,radius:s.borderRadius,width:s.width,height:s.height}})()`);
      if (screenshots) fs.writeFileSync(path.join(output, item.file), await capture());
      if (kind === 'detail') {
        item.extraFiles = [];
        for (const [section, selector] of [['plan', '.mobile-thread-plan'], ['pending', '.mobile-pending-card'], ['log', '.mobile-thread-log']]) {
          await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start'})`); await delay(80);
          const file = `${label}-${context}-${section}.png`; if (screenshots) fs.writeFileSync(path.join(output, file), await capture()); item.extraFiles.push(file);
        }
      }
      const hoverSelector = kind === 'dashboard' ? '.dashboard-card' : kind === 'projects' ? '.project-card' : null;
      if (hoverSelector) {
        await win.webContents.debugger.sendCommand('DOM.enable'); await win.webContents.debugger.sendCommand('CSS.enable');
        const { root } = await win.webContents.debugger.sendCommand('DOM.getDocument'); const { nodeId } = await win.webContents.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: hoverSelector });
        const edge = `getComputedStyle(document.querySelector(${JSON.stringify(hoverSelector)})).borderTopColor`, rest = await js(edge);
        await win.webContents.debugger.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
        for (let i = 0, last = rest; i < 120; i++) { await delay(25); const now = await js(edge); if (now !== rest && now === last) break; last = now; }
        item.hover = (await read()).surfaces[hoverSelector]; item.hoverFile = `${label}-${context}-hover.png`;
        if (screenshots) fs.writeFileSync(path.join(output, item.hoverFile), await capture());
      }
      const focusSelector = kind === 'projects' ? '.metric' : kind === 'scan' ? '.close-button' : kind === 'reply' ? 'textarea' : kind === 'thread' || kind === 'detail' ? '.discussion-head' : null;
      if (focusSelector) {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        item.focus = await js(`(()=>{const n=document.querySelector(${JSON.stringify(focusSelector)});n.focus();const s=getComputedStyle(n);return{visible:n.matches(':focus-visible'),shadow:s.boxShadow,outline:s.outlineStyle,border:s.borderColor}})()`);
      }
      report.samples.push(item); console.log(context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
