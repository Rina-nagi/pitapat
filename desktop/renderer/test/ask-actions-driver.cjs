const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

async function readActionStates(win, selector, output, context, wait) {
  const js = code => win.webContents.executeJavaScript(code, true), cdp = win.webContents.debugger;
  const group = `document.querySelector(${JSON.stringify(selector)}).querySelector('.ask-actions, .inspector-pending-actions')`;
  const agree = `[...${group}.querySelectorAll('button')].find(n=>n.textContent==='同意')`;
  const read = () => js(`(()=>{const group=${group},r=group.getBoundingClientRect();return{rect:{x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height)},buttons:[...group.querySelectorAll('button')].map(n=>{const s=getComputedStyle(n);return{text:n.textContent,disabled:n.disabled,hover:n.matches(':hover'),active:n.matches(':active'),focus:n.matches(':focus-visible'),focused:n===document.activeElement,background:s.backgroundColor,color:s.color,shadow:s.boxShadow,opacity:s.opacity}})}})()`);
  const states = {};
  const capture = async state => {
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    states[state] = await read(); states[state].file = `${context}-actions-${state}.png`;
    fs.writeFileSync(path.join(output, states[state].file), (await win.webContents.capturePage(states[state].rect)).toPNG());
  };
  const key = async (name, code, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await cdp.sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, modifiers, ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
  };
  await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await js(`${agree}.scrollIntoView({block:'center'})`);
  const count = await js('askSample.posts.length'); await capture('normal');
  const point = await js(`(()=>{const r=(${agree}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await capture('hover'); assert.ok(states.hover.buttons.find(n => n.text === '同意').hover, context + ' real hover');
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
  await capture('pressed'); assert.ok(states.pressed.buttons.find(n => n.text === '同意').active, context + ' real press');
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0, buttons: 1 });
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: 'left', buttons: 0, clickCount: 1 });
  assert.equal(await js('askSample.posts.length'), count, context + ' cancelled press sends nothing');
  assert.equal(await js(`document.activeElement===(${agree})`), true, context + ' pointer focused the action');
  await key('Tab', 9, 8); await key('Tab', 9);
  await capture('keyboard-agree');
  assert.ok(states['keyboard-agree'].buttons.some(n => n.text === '同意' && n.focused && n.focus && n.shadow !== 'none'), context + ' real Tab reaches agree with a focus ring');
  await key('Tab', 9); await capture('keyboard-dismiss');
  assert.ok(states['keyboard-dismiss'].buttons.some(n => n.text === '收起' && n.focused && n.focus && n.shadow !== 'none'), context + ' real Tab reaches dismiss with a focus ring');
  await key('Tab', 9, 8);
  assert.equal(await js(`document.activeElement===(${agree})`), true, context + ' keyboard is on agree before Enter');
  await js('askSample.hold=true'); await key('Enter', 13);
  await wait(`[...${group}.querySelectorAll('button')].filter(n=>['同意','收起'].includes(n.textContent)).every(n=>n.disabled)`);
  await capture('disabled');
  assert.equal(states.disabled.buttons.find(n => ['回复', '补充回复'].includes(n.text)).disabled, false, context + ' opening reply is not a submit');
  assert.equal(await js('askSample.posts.length'), count + 1, context + ' keyboard agreement submits once');
  assert.deepEqual(await js('askSample.posts.at(-1).body'), { to: 'frontend', cc: [], text: '同意' });
  return states;
}

module.exports = async function ({ scene, output }) {
  const home = path.join(scene, 'native-home'), userData = path.join(scene, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), userData);
  const report = { paths: { home, userData }, samples: [], console: [] };
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let win;
  try {
    for (const [platform, kind] of [['desktop', 'pending'], ['desktop', 'thread'], ['desktop', 'inspector'], ['mobile', 'pending'], ['mobile', 'sending'], ['mobile', 'error'], ['mobile', 'legacy'], ['desktop', 'narrow'], ['mobile', 'long']]) {
      const mobile = platform === 'mobile', context = `${platform}-${kind}`, width = mobile ? 390 : kind === 'narrow' ? 620 : 1440;
      const browserSession = session.fromPartition('persist:storage-' + context);
      win = new BrowserWindow({ show: false, width, height: mobile ? 844 : 1100,
        webPreferences: { session: browserSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      win.setContentSize(width, mobile ? 844 : 1100);
      console.log('starting ' + context);
      win.webContents.debugger.on('message', (_, method, params) => {
        if (method === 'Runtime.exceptionThrown') report.console.push({ context, type: 'error', text: params.exceptionDetails.text });
        if (method === 'Log.entryAdded') report.console.push({ context, type: params.entry.level, text: params.entry.text });
        if (method === 'Runtime.consoleAPICalled') report.console.push({ context, type: params.type, text: params.args.map(arg => arg.value).join(' ') });
      });
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => {
        for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(25); }
        throw Error(context + ' not ready: ' + condition + '\n' + await js('document.body.innerText'));
      };
      const actionSelector = mobile ? '.mobile-pending-card' : kind === 'thread' ? '.pending-question' : kind === 'inspector' ? '.inspector-pending' : '.pending-row-wrap';
      const click = label => js(`(()=>{const card=document.querySelector(${JSON.stringify(actionSelector)});const button=[...card.querySelectorAll('button')].find(n=>n.textContent===${JSON.stringify(label)});if(!button)throw Error('missing action');button.click();})()`);
      await win.loadFile(path.join(scene, platform, 'index.html'), { query: { case: kind, platform } });
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Runtime.enable');
      await win.webContents.debugger.sendCommand('Log.enable');
      assert.deepEqual(await js('askInitialStorage'), { local: 0, session: 0 });
      if (kind === 'inspector') {
        await wait('!!document.querySelector(".inspector-board-tabs")');
        await js('[...document.querySelectorAll(".inspector-board-tabs button")].find(n=>n.textContent==="待拍板").click()');
      }
      await wait(`!!document.querySelector(${JSON.stringify(actionSelector)})`);
      await js('console.warn("ask-sample-console-control")');
      if (kind === 'sending' || kind === 'error') {
        await click('同意');
        await wait(kind === 'sending' ? 'document.querySelector(".mobile-pending-card button:disabled") !== null' : 'document.body.innerText.includes("后台暂时没有递出去，请再试一次")');
        if (kind === 'sending') {
          assert.equal(await js('[...document.querySelector(".mobile-pending-card").querySelectorAll("button")].filter(n=>["同意","收起"].includes(n.textContent)).every(n=>n.disabled)'), true);
          await click('同意'); assert.equal(await js('askSample.posts.length'), 1);
        }
      }
      await js(`document.querySelector(${JSON.stringify(actionSelector)}).scrollIntoView({block:'center'})`);
      await js('document.fonts.ready'); await delay(100);
      const sample = await js(`(()=>{const card=document.querySelector(${JSON.stringify(actionSelector)}),buttons=[...card.querySelectorAll('button')];return{viewport:{width:innerWidth,height:innerHeight},text:card.innerText,buttons:buttons.map(n=>{const r=n.getBoundingClientRect();return{text:n.textContent,disabled:n.disabled,width:r.width,height:r.height,x:r.x,right:r.right}}),noHScroll:document.documentElement.scrollWidth<=innerWidth,posts:askSample.posts};})()`);
      assert.equal(sample.buttons.some(button => button.text === '收起'), kind !== 'legacy');
      assert.match(sample.text, /前端鼠/);
      sample.context = context; sample.file = context + '.png';
      fs.writeFileSync(path.join(output, sample.file), (await win.webContents.capturePage()).toPNG());
      if (!sample.noHScroll) {
        sample.overflow = await js('[...document.querySelectorAll("body *")].map(n=>({tag:n.tagName,class:n.className,right:n.getBoundingClientRect().right,width:n.getBoundingClientRect().width})).filter(n=>n.right>innerWidth)');
        report.samples.push(sample);
      }
      assert.equal(sample.noHScroll, true, context + ' stays inside the viewport');
      if (kind === 'pending') {
        await click('同意'); await wait('document.body.innerText.includes("没递到")');
        assert.deepEqual(await js('askSample.posts[0]'), { route: '/api/asks/ASK-1/reply', body: { to: 'frontend', cc: [], text: '同意' } });
        await click('收起'); await wait(`document.querySelectorAll(${JSON.stringify(actionSelector)}).length===1`);
        sample.exercised = await js('askSample.posts');
      }
      if (['pending', 'thread', 'inspector'].includes(kind)) sample.states = await readActionStates(win, actionSelector, output, context, wait);
      report.samples.push(sample); console.log('captured ' + context);
      win.destroy(); win = null; await browserSession.clearStorageData(); await browserSession.closeAllConnections();
    }
    assert.ok(report.console.some(entry => entry.text === 'ask-sample-console-control'));
    assert.deepEqual(report.console.filter(entry => entry.type === 'error'), []);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally { win?.destroy(); fs.writeFileSync(path.join(output, 'readback.json'), JSON.stringify(report, null, 2)); app.exit(report.error ? 1 : 0); }
};
