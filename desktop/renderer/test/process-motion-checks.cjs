module.exports = async function processMotionChecks({ win, js, check, delay, mobile, expectedRunning }) {
  const summary = '.turn-process-summary', row = "document.querySelector('.turn-process-items>.turn-process-item:not([data-preview])')";
  const groupOpen = `document.querySelector('${summary}').parentElement.open`;
  const settledOpen = `${groupOpen}&&${row}.getAnimations().length===0`, settledClosed = `!${groupOpen}`;
  const openedEnd = f => f.open && f.animating === 0 && f.height > 0, closedEnd = f => !f.open && f.height === 0;
  const seen = condition => `(${condition})?Date.now():0`;
  const waitFor = async (when, from = Date.now()) => {
    for (const deadline = from + 3000; ;) {
      const at = await js(when);
      if (at) return at <= deadline;
      if (Date.now() > deadline) return false;
      await delay(16);
    }
  };
  const start = async () => {
    await js(`document.querySelector('${summary}').scrollIntoView({block:'nearest'})`); await delay(60);
    return js(`window.motionCalls=[];window.motionFrames=[];window.sampling=true;(function sample(){if(!sampling)return;const n=${row},s=document.querySelector('${summary}');motionFrames.push({at:Date.now(),height:n?.checkVisibility()?n.getBoundingClientRect().height:0,animating:n?.getAnimations().length??0,top:s.getBoundingClientRect().top,critical:[...document.querySelectorAll('.trace-block.error')].filter(n=>n.checkVisibility()&&n.getBoundingClientRect().height>0).length,running:[...document.querySelectorAll('.trace-block.running')].filter(n=>n.checkVisibility()&&n.getBoundingClientRect().height>0).length,open:s.parentElement.open});requestAnimationFrame(sample)})()`);
  };
  const stop = () => js('sampling=false;motionFrames');
  const recordMotion = () => js(`(()=>{const animate=Element.prototype.animate;Element.prototype.animate=function(keyframes,options){const a=animate.call(this,keyframes,options);if(this===${row}){const k=a.effect.getKeyframes(),call={duration:a.effect.getTiming().duration,from:parseFloat(k[0].height),to:parseFloat(k.at(-1).height),finished:false,cancelled:false};motionCalls.push(call);a.finished.then(()=>{call.finished=true},()=>{call.cancelled=true})}return a}})()`);
  const played = calls => calls.filter(c => c.duration > 0 && c.finished);
  const grewTo = (calls, full) => played(calls).some(c => c.from === 0 && Math.abs(c.to - full) <= 1);
  const shrankFrom = (calls, height) => played(calls).some(c => Math.abs(c.from - height) <= 1 && c.to === 0);
  const stopAtEnd = async (end, from) => [await waitFor(`motionFrames.find(${end})?.at??0`, from), await stop()];
  const click = async minWait => {
    const r = await js(`document.querySelector('${summary}').getBoundingClientRect().toJSON()`);
    check('原生点落在可见过程摘要', await js(`document.querySelector('${summary}').contains(document.elementFromPoint(${Math.round(r.x + 20)},${Math.round(r.y + r.height / 2)}))`));
    const at = Date.now();
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2), button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2), button: 'left', clickCount: 1 });
    await delay(minWait);
    return at;
  };
  if (mobile) await js('const area=document.querySelector(".mobile-messages");area.scrollTop=area.scrollHeight');
  await delay(100);
  await recordMotion();
  await start(); const [opens, opened] = await stopAtEnd(openedEnd, await click(330)), full = opened.find(openedEnd)?.height ?? 0, grew = await js('motionCalls');
  check('展开存在中间高度且终点全高', opens && full > 0 && grewTo(grew, full), { calls: grew, frames: opened });
  check('展开关键步骤只在组打开时各一份', opened.every(f => f.critical === (f.open ? 1 : 0) && f.running === (f.open ? expectedRunning : 0)), opened);
  if (mobile) {
    check('底部点开summary每帧原位', opened.every(f => Math.abs(f.top - opened[0].top) <= 1), opened);
    check('动画结束重新计算回底钮', await waitFor(seen('!!document.querySelector(".jump-latest-button")')));
    const growing = `.trace-block.${expectedRunning ? 'running' : 'error'}`;
    check('待增长工具默认收起', await js(`!document.querySelector('${growing}').open`));
    await js(`document.querySelector('${growing}>summary').click()`); await delay(60);
    check('待增长工具手动展开', await js(`document.querySelector('${growing}').open`));
    const old = await js('({top:document.querySelector(".turn-process-summary").getBoundingClientRect().top,scroll:document.querySelector(".mobile-messages").scrollTop})');
    const added = Date.now();
    await js('fixture.set({messages:fixture.get().messages.concat({id:"new",role:"assistant",text:"新消息",date:"2026-01-01T00:01:00Z"})})'); await delay(100);
    const counted = await waitFor(seen(`document.querySelector('.jump-latest-badge')?.textContent==='1'`), added);
    check('展开后新消息不拽且只加一', counted && await js(`document.querySelector('.jump-latest-badge')?.textContent==='1'&&Math.abs(document.querySelector('${summary}').getBoundingClientRect().top-${old.top})<=1`));
    const beforeGrowth = await js('document.querySelector(".mobile-messages").scrollHeight'), grown = Date.now();
    await js(`fixture.set({messages:fixture.get().messages.map(m=>m.id==="process"?{...m,turn:{...m.turn,items:m.turn.items.map(i=>i.id==="${expectedRunning ? 'step-5' : 'step-2'}"?{...i,output:"变长\\n".repeat(40)}:i)}}:m)})`); await delay(100);
    check('流式样本确实撑高内容', await waitFor(seen(`document.querySelector(".mobile-messages").scrollHeight>${beforeGrowth}`), grown));
    check('流式变化不拽不重复计数', await js(`document.querySelector('.jump-latest-badge')?.textContent==='1'&&Math.abs(document.querySelector('${summary}').getBoundingClientRect().top-${old.top})<=1`));
  }
  await start(); const [shut, closed] = await stopAtEnd(closedEnd, await click(330)), shrank = await js('motionCalls');
  check('收起存在中间高度且终点零', shut && closedEnd(closed.at(-1)) && closed[0].height > 0 && shrankFrom(shrank, closed[0].height), { calls: shrank, frames: closed });
  check('收起不闪回全高', closed.every((f,i)=>i===0||f.height<=closed[i-1].height+1), closed);
  check('收起关键步骤随组隐藏且不重复', closed.every(f => f.critical === (f.open ? 1 : 0) && f.running === (f.open ? expectedRunning : 0)), closed);
  await js(`document.querySelector('${summary}').focus()`);
  const entered = Date.now();
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await delay(300);
  check('原生键盘回车展开', await waitFor(seen(settledOpen), entered));
  for (const expected of [false, true]) {
    const pressed = Date.now();
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }); await delay(300);
    check('原生空格切换 '+expected, await waitFor(seen(expected ? settledOpen : settledClosed), pressed));
  }
  await js('fixture.set({messages:fixture.get().messages.map(m=>m.id==="process"?{...m,turn:{...m.turn,items:m.turn.items.concat({id:"added",type:"tool",name:"Read",status:"done",output:"新增步骤"})}}:m)})'); await delay(40);
  check('新步骤不重播', await js('!document.getAnimations().some(a=>a.effect.getKeyframes().some(k=>"height"in k))'));
  for (const phase of ['streaming','done']) {
    await js(`fixture.set({messages:fixture.get().messages.map(m=>m.id==='process'?{...m,phase:${JSON.stringify(phase)}}:m)})`); await delay(40);
    check('completed变化不重播 '+phase, await js('!document.getAnimations().some(a=>a.effect.getKeyframes().some(k=>"height"in k))'));
  }
  if (mobile) {
    await js('fixture.set({messages:fixture.get().messages.concat(Array.from({length:20},(_,i)=>({id:"tail-"+i,role:"assistant",text:"末尾样张消息 "+i,date:"2026-01-01T00:02:00Z"})))})'); await delay(80);
    await js('document.querySelector(".turn-process-summary").scrollIntoView({block:"center"})'); await delay(100);
    const held = await js('({top:document.querySelector(".mobile-messages").scrollTop,badge:document.querySelector(".jump-latest-badge")?.textContent})');
    for (let i=0;i<2;i++) {
      const clicked = await click(300);
      check('翻阅中间组不拽不改计数 '+i, await js(`Math.abs(document.querySelector('.mobile-messages').scrollTop-${held.top})<=1&&document.querySelector('.jump-latest-badge')?.textContent===${JSON.stringify(held.badge)}`));
      check('翻阅中间组点完到位 '+i, await waitFor(seen(i ? settledOpen : settledClosed), clicked));
    }
  }
  check('进减少动态前组已收起', await waitFor(seen(settledClosed), await click(300)));
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await start(); const [plain, reduced] = await stopAtEnd(openedEnd, await click(100)), end = reduced.at(-1).height;
  check('减少动态没有中间帧', plain && end > 0 && reduced.every(f => f.height === 0 || Math.abs(f.height - end) <= 1), reduced);
  check('进无动画能力前组已收起', await waitFor(seen(settledClosed), await click(80)));
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  await js('Element.prototype.animate=undefined');
  await start(); const [direct, fallback] = await stopAtEnd(openedEnd, await click(100)), final = fallback.at(-1).height;
  check('无动画能力直接展开', direct && final > 0 && fallback.every(f => f.height === 0 || Math.abs(f.height - final) <= 1), fallback);
};
