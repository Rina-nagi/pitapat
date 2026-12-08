const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, output, label, scenes }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData);
  app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData);
  assert.ok(paths.home.startsWith(scene + path.sep) && paths.userData.startsWith(scene + path.sep));
  console.log(JSON.stringify({ paths }));
  const report = { label, paths, samples: [], errors: [] };
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    for (const platform of ['desktop', 'mobile']) {
      win = new BrowserWindow({ show: false, width: 1440, height: 1000, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      const js = code => win.webContents.executeJavaScript(code, true);
      win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push({ platform, message: event.message }); });
      const wait = async selector => {
        for (let i = 0; i < 150 && !await js(`!!document.querySelector(${JSON.stringify(selector)})`); i++) await delay(20);
        if (!await js(`!!document.querySelector(${JSON.stringify(selector)})`)) throw Error('Missing ' + selector + ': ' + await js('document.body.innerText'));
      };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(80); };
      for (const width of platform === 'desktop' ? [1440, 1100] : [390]) {
        win.setContentSize(width, 1000);
        for (const sample of scenes) {
          if (sample === 'tool-terminal' && width === 1440) continue;
          await win.loadFile(path.join(scene, platform, 'index.html'), { query: { scene: sample } });
          const ready = platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-window';
          await wait(ready);
          if (sample.startsWith('meeting-')) {
            const nav = platform === 'desktop' ? '.tabs button' : '.mobile-nav button';
            await js(`[...document.querySelectorAll(${JSON.stringify(nav)})].find(n=>n.textContent==='group').click()`); await delay(80);
            const selector = platform === 'desktop' ? '.sidebar button.session' : '.mobile-group-row';
            await wait(selector);
            await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.includes('工单群')).click()`); await delay(80);
            await wait('.meeting-request-card');
          } else await click(ready);
          if (platform === 'desktop' && width === 1100) await click('.inspector-toggle');
          if (sample === 'tool-terminal') {
            if (platform === 'desktop') await click('[aria-label="切换到终端"]');
            else { await click('.mobile-header button[aria-label="窗口菜单"]'); await wait('[role="menuitem"]'); await js(`[...document.querySelectorAll('[role="menuitem"]')].find(n=>n.textContent==='终端看板').click()`); await delay(80); }
            await wait('.terminal-board .approval-card');
            await js("document.querySelector('.approval-card').scrollIntoView({block:'nearest'})");
          }
          if (sample === 'tool-error') { await click('.approval-actions button'); await wait('.approval-card [role=alert]'); }
          if (sample === 'process-expanded') await click('.turn-process-group>details>summary');
          if (sample.startsWith('meeting-editor-')) {
            await click('.meeting-request-actions button:nth-child(2)'); await wait('.meeting-request-dialog[open]');
            if (sample === 'meeting-editor-error') { await click('.meeting-request-dialog button[type=submit]'); await wait('.meeting-request-dialog [role=alert]'); }
            else { await js('window.disconnectMeeting()'); await wait('.meeting-request-dialog [role=status]'); }
          }
          await js('document.fonts.ready'); await delay(80);
          const measurement = await js(`(()=>{
            const rect=n=>n.getBoundingClientRect().toJSON();
            const cards=[...document.querySelectorAll('.approval-card,.meeting-request-card')].map(card=>({
              kind:card.matches('.approval-card')?'tool':'meeting',box:rect(card),background:getComputedStyle(card).backgroundColor,
              buttons:[...card.querySelectorAll('.approval-actions>button,.meeting-request-actions>button')].map(button=>{
                const range=document.createRange();range.selectNodeContents(button);const s=getComputedStyle(button);
                return{text:button.textContent,box:rect(button),textBox:range.getBoundingClientRect().toJSON(),clipped:button.scrollWidth>button.clientWidth,fontSize:s.fontSize,lineHeight:s.lineHeight,radius:s.borderRadius,disabled:button.disabled};
              }),
              heading:card.querySelector('h3')?getComputedStyle(card.querySelector('h3')).fontSize:null,
              error:card.querySelector('[role=alert]')?.textContent,result:card.querySelector('[role=status],.approval-result,.meeting-request-outcome')?.textContent,
            }));
            const group=document.querySelector('.turn-process-group');
            return{width:innerWidth,sidebar:document.querySelector('.sidebar')?.getBoundingClientRect().width,inspector:document.querySelector('.right-inspector')?.getBoundingClientRect().width,inspectorOpen:!!document.querySelector('.inspector-open'),cards,
              process:group?{open:group.querySelector('details').open,summary:group.querySelector('summary').textContent,traces:[...group.querySelectorAll('.trace-block')].map(n=>({status:[...n.classList].find(c=>c!=='trace-block'),visible:n.checkVisibility()})),retryVisible:[...group.querySelectorAll('.turn-process-items .flow-retry')].filter(n=>n.checkVisibility()).length}:null,
              dialog:document.querySelector('.meeting-request-dialog[open]')?{box:rect(document.querySelector('.meeting-request-dialog')),error:document.querySelector('.meeting-request-dialog [role=alert]')?.textContent,result:document.querySelector('.meeting-request-dialog [role=status]')?.textContent}:null,
              overflow:document.documentElement.scrollWidth>innerWidth};
          })()`);
          const name = `${label}-${platform}-${width}-${sample}`;
          fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
          const target = sample.startsWith('meeting-editor-') ? '.meeting-request-dialog' : sample.startsWith('meeting-') ? '.meeting-request-card' : sample.startsWith('tool-') ? '.approval-card' : '.chat-message.assistant-message';
          const bounds = await js(`(()=>{const r=document.querySelector(${JSON.stringify(target)}).getBoundingClientRect();if(r.width<=0||r.height<=0||r.top<0||r.bottom>innerHeight)throw Error('Sample clipped: '+JSON.stringify(r.toJSON()));const x=Math.max(0,Math.floor(r.x)-12),y=Math.max(0,Math.floor(r.y)-12);return{x,y,width:Math.min(innerWidth-x,Math.ceil(r.right)+12-x),height:Math.min(innerHeight-y,Math.ceil(r.bottom)+12-y)}})()`);
          fs.writeFileSync(path.join(output, name + '-focus.png'), (await win.webContents.capturePage(bounds)).toPNG());
          if (sample === 'incomplete') {
            await click('.turn-process-group>details>summary');
            await wait('.turn-process-item .trace-block.incomplete');
            measurement.process.expandedTraces = await js("[...document.querySelectorAll('.turn-process-item .trace-block')].map(n=>({status:[...n.classList].find(c=>c!=='trace-block'),visible:n.checkVisibility()}))");
          }
          report.samples.push({ platform, width, sample, file: name + '.png', focus: name + '-focus.png', ...measurement });
          console.log(name);
        }
      }
      win.destroy(); win = null;
    }
  } catch (error) { report.error = error.stack; console.error(error); }
  finally {
    fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify(report, null, 2));
    if (win) win.destroy(); app.exit(report.error ? 1 : 0);
  }
};
