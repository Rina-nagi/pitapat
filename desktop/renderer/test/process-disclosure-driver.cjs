const { app, BrowserWindow } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const dir = process.argv[2], rows = [], errors = [], output = process.env.PROCESS_SCREENSHOT_DIR;
const home = path.join(dir, 'home'), user = path.join(dir, 'user');
mkdirSync(home); mkdirSync(user);
if (output) mkdirSync(output, { recursive: true });
app.setPath('home', home); app.setPath('userData', user);
let w, step = 'isolation';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = source => w.webContents.executeJavaScript(source, true);
const act = async source => { await js(source); await delay(80); };
const tool = index => `[...document.querySelectorAll('.trace-block')].find(n=>n.querySelector('.trace-title').textContent==='Tool ${index}')`;
const check = async (name, expression) => {
  step = name;
  const result = await js(expression);
  const state = result ? null : await js(`(()=>({details:[...document.querySelectorAll('.turn-process-group>details')].map(n=>({open:n.open,animations:n.getAnimations({subtree:true}).map(a=>({state:a.playState,time:a.currentTime}))})),traces:document.querySelectorAll('.trace-block').length,ratio:devicePixelRatio,layout:['.turn-process-summary','.process-summary-mark','.trace-title','.trace-outcome'].map(s=>{const n=document.querySelector(s);return n&&{selector:s,rect:n.getBoundingClientRect().toJSON(),scrollWidth:n.scrollWidth,clientWidth:n.clientWidth,overflow:getComputedStyle(n).textOverflow}})}))()`);
  assert.equal(result, true, name + ': ' + JSON.stringify(state));
};
const shot = async name => {
  if (!output) return;
  w.webContents.invalidate(); await delay(200);
  writeFileSync(path.join(output, `${name}.png`), (await w.webContents.capturePage()).toPNG());
};
app.whenReady().then(async () => {
  let report;
  try {
    assert.equal(app.getPath('home'), home); assert.equal(app.getPath('userData'), user);
    w = new BrowserWindow({ show: false, useContentSize: true, width: 900, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    w.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
    await w.loadFile(path.join(dir, 'index.html'));
    for (const [mobile, count, legacy] of [[true, 1, false], [true, 2, false], [false, 2, false], [false, 1, false], [true, 2, true], [false, 2, true]]) {
      const name = `${mobile ? 'mobile' : 'desktop'}-${count}-${legacy ? 'legacy' : 'timeline'}`;
      w.setContentSize(mobile ? 390 : 1100, 844);
      await act(`start(${mobile},${count},${legacy})`);
      await check(`${name}: one closed row`, `document.querySelectorAll('.turn-process-summary').length===1&&!document.querySelector('.turn-process-group>details').open&&!document.querySelector('.turn-process-item,.trace-block')`);
      await check(`${name}: actual current tool replaces generic activity`, `document.querySelector('.turn-process-summary .trace-title').textContent==='Tool ${count - 1}'&&!document.querySelector('.turn-process-summary .activity-indicator')&&!document.querySelector('.turn-process-chevron')`);
      await shot(`${name}-default`);
      await act('document.querySelector(".turn-process-summary").click()'); await delay(220);
      await check(`${name}: expanded tools start closed`, `document.querySelectorAll('.trace-block').length===${count}&&[...document.querySelectorAll('.trace-block')].every(n=>!n.open&&n.checkVisibility())`);
      await act(`${tool(0)}.querySelector('summary').click()`);
      const opened = `(()=>{const n=${tool(0)};return streaming()&&n.open&&n.checkVisibility()&&n.querySelector('.trace-output').checkVisibility()})()`;
      await check(`${name}: manual open`, opened);
      await act('update(0,"start","incremental output")');
      await check(`${name}: incremental output keeps choice`, opened);
      if (count === 2) {
        await act('update(1,"end","other tool complete")');
        await check(`${name}: other completion keeps choice and visibility`, opened);
      }
      await act('update(0,"end","own output complete")');
      await check(`${name}: own completion keeps choice and visibility`, opened);
      await shot(`${name}-expanded`);
      await act('document.querySelector(".turn-process-summary").click()');
      for (let i = 0; i < 200 && await js('document.querySelector(".turn-process-group>details").open'); i++) await delay(25);
      await check(`${name}: closing process hides all details`, `!document.querySelector('.turn-process-group>details').open&&!${tool(0)}&&!document.querySelector('.turn-critical-preview')`);
      await act('document.querySelector(".turn-process-summary").click()'); await delay(220);
      await check(`${name}: reopening process keeps tool choice`, opened);
      if (!legacy) {
        await act('say()');
        await check(`${name}: speech keeps the opened group open and starts next status line`, `document.querySelectorAll('.turn-process-summary').length===2&&document.querySelector('.turn-process-group>details').open&&${opened}&&document.querySelector('.turn-text').checkVisibility()&&document.querySelector('.turn-text').textContent.trim()==='I checked the first part.'&&document.querySelector('.turn-timeline>.turn-process-group:last-child .activity-heading').textContent.includes('waiting for model')`);
        await shot(`${name}-speech`);
        await act('update(9,"start","new tool after speech")');
        await check(`${name}: new process continues after speech in its own closed group, opened group keeps its choice`, `document.querySelectorAll('.turn-process-summary').length===2&&document.querySelector('.turn-timeline>.turn-process-group:last-child .trace-title').textContent==='Tool 9'&&!${tool(9)}&&!document.querySelector('.turn-timeline>.turn-process-group:last-child>details').open&&${opened}`);
        await act('restore()');
        await check(`${name}: restored snapshot shows running without any next event`, `document.querySelector('.turn-timeline>.turn-process-group:last-child .trace-title').textContent==='Tool 9'&&!document.querySelector('.activity-heading')&&streaming()`);
        await shot(`${name}-restored`);
      }
      await act('finish()');
      await check(`${name}: completed turn shows stopped groups`, `!streaming()&&!!document.querySelector('.turn-process-group')&&!document.querySelector('.activity-indicator')`);
      await act(`start(${mobile},${count},${legacy})`);
      await act('document.querySelector(".turn-process-summary").click()'); await delay(220);
      await check(`${name}: owner unmount releases choices`, `document.querySelectorAll('.trace-block').length===${count}&&[...document.querySelectorAll('.trace-block')].every(n=>!n.open)`);
      await act(`${tool(0)}.querySelector('summary').click()`);
      await act(`${tool(0)}.querySelector('summary').click()`);
      await act('update(0,"start","after manual close")');
      await check(`${name}: manual close survives increment`, `!${tool(0)}.open`);
      if (count === 2) await act('update(1,"end")');
      await act('update(0,"end")');
      await check(`${name}: manual close survives completion`, `!${tool(0)}.open`);
      rows.push({ name, pass: true });
    }
    for (const [mobile, legacy] of [[true, false], [false, false], [true, true], [false, true]]) {
      const name = `${mobile ? 'mobile' : 'desktop'}-${legacy ? 'legacy' : 'timeline'}-handoff`;
      w.setContentSize(mobile ? 390 : 1100, 844);
      await act(`start(${mobile},1,${legacy})`);
      await js('document.fonts.ready.then(()=>true)');
      await js(`(()=>{const row=document.querySelector('.turn-process-summary'),root=row.querySelector('.process-summary'),circle=root.querySelector('.activity-mark'),rect=root.getBoundingClientRect();window.probe={row,root,circle,mark:root.firstElementChild,animation:circle.getAnimations()[0],x:rect.x,y:rect.y,height:rect.height,lastTime:circle.getAnimations()[0].currentTime};window.quickFrames=[]})()`);
      const steady = async label => { for (let i = 0; i < 200 && !await js(`document.querySelector('.process-summary .activity-mark')?.getAnimations()[0]?.currentTime > probe.lastTime`); i++) await delay(25); return check(`${name}: ${label} keeps row, marker and animation`, `(()=>{const row=document.querySelector('.turn-process-summary'),root=row.querySelector('.process-summary'),rect=root.getBoundingClientRect(),animation=root.querySelector('.activity-mark')?.getAnimations()[0],text=root.textContent;quickFrames.push({text,height:rect.height,x:rect.x,y:rect.y,animationTime:animation?.currentTime});const progressed=animation&&animation.currentTime>probe.lastTime;probe.lastTime=animation?.currentTime;return row===probe.row&&root===probe.root&&root.firstElementChild===probe.mark&&root.querySelector('.activity-mark')===probe.circle&&animation===probe.animation&&progressed&&rect.x===probe.x&&rect.y===probe.y&&rect.height===probe.height&&text.includes(${JSON.stringify(label)})&&!row.parentElement.open})()`); };
      await act('update(1,"start")');
      await steady('Tool 1');
      if (!legacy) {
        await act('update(0,"end");update(1,"end")');
        await steady('waiting for model');
        await shot(`${name}-waiting`);
      }
      await act('sendEvent({type:"thinking",phase:"start",id:"quick-thought",startedAt:Date.now()})');
      await steady('Thinking ·');
      await shot(`${name}-thinking`);
      await act('update(2,"start")');
      await steady('Tool 2');
      await act('update(0,"end");update(1,"end");sendEvent({type:"thinking",phase:"end",id:"quick-thought",durationMs:500})');
      await steady('Tool 2');
      const longName = 'mousecrew_'.repeat(25);
      await act(`sendEvent({type:'tool',phase:'start',id:'long',name:${JSON.stringify(longName)}})`);
      await steady(longName);
      await check(`${name}: long title and outcome stay inside the row without overlap`, `(()=>{const row=document.querySelector('.turn-process-summary'),title=row.querySelector('.trace-title'),outcome=row.querySelector('.trace-outcome'),a=title.getBoundingClientRect(),b=outcome.getBoundingClientRect(),c=row.getBoundingClientRect(),tolerance=${process.platform === 'win32' ? '1/devicePixelRatio' : '0'};return title.getAttribute("aria-description")===${JSON.stringify(longName)}&&getComputedStyle(title).textOverflow==='ellipsis'&&probe.mark.getBoundingClientRect().right<=a.left+tolerance&&a.right<=b.left+tolerance&&b.right<=c.right+tolerance&&row.scrollWidth<=row.clientWidth})()`);
      await shot(`${name}-long`);
      if (!legacy) {
        await act('setWaiting(true)');
        await check(`${name}: approval is immediate and still`, `document.querySelector('.process-summary')===probe.root&&document.querySelector('.process-summary .activity-mark')===probe.circle&&probe.root.textContent.includes('waiting for approval')&&probe.circle.getAnimations().length===0&&probe.root.getBoundingClientRect().height===probe.height`);
        await shot(`${name}-approval`);
        await act('setWaiting(false)');
        await check(`${name}: resuming preserves the marker and current tool`, `document.querySelector('.process-summary .activity-mark')===probe.circle&&probe.root.querySelector(".trace-title").getAttribute("aria-description")===${JSON.stringify(longName)}&&probe.circle.getAnimations().length===1`);
        if (!mobile) {
          w.webContents.debugger.attach('1.3');
          await w.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
          await check(`${name}: reduced motion stops the summary circle`, `getComputedStyle(probe.circle).animationName==='none'`);
          await w.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
          w.webContents.debugger.detach();
        }
      }
      await act('sendEvent({type:"error",text:""})');
      await check(`${name}: interruption is immediate and stops the marker`, `document.querySelector('.process-summary')===probe.root&&probe.root.textContent.includes('已中断')&&!probe.root.querySelector('.activity-mark')&&!streaming()`);
      rows.push({ name, pass: true, frames: await js('quickFrames') });
      await act(`start(${mobile},1,${legacy});sendEvent({type:'tool',phase:'end',id:'tool-0',isError:true});sendEvent({type:'done'})`);
      await check(`${name}: failed tool stays failed on completion`, `!!document.querySelector('.process-current-tool.error')&&document.querySelector('.process-summary .trace-outcome').textContent==='失败'&&!document.querySelector('.process-summary .activity-mark')`);
      await act(`start(${mobile},1,${legacy})`);
      await act(`window.flowRoot=document.querySelector('.process-summary');update(0,'end');sendEvent({type:'flow',turn:true,id:'retry-note',kind:'retry',text:'Retry note unique to this sample'})`);
      await check(`${name}: flow text replaces activity in the same summary`, `document.querySelector('.process-summary')===flowRoot&&flowRoot.querySelector('.flow-text').textContent==='Retry note unique to this sample'&&!!flowRoot.querySelector('.flow-time')`);
      await shot(`${name}-flow`);
      await act('sendEvent({type:"flow",turn:true,id:"raw-note",kind:"raw",text:"Hidden raw sample"})');
      await check(`${name}: hidden raw event does not add a blank row`, `document.querySelectorAll('.turn-process-summary').length===1&&document.querySelector('.process-summary')===flowRoot&&!document.body.textContent.includes('Hidden raw sample')`);
      await act('sendEvent({type:"flow",turn:true,id:"error-note",kind:"error",text:"Sample flow failed"})');
      await check(`${name}: flow error is immediate without a spinning marker`, `document.querySelector('.process-summary')===flowRoot&&flowRoot.classList.contains('flow-error')&&flowRoot.querySelector('.flow-text').textContent==='Sample flow failed'&&!flowRoot.querySelector('.activity-mark')`);
      await act('finish()');
      await check(`${name}: completion keeps the final event and no live marker`, `(()=>{const root=document.querySelector('.process-summary');return !streaming()&&root.textContent.includes('Sample flow failed')&&!root.querySelector('.activity-mark')})()`);
    }
    w.setContentSize(1440, 900);
    await act('start(false,200,false)');
    const countRows = 'document.querySelectorAll(".turn-process-item").length';
    const detailsOpen = 'document.querySelector(".turn-process-group>details").open';
    const toggle = 'toggleProcess()';
    const pauseRows = `window.motions=[...document.querySelectorAll('.turn-process-item')].flatMap(row=>row.getAnimations());motions.forEach(animation=>animation.pause())`;
    const finishRows = `motions.forEach(animation=>animation.finish());Promise.all(motions.map(animation=>animation.finished))`;
    await check('200 items: no children at rest', `!${detailsOpen}&&${countRows}===0`);
    await shot('200-closed');
    await js(`${toggle};${pauseRows}`);
    await check('200 items: mounted before expanding motion', `${detailsOpen}&&${countRows}===200&&motions.length===200`);
    await js(finishRows);
    await shot('200-open');
    await act('update(200,"start","streamed")');
    await check('streaming adds a new row while open', `${countRows}===201&&!!${tool(200)}`);
    await js(`${toggle};${pauseRows}`);
    await check('closing holds mounted rows during motion', `${detailsOpen}&&${countRows}===201&&motions.length===201`);
    await act('update(200,"start","updates while closing")');
    await check('streaming does not end the ongoing closing motion', `${detailsOpen}&&${countRows}===201&&motions.every(animation=>animation.playState==="paused")`);
    await js(finishRows); await delay(80);
    await check('after closing motion all children are unmounted', `!${detailsOpen}&&${countRows}===0`);
    rows.push({ name: '200-process-items', pass: true });
    await act('showBoard()');
    await check('terminal: running tools and thoughts blink but completed rows stay still', `[...document.querySelectorAll('.board-row.is-running .board-mark')].length===2&&[...document.querySelectorAll('.board-row.is-running .board-mark')].every(node=>getComputedStyle(node).animationName==='board-running-mark')&&getComputedStyle(document.querySelector('.board-tool.is-done .board-mark')).animationName==='none'`);
    await check('terminal: activity uses a rotating circle', `!!document.querySelector('.board-activity .activity-mark svg')&&getComputedStyle(document.querySelector('.board-activity .activity-mark')).animationName==='activity-spin'`);
    await shot('terminal-running');
    await act('completeBoard()');
    await check('terminal: all completed row marks stop', `!document.querySelector('.board-row.is-running')&&[...document.querySelectorAll('.board-row .board-mark')].every(node=>getComputedStyle(node).animationName==='none')`);
    await shot('terminal-completed');
    rows.push({ name: 'terminal-marks', pass: true });
    assert.deepEqual(errors, []);
    report = { pass: true, rows, errors, isolation: { home: app.getPath('home'), userData: app.getPath('userData') } };
  } catch (error) { await shot('failure'); report = { pass: false, step, error: error.stack, rows, errors, body: w ? await js('document.querySelector(".message-body")?.innerHTML').catch(() => null) : null }; }
  finally { writeFileSync(path.join(dir, 'result.json'), JSON.stringify(report)); app.quit(); }
});
