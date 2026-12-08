const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const touchInput = require('./touch-input.cjs');
const dir = process.argv[2], scene = process.argv[3], samples = process.argv[4];
for (const name of ['home', 'user-data']) fs.mkdirSync(dir + '/' + name, { recursive: true });
app.setPath('home', dir + '/home'); app.setPath('userData', dir + '/user-data');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, touch;
const checks = [], consoleMessages = [];
const js = source => win.webContents.executeJavaScript(source, true);
const check = (name, pass, info) => { checks.push({ name, pass: !!pass, info }); if (!pass) throw Error(name + ': ' + JSON.stringify(info)); };
const body = id => `[data-chat-message-id="${id}"] [data-copy-body]`;
const button = id => `[data-chat-message-id="${id}"] .message-copy-button`;
const chat = "'.mobile-messages,.home-messages'";
const scrollLikeUser = target => `(()=>{const n=document.querySelector(${target}),a=n.closest(${chat});if(a){const r=n.getBoundingClientRect(),b=a.getBoundingClientRect(),dy=r.top+r.height/2-b.top-b.height/2;if(Math.abs(dy)>=1)a.dispatchEvent(new WheelEvent('wheel',{bubbles:true,cancelable:true,deltaY:Math.sign(dy)*120}))}n.scrollIntoView({block:'center'});if(a){a.dispatchEvent(new Event('scroll'));a.dispatchEvent(new Event('scrollend'))}})()`;
const locate = async selector => {
  const target = JSON.stringify(selector);
  await js(scrollLikeUser(target));
  const found = await js(`new Promise(done=>{const n=document.querySelector(${target}),end=performance.now()+5000;let last='';const tick=()=>{const late=performance.now()>end,r=n.getBoundingClientRect(),a=document.querySelector(${chat}),b=a?.getBoundingClientRect();const p={x:r.left+Math.min(r.width/2,30),y:Math.max(b?.top+8||8,r.top+Math.min(r.height/2,12))};if(late)return done({hidden:{p,rect:r.toJSON(),top:a?.scrollTop}});const key=n.contains(document.elementFromPoint(p.x,p.y))?p.x+','+p.y:'';if(key&&key===last)return done({p});last=key;setTimeout(tick,16)};setTimeout(tick,16)})`);
  if (found.hidden) throw Error('target hidden: ' + selector + ' ' + JSON.stringify(found.hidden));
  return found.p;
};
const hold = async selector => {
  const p = await locate(selector);
  await js(`fixture.prevented=[];for(const type of ['touchstart','touchmove','touchend','contextmenu'])document.addEventListener(type,event=>queueMicrotask(()=>fixture.prevented.push({type,prevented:event.defaultPrevented})),{once:true})`);
  await touch.start([p]); await delay(570); await touch.end(); await delay(60);
  check('长按不再出App复制菜单', await js('!document.querySelector(".ui-context-menu")'));
  check('长按触摸没有被页面取消', await js('fixture.prevented.every(event=>!event.prevented)'));
  return js('String(window.getSelection())');
};
const mediaSettled = async () => check('附件图片都显示出来、聊天区跟到底以后再开始操作', await js(`new Promise(done => { const end = performance.now() + 10000; const tick = () => { const area = document.querySelector('.mobile-messages,.home-messages'); const loaded = [...(area?.querySelectorAll('.attachment-image') || [])].every(image => image.querySelector('img')?.complete && image.querySelector('img').naturalWidth > 0); if (loaded && (!area || area.scrollHeight - area.scrollTop - area.clientHeight <= 1)) return done(true); if (performance.now() > end) return done(false); setTimeout(tick, 16); }; tick(); })`));
const copy = async id => { await js(`window.getSelection().removeAllRanges();document.querySelector(${JSON.stringify(button(id))}).click()`); await delay(80); };
app.whenReady().then(async () => {
  try {
    check('原生路径隔离', app.getPath('home') === dir + '/home' && app.getPath('userData') === dir + '/user-data');
    const desktop = scene === 'desktop';
    win = new BrowserWindow({ show: false, useContentSize: true, enableLargerThanScreen: true, width: desktop ? 1100 : 390, height: 844, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    if (process.platform === 'win32') { win.setIgnoreMouseEvents(true); win.showInactive(); }
    win.webContents.on('console-message', event => consoleMessages.push({ level: event.level, message: event.message }));
    win.webContents.setWindowOpenHandler(() => { throw Error('禁止打开外部页面'); });
    await win.loadFile(dir + '/index.html', { hash: scene });
    win.setContentSize(desktop ? 1100 : 390, 844);
    await delay(250);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    touch = touchInput(win.webContents);
    check('实际内容区', await js('innerWidth') === (desktop ? 1100 : 390) && await js('innerHeight') === 844);
    if (samples) {
      check('样张从空存储起', await js('fixtureInitialStorage.local===0&&fixtureInitialStorage.session===0'));
      const sample = { samples: true, messages: [{ id: 'sample-user', role: 'user', text: '右键那个改好了吗', name: '你', date: '2026-01-01T22:38:00Z' }, { id: 'sample-assistant', role: 'assistant', text: '改好了，测试都绿了。\n\n要看效果的话，在终端里敲这一行：\n\n`npm --prefix desktop run build`\n\n构建完重开 App 就能右键了，有问题再叫我。', name: '样张鼠', date: '2026-01-01T22:40:00Z' }], home: [{ id: 'sample-home', sender: '家里鼠', displayName: '家里鼠', content: '回家路上看到一只小猫。\n这句可以长按选中一段，名字右边也能复制整条。', attachments: [], time: '2026-01-01T22:40:00Z' }] };
      await js(`fixture.set(${JSON.stringify(sample)})`);
      await delay(200);
      await js('const area=document.querySelector(".mobile-messages,.home-messages");if(area)area.scrollTop=0');
      await delay(80);
      fs.writeFileSync(samples + '/' + scene + '.png', (await win.webContents.capturePage()).toPNG());
      check('样张入口范围正确', await js('document.querySelectorAll(".message-copy-button").length') === 1);
    } else if (['motion', 'motion-running', 'desktop'].includes(scene)) {
      if (desktop) check('桌面没有正文的过程不出复制图标', await js('!document.querySelector(".message-copy-button")'));
      await require('./process-motion-checks.cjs')({ win, js, check, delay, mobile: !desktop, expectedRunning: scene === 'motion-running' ? 1 : 0 });
    } else if (['conv', 'crew', 'home'].includes(scene)) {
      const id = scene === 'home' ? 'home' : 'body', selector = body(id);
      const copyRow = scene === 'home' ? '.home-message-meta' : '.message-tail,.turn-total';
      await mediaSettled();
      check('复制图标在对应消息行', await js(`!!document.querySelector(${JSON.stringify(button(id))})?.closest(${JSON.stringify(copyRow)})`));
      const native = await hold(selector);
      checks.push({ name: 'Chromium真触摸选区观测（不冒充手机系统选区）', pass: true, info: { nativeSelection: native } });
      check('正文允许系统选字和长按呼出', await js(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),s=getComputedStyle(n);return s.userSelect==='text'&&s.webkitUserSelect!=='none'&&s.getPropertyValue('-webkit-touch-callout')!=='none'})()`));
      check('contextmenu未被取消', await js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`));
      await copy(id);
      check('剪贴板记录原文', await js(`fixture.clipboard.at(-1) === ${scene === 'home' ? 'fixture.get().home.find(m=>m.id==="home").content' : 'fixture.body'}`));
      check('成功提示照旧', await js('document.querySelector(".message-copy-status")?.textContent === "已复制"'));
      const status = await js('(()=>{const n=document.querySelector(".message-copy-status"),r=n.getBoundingClientRect(),c=document.querySelector(".mobile-composer").getBoundingClientRect(),a=document.querySelector(".mobile-messages,.home-messages").getBoundingClientRect();const ref=document.createElement("span");ref.style.font="var(--font-aux)/var(--line-aux) var(--ui)";n.append(ref);const role=getComputedStyle(n).fontSize===getComputedStyle(ref).fontSize;ref.remove();return {role,overlap:r.bottom>c.top||r.top<a.bottom}})()');
      check('提示辅助字阶且占位不盖消息输入框', status.role && !status.overlap, status);
      await js('fixture.clipboardMode="fail"'); await copy(id);
      check('失败提示不是成功', await js('document.querySelector(".message-copy-status").textContent.includes("没复制上：浏览器没有允许")'));
      await js('fixture.clipboardMode="ok";window.savedClipboard=navigator.clipboard;Object.defineProperty(navigator,"clipboard",{configurable:true,value:undefined})'); await copy(id);
      check('缺少剪贴板能力明确失败', await js('document.querySelector(".message-copy-status").textContent.includes("不支持写入剪贴板")'));
      await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:savedClipboard})');
      check('可复制字未被图标改变', await js(`document.querySelector(${JSON.stringify(selector)}).textContent.length>0`));
      await hold('.mobile-composer textarea');
      check('输入框可选字', await js('getComputedStyle(document.querySelector("textarea")).userSelect!=="none"'));
      if (scene === 'home') {
        check('折叠未因复制展开', await js('document.querySelector(".home-expand").getAttribute("aria-expanded")==="false"'));
        check('系统消息没有图标', await js('!document.querySelector(".home-system .message-copy-button")'));
        await js('fixture.set({home:fixture.get().home.concat({id:"empty",content:"  ",attachments:[],sender:"家里鼠",time:"2026-01-01T00:00:00Z"})})'); await delay(80);
        check('空家群消息不出图标', await js('!document.querySelector("[data-chat-message-id=empty] .message-copy-button")'));
        await js('fixture.set({home:fixture.get().home.map(m=>m.id==="home"?{...m,sender:"样张鼠 · 样张项目 · 长长的样张线程名字",displayName:"样张鼠 · 样张项目 · 长长的样张线程名字"}:m)})'); await delay(80);
        const layout = await js('(()=>{const p=document.querySelector("[data-chat-message-id=home] .home-message-meta"),b=p.querySelector(".message-copy-button").getBoundingClientRect(),n=p.querySelector("strong").getBoundingClientRect(),t=p.querySelector("time").getBoundingClientRect();return {sameRow:b.top<n.bottom&&b.bottom>n.top,within:b.right<=innerWidth,noOverlap:b.left>=t.right&&t.left>=n.right}})()');
        check('长副窗名和时间不挤走复制图标', layout.sameRow && layout.within && layout.noOverlap, layout);
      } else {
        for (const excluded of ['only-image', 'process', 'command', 'separator']) check('无可复制正文不出图标 '+excluded, await js(`!document.querySelector(${JSON.stringify(button(excluded))})`));
        check('自己的消息没有整条复制钮', await js(`!document.querySelector(${JSON.stringify(button('user'))})`));
        check('自己的正文仍可选字', await js(`getComputedStyle(document.querySelector(${JSON.stringify(body('user'))})).userSelect==='text'`));
        await copy('second'); check('逐条不串复制', await js('fixture.clipboard.at(-1)==="另一条消息"'));
        for (const target of ['.attachment-image', '.file-card']) {
          const point = await locate(target); await touch.start([point]); await touch.end(); await delay(80);
          if (target === '.attachment-image') { check('图片原入口仍打开', await js('!!document.querySelector(".image-viewer-dialog[open]")')); await js('document.querySelector("[aria-label=关闭大图]").click()'); }
        }
        if (scene === 'conv') {
          await js(`(()=>{const n=document.querySelector(${JSON.stringify(body('body')+' a')}),r=document.createRange();r.selectNodeContents(n);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
          const clicks = await js('fixture.clicks.length');
          await js(`document.querySelector(${JSON.stringify(body('body')+' a')}).dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))`);
          await js(`document.querySelector(${JSON.stringify(body('body')+' .message-path-link')}).dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,detail:1}))`);
          check('选区时点击不打开链接路径', await js('fixture.clicks.length') === clicks);
          await js('getSelection().removeAllRanges()');
          for (const target of [body('body')+' a', body('body')+' .message-path-link']) {
            const point = await locate(target); await touch.start([point]); await touch.end(); await delay(80);
          }
          check('未选字时链接路径仍按原行为', await js('fixture.clicks.length') === clicks + 2);
          await js('fixture.set({messages:[{id:"live",role:"assistant",phase:"streaming",turn:{items:[{id:"a",type:"text",text:"第一段",startedAt:"2026-01-01T00:00:00Z"},{id:"tool",type:"tool",name:"Read",status:"done",output:"不能复制工具",startedAt:"2026-01-01T00:00:02Z"},{id:"b",type:"text",text:"第二段",startedAt:"2026-01-01T00:00:03Z"}]},date:"2026-01-01T00:00:00Z"},{id:"interrupt",role:"user",text:"插话",date:"2026-01-01T00:00:01Z"}]})'); await delay(100);
          check('出字中没有轮末复制', await js('!document.querySelector(".message-copy-button")'));
          await js('fixture.set({messages:fixture.get().messages.map(m=>m.id==="live"?{...m,phase:"done"}:m)})'); await delay(80);
          const copies = await js('[...document.querySelectorAll(".assistant-message .message-copy-button")].map(n=>n.closest("article").dataset.chatMessageId)');
          check('只有最终续段的完成勾同行有复制', copies.length === 1 && await js('!!document.querySelector(".timeline-continuation .turn-total .message-copy-button")'), copies);
          await copy(copies[0]); check('只复制整轮的两段正文，不复制工具', await js('fixture.clipboard.at(-1)==="第一段\\n\\n第二段"'));
          await js('fixture.set({selected:"two"})'); await delay(80);
          check('跨窗清复制提示', await js('!document.querySelector(".message-copy-status")'));
        }
      }
      await require('./message-notice-checks.cjs')({ js, touch, check, delay, scene });
      check('触摸来自Chromium', await js('fixture.touches.length>0&&fixture.touches.every(e=>e.trusted)'));
    } else if (['board', 'terminal', 'home-desktop'].includes(scene)) {
      const selector = scene === 'board' ? '.board-output' : scene === 'terminal' ? '.board-line' : '.home-message-text';
      await hold(selector);
      check('桌面和其他正文仍可系统选字', await js(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).userSelect!=="none"`));
      check('没有新复制图标', await js('!document.querySelector(".message-copy-button")'));
    }
    if (!samples && ['conv', 'desktop'].includes(scene)) {
      const date = '2026-01-01T00:00:00Z';
      const round = { clientMessageId: 'ask-1', turnId: 'turn-1', messageId: 'saved-1', after: 1 };
      const messages = [{ id: 'ask', clientMessageId: 'ask-1', role: 'user', text: '请读样张', date },
        { id: 'answer', role: 'assistant', name: '样张鼠', turnId: 'turn-1', phase: 'done', date, turn: { durationMs: 2300, items: [{ id: 'reply', type: 'text', text: '读到了。' }] } }];
      await js(`fixture.set(${JSON.stringify({ selected: 'one', rounds: [round], messages, roundPending: false })})`); await delay(80);
      check('轮末完成勾、复制、重新生成、撤回在一行且不重叠', await js(`(()=>{const row=document.querySelector('[data-chat-message-id=answer] .turn-total');if(!row||row.firstElementChild.textContent!=='✓')return false;
        const nodes=[row.firstElementChild,...row.querySelectorAll('button')], bounds=nodes.map(n=>n.getBoundingClientRect());
        return nodes.slice(1).map(n=>n.getAttribute('aria-label')).join('|')==='复制整条消息|重新生成|撤回'&&bounds.every((r,i)=>r.top<bounds[0].bottom&&r.bottom>bounds[0].top&&(!i||r.left>=bounds[i-1].right)&&r.right<=innerWidth)})()`));
      await js('fixture.set({roundPending:true})'); await delay(60);
      check('轮次处理中不能重复点动作，复制仍可用', await js(`document.querySelectorAll('.round-actions button:disabled').length===2&&!document.querySelector('.turn-total .message-copy-button').disabled`));
      await js('fixture.set({roundPending:false})'); await delay(60);
      await js(`document.querySelector('.turn-total [aria-label="重新生成"]').click()`); await delay(80);
      await js(`document.querySelector('.turn-total [aria-label="撤回"]').click()`); await delay(80);
      check('撤回确认前只提交了重新生成', await js(`JSON.stringify(fixture.actions)==='[["one","regenerate","saved-1"]]'`));
      await js(`Array.from(document.querySelectorAll('dialog[open] button')).find(n=>n.textContent.trim()==='撤回').click()`); await delay(80);
      check('确认后撤回发往该窗口的同一轮', await js(`JSON.stringify(fixture.actions.at(-1))==='["one","retract","saved-1"]'`));
    }
    check('控制台无错误', !consoleMessages.some(event => event.level === 'error' || event.level === 3), consoleMessages);
    fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: true, checks, consoleMessages, paths: { home: app.getPath('home'), userData: app.getPath('userData') } }));
  } catch (error) {
    fs.writeFileSync(dir + '/result.json', JSON.stringify({ pass: false, error: error.stack, checks, consoleMessages }));
  } finally { app.quit(); }
});
