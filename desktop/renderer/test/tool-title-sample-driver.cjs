const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, output, label }) {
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
      win = new BrowserWindow({ show: false, width: 1440, height: 1400, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      const js = code => win.webContents.executeJavaScript(code, true);
      win.webContents.on('console-message', event => { if (/Error|failed|Refused/i.test(event.message)) report.errors.push({ platform, message: event.message }); });
      const wait = async selector => {
        for (let i = 0; i < 150 && !await js(`!!document.querySelector(${JSON.stringify(selector)})`); i++) await delay(20);
        if (!await js(`!!document.querySelector(${JSON.stringify(selector)})`)) throw Error('Missing ' + selector + ': ' + await js('document.body.innerText'));
      };
      const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(80); };
      for (const width of platform === 'desktop' ? [1440, 1100] : [390]) {
        win.setContentSize(width, 1400);
        for (const sample of ['collapsed', 'expanded', 'default']) {
          await win.loadFile(path.join(scene, platform, 'index.html'));
          await click(platform === 'desktop' ? '[data-window=sample] .window-select' : '.mobile-window');
          if (platform === 'desktop' && width === 1100) await click('.inspector-toggle');
          await wait('.turn-process-summary');
          if (sample !== 'default') {
            if (await js("!!document.querySelector('.turn-process-group>details:not([open])')")) await click('.turn-process-group>details>summary');
            await wait('.trace-block');
            await js("document.querySelectorAll('.trace-block[open]>summary').forEach(n=>n.click())"); await delay(80);
            if (sample === 'expanded') {
              await js("document.querySelectorAll('.trace-block>summary')[1].click();document.querySelectorAll('.trace-block>summary')[9].click()"); await delay(80);
            }
          }
          await js('document.fonts.ready'); await delay(80);
          if (platform === 'mobile') {
            await js('Promise.all(document.querySelector(".mnav-current").getAnimations().map(animation=>animation.finished.catch(()=>{})))'); await delay(20);
            assert.equal(await js('!!document.querySelector(".mnav-under")'), false);
          }
          await js("document.querySelector('.conversation-content,.mobile-messages').scrollTop=0");
          const measurement = await js(`(()=>{
            const rect=n=>n?.getBoundingClientRect().toJSON();
            const cards=[...document.querySelectorAll('.trace-block')].map(card=>{
              const summary=card.querySelector('summary'),title=summary.children[1],outcome=card.querySelector('.trace-outcome'),chevron=card.querySelector('.trace-chevron'),style=getComputedStyle(title);
              const range=document.createRange();range.selectNodeContents(title);
              return{box:rect(card),visible:card.checkVisibility(),open:card.open,title:title.textContent,tooltip:title.getAttribute('aria-description'),titleBox:rect(title),textBox:range.getBoundingClientRect().toJSON(),textLines:range.getClientRects().length,whiteSpace:style.whiteSpace,overflow:style.overflow,textOverflow:style.textOverflow,clientWidth:title.clientWidth,scrollWidth:title.scrollWidth,outcome:outcome?.textContent,outcomeBox:rect(outcome),chevronBox:rect(chevron),mark:summary.querySelector('.trace-indicator').textContent,input:card.querySelector('.trace-command')?.textContent,output:card.querySelector('.trace-output pre:last-child')?.textContent};
            });
            return{width:innerWidth,height:innerHeight,sidebar:document.querySelector('.sidebar')?.getBoundingClientRect().width,inspector:document.querySelector('.right-inspector')?.getBoundingClientRect().width,inspectorOpen:!!document.querySelector('.inspector-open'),cards,activity:document.querySelector('.activity-indicator')?.textContent,summary:document.querySelector('.turn-process-summary')?.textContent,overflow:document.documentElement.scrollWidth>innerWidth};
          })()`);
          const name = `${label}-${platform}-${width}-${sample}`;
          fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
          const bounds = await js(`(()=>{const target=${sample === 'default' ? "document.querySelector('.chat-message.assistant-message')" : "document.querySelectorAll('.trace-block')[1]"};target.scrollIntoView({block:'nearest'});const r=target.getBoundingClientRect();if(r.width<=0||r.height<=0||r.top<0||r.bottom>innerHeight)throw Error('Sample clipped: '+JSON.stringify(r.toJSON()));const x=Math.max(0,Math.floor(r.x)-12),y=Math.max(0,Math.floor(r.y)-12);return{x,y,width:Math.min(innerWidth-x,Math.ceil(r.right)+12-x),height:Math.min(innerHeight-y,Math.ceil(r.bottom)+12-y)}})()`);
          fs.writeFileSync(path.join(output, name + '-focus.png'), (await win.webContents.capturePage(bounds)).toPNG());
          report.samples.push({ platform, sample, file: name + '.png', focus: name + '-focus.png', ...measurement });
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
