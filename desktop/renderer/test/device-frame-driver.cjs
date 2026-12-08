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
    ...[1100, 1440].flatMap(width => ['backend', 'backend-down', 'services-empty', 'services-status', 'services-alert', 'calls', 'balances', 'upgrade', 'delete', 'telegram-connected', 'login', 'devices', 'claude-accounts', 'accounts', 'providers', 'api-choice', 'auth-code', 'connection', 'global', 'phone'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...[960, 1100].flatMap(width => ['narrow-agents', 'narrow-usage'].map(kind => ({ platform: 'desktop', kind, width }))),
    ...['narrow-agents', 'narrow-browser'].map(kind => ({ platform: 'desktop', kind, width: 900 })),
    ...['dashboard', 'device', 'usage', 'calls', 'balances', 'upgrade', 'settings', 'nav', 'welcome', 'window-settings'].map(kind => ({ platform: 'mobile', kind, width: 390 })),
  ];
  const selectors = ['.mobile-dashboard-links button', '.mobile-dashboard-links button + button', '.mobile-device-links button', '.mobile-device-links button + button', '.mobile-agent-card', '.console-agent', '.mobile-usage-group', '.mobile-usage-group + .mobile-usage-group', '.mobile-settings section', '.mobile-settings button[aria-expanded]', '.mobile-nav', '.mobile-nav [aria-pressed=true]', '.mobile-pair-form', '.mobile-pair-form input', '.mobile-pair-form button', '.settings-tabs', '.window-setting-row', '.device-backend', '.device-start-failure', '.device-recovery-description', '.device-resources', '.usage-balances', '.usage-balance-old', '.resident-services', '.resident-services-list', '.resident-service-item', '.resident-service-actions button', '.resident-service-actions button:last-child', '.resident-services > [role=status].ui-state-empty', '.resident-services-notice', '.resident-services > [role=alert]', '.resident-service-log-box', '.usage-upgrade', '.usage-call', '.usage-call + .usage-call', '.usage-caller', '.device-provider-blocked-list li', '.device-provider-blocked-list li + li', '.device-provider-blocked-list .ui-button', '.telegram-connected', '.telegram-disconnect', '.login-option', '.login-option[aria-pressed=true]', '.login-option[aria-pressed]::after', '.login-connection-card[aria-pressed=true]::after', '.login-connection-card[aria-pressed=false]::after', '.login-provider-card::after', '.login-custom-provider', '.login-custom-provider + .login-custom-provider', '.login-api-choice', '.login-api-choice .ui-button', '.login-auth-box', '.login-auth-box .ui-button', '.login-connection-card', '.login-connection-card:not([aria-pressed=true])', '.login-connection-card[aria-pressed=true]', '.login-steps li>span', '.login-steps li:not([aria-current]):not(.passed)>span', '.login-steps li[aria-current]>span', '.settings-section', '.phone-section', '.device-table-scroll', '.usage-summary', '.usage-summary>div', '.device-agents th', '.usage-table th', '.ui-dialog', '.ui-field-control', '.mobile-contact-card'];
  try {
    for (const { platform, kind, width } of cases) {
      const mobile = platform === 'mobile', height = mobile ? 844 : width === 900 ? 600 : 1100, context = `${platform}-${kind}-${width}`;
      const storage = path.join(partitions, 'storage-' + context); fs.mkdirSync(storage); assert.equal(fs.readdirSync(storage).length, 0);
      report.storage.push({ context, path: storage }); const browserSession = session.fromPartition('persist:' + path.basename(storage)); assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, width, height, webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }); win.setContentSize(width, height);
      if (process.platform === 'win32') win.showInactive();
      win.webContents.on('console-message', event => report.console.push({ context, level: event.level, message: event.message }));
      const js = code => win.webContents.executeJavaScript(code, true);
      const capture = async () => { for (let attempt = 0; attempt < 20; attempt++) { const image = await win.webContents.capturePage(); const pixels = image.toBitmap(); if (pixels.some((value, index) => index % 4 !== 3 && value < 200)) return image.toPNG(); await delay(100); } throw Error(context + ' screenshot stayed blank'); };
      const wait = async condition => { for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); } const state = await js('new Promise(resolve=>{const state={visibilityState:document.visibilityState,hasFocus:document.hasFocus(),scrollY,innerHeight,usageRect:document.querySelector(".device-usage")?.getBoundingClientRect().toJSON()||null,usageCalls:window.deviceFrameUsageCalls?{...window.deviceFrameUsageCalls}:"unavailable"};let frames=0,done=false;const frame=()=>{if(done)return;frames++;requestAnimationFrame(frame)};requestAnimationFrame(frame);setTimeout(()=>{done=true;resolve({...state,rAFFramesInOneSecond:frames})},1000)})'); throw Error(context + ' not ready: ' + condition + '\n' + JSON.stringify(state) + '\n' + await js('document.body.innerText')); };
      const click = async (selector, text) => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); const ok = await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>${text ? `n.textContent.includes(${JSON.stringify(text)})` : 'true'});if(!n)return false;n.click();return true})()`); assert.ok(ok, selector + ' ' + text); await delay(60); };
      const full = kind.startsWith('narrow') || kind === 'nav';
      await win.loadFile(path.join(scene, platform, full ? 'app.html' : 'gallery.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3'); await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.deepEqual(await js('deviceInitialStorage'), { local: 0, session: 0 }); await wait('!!document.querySelector("#root>*")');
      if (kind.startsWith('narrow')) {
        await click('[data-window=primary] .window-select');
        await click('[aria-label="连接菜单"]');
        await click('[data-connection-device=local] .connection-device-name');
        await js('document.querySelector(".desktop:not([hidden]) .device-page").scrollTop=0');
        const consoleOpen = kind === 'narrow-agents' || width === 1100;
        if (await js('document.querySelector(".inspector-toggle")?.getAttribute("aria-expanded")') !== String(consoleOpen)) await click('.inspector-toggle');
        if (kind === 'narrow-agents') { await click('.right-inspector [role=tab]', 'Console'); await wait('!!document.querySelector(".inspector-console .console-agent")'); }
        else if (kind === 'narrow-browser') { await click('[aria-label=打开浏览器]'); await wait('!!document.querySelector(".desktop:not([hidden]) .side-panel")'); }
        else await wait('!!document.querySelector(".device-backend-state")');
        if (screenshots && kind === 'narrow-usage') {
          await js('document.fonts.ready');
          await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
          fs.writeFileSync(path.join(output, `${label}-${context}-device-top.png`), await capture());
          if (await js('!!document.querySelector(".desktop:not([hidden]) .resident-services")')) {
            await js('document.querySelector(".desktop:not([hidden]) .resident-services").scrollIntoView({block:"start"})');
            await delay(80);
            fs.writeFileSync(path.join(output, `${label}-${context}-device-services.png`), await capture());
          }
        }
      }
      const ready = { backend: '.device-backend-state', 'backend-down': '.device-start-failure', 'services-empty': '.resident-services > [role=status].ui-state-empty', 'services-status': '.resident-service-row', 'services-alert': '.resident-service-row', calls: '.usage-call', balances: '.usage-balance-old', upgrade: '.usage-upgrade', delete: '.device-provider-delete-dialog', 'telegram-connected': '.telegram-connected', login: '.login-option', devices: '.login-option', 'claude-accounts': '.login-claude-accounts', accounts: '.login-option', providers: '.login-custom-provider', 'api-choice': '.login-api-choice', 'auth-code': '.login-auth-box', connection: '.login-connection-card', global: '.settings-section', phone: '.phone-table', dashboard: '.mobile-dashboard-links', device: '.mobile-agent-card', usage: '.mobile-usage-group', settings: '.mobile-push', nav: '.mobile-nav', welcome: '.mobile-pair-form', 'window-settings': '.settings-tabs' }[kind];
      if (ready) await wait(`!!document.querySelector(${JSON.stringify(ready)})`);
      if (kind === 'backend') { await click('.resident-service-actions button'); await wait('!!document.querySelector(".resident-service-log-box")'); }
      if (kind === 'services-status' || kind === 'services-alert') { await click('.resident-service-actions button:last-child'); await click('.resident-service-dialog footer button', '确认重启'); await wait(`!!document.querySelector(${JSON.stringify(kind === 'services-alert' ? '.resident-services > [role=alert]' : '.resident-services-notice[role=status]')})`); }
      if (kind === 'delete') { await click('.device-provider-delete-dialog footer button', '确认删除'); await wait('!!document.querySelector(".device-provider-blocked-list")'); }
      if (kind === 'settings') await click('.mobile-settings button[aria-expanded]');
      if (kind === 'narrow-usage' || kind === 'narrow-browser') { await click('.desktop:not([hidden]) .device-tabs [id$="-device-tab-usage"]'); await js('document.querySelector(".device-usage").scrollIntoView()'); await wait('!!document.querySelector(".usage-table")'); }
      await js('document.fonts.ready'); await wait('document.getAnimations().every(a=>a.playState!=="running"||a.effect.getTiming().iterations===Infinity||a.timeline instanceof ScrollTimeline)');
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const item = await js(`(()=>{const style=(n,pseudo)=>{const s=getComputedStyle(n,pseudo),r=n.getBoundingClientRect();return{edges:['Top','Right','Bottom','Left'].map(edge=>({width:s['border'+edge+'Width'],color:s['border'+edge+'Color']})),shadow:s.boxShadow,background:s.backgroundColor,backgroundImage:s.backgroundImage,content:s.content,color:s.color,radius:s.borderRadius,padding:s.padding,width:r.width,height:r.height,x:r.x,y:r.y,overflowX:s.overflowX,visibility:s.visibility,scrollWidth:n.scrollWidth,clientWidth:n.clientWidth};};return{viewport:{width:innerWidth,height:innerHeight},surfaces:Object.fromEntries(${JSON.stringify(selectors)}.map(selector=>{const [base,pseudo]=selector.split('::'),n=document.querySelector(base);return[selector,n&&style(n,pseudo&&'::'+pseudo)];}).filter(([,n])=>n)),sections:[...document.querySelectorAll('.settings-section,.phone-section,.mcp-settings,.mobile-settings section')].map(n=>style(n)),nav:document.querySelector('.mobile-nav [aria-pressed=true]')&&style(document.querySelector('.mobile-nav [aria-pressed=true]')),text:document.body.innerText};})()`);
      item.context = context; item.file = `${label}-${context}.png`; assert.deepEqual(item.viewport, { width, height });
      if (kind.startsWith('narrow')) {
        item.layout = await js(`(()=>{const fit=root=>{const box=n=>n.getBoundingClientRect(),pane=box(root.querySelector('.conversation-pane')),right=[...root.querySelectorAll('.right-inspector,.side-panel')].filter(n=>n.checkVisibility()&&box(n).width>0).map(box),grids=[...root.querySelectorAll('.device-page .device-keys-row,.device-page .device-log-row,.usage-summary,.usage-tokens,.resident-service-row,.project-candidate-grid')].filter(n=>n.checkVisibility()).map(g=>[...g.children].filter(c=>c.checkVisibility()).map(box)),hits=(a,b)=>a.width&&b.width&&a.left<b.right-0.5&&b.left<a.right-0.5&&a.top<b.bottom-0.5&&b.top<a.bottom-0.5;return{documentWidth:document.documentElement.scrollWidth,windowWidth:innerWidth,rightEdge:Math.max(0,...right.map(r=>r.right)),spill:grids.flat().filter(r=>r.right>pane.right+0.5||r.left<pane.left-0.5).length,overlap:grids.flatMap(kids=>kids.flatMap((a,i)=>kids.slice(i+1).filter(b=>hits(a,b)))).length};},root=document.querySelector('.desktop:not([hidden])'),s=root.querySelector('.sidebar'),i=root.querySelector('.right-inspector'),table=${kind === 'narrow-agents' ? "root.querySelector('.inspector-console')" : "root.querySelector('.usage-table').parentElement"};table.scrollIntoView({block:'start'});const before=table.scrollLeft;table.scrollLeft=50;return{sidebarWidth:s.getBoundingClientRect().width,sidebarVisibility:getComputedStyle(s).visibility,inspectorWidth:i.getBoundingClientRect().width,inspectorOpen:root.querySelector('.inspector-toggle').getAttribute('aria-expanded'),rootClass:root.className,visibility:getComputedStyle(table).visibility,scrollWidth:table.scrollWidth,clientWidth:table.clientWidth,scrollLeft:table.scrollLeft,before,browserOpen:!!root.querySelector('.side-panel')?.checkVisibility(),...fit(root)};})()`);
        assert.equal(item.layout.visibility, 'visible'); const rightWidth = item.layout.inspectorOpen === 'true' ? 360 : item.layout.browserOpen ? 480 + 20 : 0, folds = rightWidth > 0 && width < 268 + rightWidth + 560; assert.equal(item.layout.sidebarVisibility, folds ? 'hidden' : 'visible'); assert.ok(folds || item.layout.sidebarWidth > 0);
        assert.equal(item.layout.inspectorOpen, String(kind === 'narrow-agents' || width === 1100));
        if (item.layout.scrollWidth > item.layout.clientWidth) assert.ok(item.layout.scrollLeft > item.layout.before);
        await delay(100);
      }
      if (screenshots) fs.writeFileSync(path.join(output, item.file), await capture());
      const targets = kind === 'backend' ? ['.device-resources', '.resident-services'] : kind === 'providers' ? ['.login-custom-providers', '.login-other-providers'] : kind === 'window-settings' ? ['.settings-tab-pages'] : kind === 'device' ? ['.mobile-device-links'] : [];
      item.extraFiles = [];
      for (const target of targets) { await js(`document.querySelector(${JSON.stringify(target)}).scrollIntoView({block:'start'})`); await delay(80); const file = `${label}-${context}-${target.slice(1)}.png`; if (screenshots) fs.writeFileSync(path.join(output, file), await capture()); item.extraFiles.push(file); }
      const focusSelector = { dashboard: '.mobile-dashboard-links button', welcome: '.mobile-pair-form input', connection: '.login-connection-card', login: '.login-option', 'services-status': '.resident-service-actions button' }[kind];
      if (focusSelector) {
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        item.focus = await js(`(()=>{const n=document.querySelector(${JSON.stringify(focusSelector)});n.focus();const s=getComputedStyle(n);return{visible:n.matches(':focus-visible'),shadow:s.boxShadow,outline:s.outlineStyle,border:s.borderColor}})()`);
      }
      report.samples.push(item); console.log(context); win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n => n.level === 'error'), [], 'real Console has no errors');
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
