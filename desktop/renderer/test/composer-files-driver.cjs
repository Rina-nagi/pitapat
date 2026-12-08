const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, storage, output, width, height, sample, count, screenshots, mobile }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { width, height, sample, count, mobile, paths, console: [] };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady();
  let win;
  try {
    win = new BrowserWindow({ show: false, width, height, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async selector => {
      for (let i = 0; i < 150; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(20); }
      throw Error('Missing ' + selector + ': ' + await js('document.body.innerText'));
    };
    const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(80); };
    await win.loadFile(path.join(scene, mobile ? 'mobile' : 'desktop', 'app.html'));
    report.initialStorage = await js('window.composerInitialStorage');
    assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (!mobile) { await wait('.conversation-pane'); report.dashboard = await js('(()=>{const n=document.querySelector(".conversation-pane");return {bottom:n.getBoundingClientRect().bottom,padding:getComputedStyle(n).paddingBottom}})()'); }
    await click(mobile ? '.mobile-window' : '[data-window=sample] .window-select');
    if (mobile) { await js('Promise.all(document.querySelector(".mnav-current").getAnimations().map(animation=>animation.finished.catch(()=>{})))'); await delay(30); }
    if (sample === 'mentions' || sample === 'group') {
      await js(`[...document.querySelectorAll('.tabs button')].find(n=>n.textContent==='group').click()`); await delay(80);
      await js(`[...document.querySelectorAll('.sidebar button.session')].find(n=>n.textContent.includes('工单群')).click()`); await delay(80);
    }
    if (sample.startsWith('terminal')) await click('[aria-label="切换到终端"]');
    const terminal = sample.startsWith('terminal'), input = terminal ? '.board-composer textarea' : mobile ? '.mobile-composer textarea' : '.composer textarea';
    const attachmentScope = mobile ? '.mobile-private-attachments' : ['group', 'mentions'].includes(sample) ? '.composer-stack' : '.desktop-private-attachments';
    await wait(input);
    if (sample === 'multiline') {
      await js(`(()=>{const n=document.querySelector(${JSON.stringify(input)});Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(n,'最高输入行\\n'.repeat(20));n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await delay(100);
    }
    if (count) {
      await js(`(()=>{
        const canvas=document.createElement('canvas');canvas.width=160;canvas.height=100;const ctx=canvas.getContext('2d');ctx.fillStyle='#e9d4ba';ctx.fillRect(0,0,160,100);ctx.fillStyle='#654e45';ctx.font='20px sans-serif';ctx.fillText('示例图片',35,58);
        return new Promise(resolve=>canvas.toBlob(blob=>{const transfer=new DataTransfer();for(let i=0;i<${count};i++)transfer.items.add(i%2?new File(['合成文件内容'],'说明-'+i+'.txt',{type:'text/plain'}):new File([blob],'图片-'+i+'.png',{type:'image/png'}));document.querySelector(${JSON.stringify(input)}).dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer}));resolve();}));
      })()`);
      await delay(180);
    }
    if (sample === 'browser') {
      await click('[aria-label="打开浏览器"]');
      const p = await js('(()=>{const r=document.querySelector(".side-panel-grip").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
      win.webContents.sendInputEvent({ type: 'mouseMove', ...p }); win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...p }); await delay(60);
      win.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], x: p.x - 40, y: p.y }); await delay(60);
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: p.x - 40, y: p.y }); await delay(180);
    }
    if (sample === 'commands') await click('.command-button');
    if (sample === 'mentions') await click('.mention-trigger');
    if (sample === 'terminal-drag') {
      await js(`(()=>{const dataTransfer=new DataTransfer();dataTransfer.items.add(new File(['合成'],'再加一个.txt',{type:'text/plain'}));document.querySelector('.board-composer').dispatchEvent(new DragEvent('dragenter',{bubbles:true,cancelable:true,dataTransfer}));})()`); await delay(80);
    }
    await js('document.fonts.ready'); await delay(80);
    if (mobile && count === 10) await js('(()=>{const n=document.querySelector(".mobile-private-attachments .attachment-list");n.scrollTop=n.scrollHeight})()');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    Object.assign(report, await js(`(()=>{
      const rect=n=>n?.getBoundingClientRect().toJSON();
      const form=document.querySelector(${JSON.stringify(terminal ? '.board-composer' : mobile ? '.mobile-composer' : '.composer')});
      const frame=${mobile ? "document.querySelector('.mobile-input-frame,.mobile-input-seat')" : 'form'};
      const field=document.querySelector(${JSON.stringify(input)});
      const latest=[...document.querySelectorAll('.chat-message,.group-message,.board-message')].at(-1);
      const footer=document.querySelector('.conversation-footer'),pane=document.querySelector('.conversation-pane'),stack=document.querySelector('.composer-stack');
      const stream=document.querySelector('.conversation-content,.board-stream,.mnav-current .mobile-messages');
      const list=document.querySelector(${JSON.stringify(attachmentScope + ' .attachment-list')});
      const menu=document.querySelector('.command-picker,.mention-menu');
      const cards=list?[...list.querySelectorAll('.attachment-card')].map(rect):[];
      const visibleCardBottom=list?Math.max(...cards.filter(r=>r.top<list.getBoundingClientRect().bottom&&r.bottom>list.getBoundingClientRect().top).map(r=>r.bottom)):null;
      let menuOnTop=null;
      if(menu){const r=menu.getBoundingClientRect();menuOnTop=menu.contains(document.elementFromPoint(r.left+Math.min(r.width/2,50),r.top+20));}
      return {footer:rect(footer),bottomGaps:footer?{footer:innerHeight-footer.getBoundingClientRect().bottom,frame:innerHeight-frame.getBoundingClientRect().bottom}:null,spacing:footer?{stackBottom:getComputedStyle(stack).marginBottom,footerTop:getComputedStyle(footer).paddingTop,footerBottom:getComputedStyle(footer).paddingBottom,paneBottom:getComputedStyle(pane).paddingBottom}:null,panel:rect(document.querySelector('.side-panel:not([hidden])')),floating:!!document.querySelector('.side-panel.is-floating'),cards,visibleCardBottom,alerts:[...document.querySelectorAll('[role=alert]')].map(n=>n.textContent),notices:[...document.querySelectorAll('.mobile-attachment-notice')].map(n=>n.textContent),viewport:[innerWidth,innerHeight],form:rect(form),frame:rect(frame),field:rect(field),attached:!!list&&frame.contains(list)&&frame.contains(field),latest:rect(latest),stream:rect(stream),scroll:{top:stream.scrollTop,height:stream.scrollHeight,client:stream.clientHeight},list:rect(list),horizontalScroll:list?{client:list.clientWidth,width:list.scrollWidth,height:list.scrollHeight,clientHeight:list.clientHeight,top:list.scrollTop}:null,menu:rect(menu),menuOnTop,attachments:document.querySelectorAll(${JSON.stringify(terminal ? '.board-attachments li' : attachmentScope + ' .attachment-card')}).length,notice:document.querySelector('[role=status].attachment-notice,[role=status].board-attachment-notice,.mobile-composer>[role=alert]')?.textContent,removeButtons:[...(list||form).querySelectorAll('.remove-attachment')].map(rect),drag:form.classList.contains('drag-active'),overflow:document.documentElement.scrollWidth>innerWidth};
    })()`));
    if (screenshots) fs.writeFileSync(path.join(output, `${width}x${height}-${sample}.png`), (await win.webContents.capturePage()).toPNG());
    assert.deepEqual(report.alerts, []);
    assert.deepEqual(report.notices, mobile && count ? [`已添加 ${count} 个附件`] : []);
    assert.equal(report.console.some(item => item.level === 'error' || item.level === 3), false, JSON.stringify(report.console));
  } catch (error) { report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(output, `${width}x${height}-${sample}.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
