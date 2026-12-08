const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ scene, storage, output, width, height, sample }) {
  const home = path.join(storage, 'native-home'), userData = path.join(storage, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); console.log(JSON.stringify({ paths }));
  const report = { width, height, sample, paths, console: [] }, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  await app.whenReady(); let win;
  try {
    win = new BrowserWindow({ show: false, width, height, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => report.console.push({ level: event.level, message: event.message }));
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async selector => { for (let i = 0; i < 160; i++) { if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return; await delay(25); } throw Error('Missing ' + selector); };
    const waitText = async (selector, text) => {
      for (let i = 0; i < 160; i++) {
        if (await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(node => node.textContent.includes(${JSON.stringify(text)}))`)) return;
        await delay(25);
      }
      throw Error(`Missing ${text} in ${selector}`);
    };
    const click = async selector => { await wait(selector); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(80); };
    const clickText = async (selector, text) => {
      let found = false;
      for (let i = 0; i < 160; i++) {
        found = await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent.trim()===${JSON.stringify(text)}&&!n.disabled);if(!n)return false;n.click();return true;})()`);
        if (found) break;
        await delay(25);
      }
      assert.equal(found, true, text); await delay(80);
    };
    await win.loadFile(path.join(scene, 'index.html'), { query: { scene: sample } });
    const cdp = win.webContents.debugger;
    cdp.attach('1.3'); await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const enter = async () => {
      const event = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 36 };
      await cdp.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'rawKeyDown' });
      await cdp.sendCommand('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
    };
    await wait('.dashboard-card'); report.initialStorage = await js('window.memoryInitialStorage'); assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (sample !== 'home') {
      await js(`[...document.querySelectorAll('.dashboard-card')].find(n=>n.querySelector('h2')?.textContent==='记忆库').click()`);
      await wait('.memory-library');
      if (['expanded', 'editing', 'rejected'].includes(sample)) {
        await click(`[data-memory-id="${sample === 'expanded' ? 'sample-review' : 'sample-one'}"] .memory-entry-open`);
        if (sample === 'expanded') await js('document.querySelector("[data-memory-id=sample-review]").scrollIntoView({block:"start"})');
        else {
          await clickText('.memory-entry-details button', '修改');
          await wait('.memory-editor');
          if (sample === 'rejected') {
            await js(`(()=>{const input=document.querySelector('#memory-edit-sample-one-quote');
              Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'这段改过的原话要留下');
              input.dispatchEvent(new Event('input',{bubbles:true}));
            })()`);
            await clickText('.memory-editor button', '保存'); await wait('.memory-editor [role=alert]');
            assert.equal(await js(`document.querySelector('#memory-edit-sample-one-quote').value.includes('这段改过的原话要留下')`), true);
          }
          await js(`document.querySelector('.memory-editor').scrollIntoView({block:'start'})`);
        }
      }
      const pageScene = sample.replace(/^before-/, '');
      if (pageScene.startsWith('pages-')) {
        const before = sample.startsWith('before-');
        await wait('[data-memory-id="1"]');
        assert.equal(await js(`document.querySelectorAll('.memory-entry').length`), before ? 120 : 50);
        if (pageScene === 'pages-second') {
          if (!before) {
            await js(`document.querySelector('.memory-entries > .memory-help:last-child').scrollIntoView({block:'end'})`);
            await wait('[data-memory-id="100"]');
          }
          assert.equal(await js(`document.querySelectorAll('.memory-entry').length`), before ? 120 : 100);
          assert.equal(await js(`window.memoryFixture.calls.filter(call=>call.route.includes('cursor=')).length`), before ? 0 : 1);
          await js(`document.querySelector('[data-memory-id="53"]').scrollIntoView({block:'start'})`);
        } else if (pageScene === 'pages-search') {
          await js(`document.querySelector('#memory-search').focus()`);
          await win.webContents.insertText('山顶的灯');
          if (!before) {
            assert.equal(await js(`document.querySelectorAll('.memory-entry').length`), 50);
            await enter();
          }
          await wait('[data-memory-id="72"]');
          assert.equal(await js(`document.querySelectorAll('.memory-entry').length`), 1);
        } else if (pageScene === 'pages-pinned') {
          await click('[data-memory-id="1"] .memory-entry-open');
          await clickText('.memory-bonus-link', '看那一条：雨后去山上');
          await wait('[data-memory-id="72"] .memory-entry-details');
          if (!before) assert.equal(await js(`document.querySelector('.memory-entry').dataset.memoryId`), '72');
        } else if (pageScene === 'pages-link') {
          await click('[data-memory-id="1"] .memory-entry-open');
          await clickText('.memory-entry-details button', '修改');
          await wait('.memory-editor');
          if (!before) {
            await js(`document.querySelector('#memory-edit-1-target-search').focus()`);
            await win.webContents.insertText('松针');
            await enter();
            await wait('[id="memory-edit-1-link-0-to"] option[value="72"]');
            assert.equal(await js(`window.memoryFixture.calls.filter(call=>call.route.includes('?q=')).length`), 1);
          }
          await js(`document.querySelector('#memory-edit-1-link-0-to').scrollIntoView({block:'center'})`);
        }
      } else if (sample.startsWith('external-')) {
        const frame = sample.slice('external-'.length);
        if (frame === 'a6') {
          await wait('.memory-workspace-switches [aria-checked=false]');
          assert.match(await js(`document.querySelector('.memory-workspace-switches').innerText`), /接入外部记忆库时默认关掉内置召回/);
        } else {
          await clickText('.memory-library-source button', '外部');
          if (frame === '409') await wait('.memory-external [role=alert]');
          else if (frame === 'b1') await wait('.memory-external-welcome');
          else if (['b2', 'b3', 'b4'].includes(frame)) {
            await clickText('.memory-external button', '接入');
            if (frame !== 'b2') await clickText('.memory-external-prompt button', frame === 'b3' ? 'Pi' : '其他');
            await wait('.memory-external-prompt textarea');
          } else if (frame === 'b7') await wait('.memory-external-welcome');
          else if (['b6', 'b10'].includes(frame)) {
            await clickText('.memory-external-segments button', '召回监控');
            await click('.memory-recall-round .memory-entry-open');
          } else if (frame.startsWith('pages-')) {
            await wait('.memory-external [data-memory-id="ext-1"]');
            assert.equal(await js(`document.querySelectorAll('.memory-external .memory-entry').length`), 50, 'first page');
            if (frame === 'pages-second') {
              await clickText('.memory-external button', '读取更多条目');
              await wait('.memory-external [data-memory-id="ext-100"]');
              assert.equal(await js(`document.querySelectorAll('.memory-external .memory-entry').length`), 100, 'second page');
              assert.equal(await js(`window.memoryFixture.calls.filter(call=>call.route.includes('cursor=')).length`), 1);
              const footer = await js(`[...document.querySelector('.memory-external').children].at(-1).textContent.trim()`);
              assert.equal(footer, '读取更多条目');
              await js(`document.querySelector('.memory-external [data-memory-id="ext-51"]').scrollIntoView({block:'start'})`);
            }
          } else await click('.memory-external [data-memory-id=sample-one] .memory-entry-open');
        }
        assert.doesNotMatch(await js(`document.querySelector('.memory-library').innerText + (document.querySelector('.memory-external-prompt textarea')?.value || '')`), /沙箱|隔离|安全/);
      } else if (sample.startsWith('import-')) {
        await clickText('.memory-library>.ui-segmented button', '导入'); await wait('.memory-import');
        assert.equal(await js('window.memoryFixture.clipboardFake'), true);
        if (sample === 'import-worldbook') {
          await clickText('.memory-import>.ui-segmented button', '酒馆世界书');
          assert.deepEqual(await js(`(()=>{const p=document.querySelector('.memory-import input[type=file]');return {accept:p.accept,multiple:p.multiple};})()`), { accept: '.json,application/json', multiple: false });
          await js(`(()=>{const p=document.querySelector('.memory-import input[type=file]'),dt=new DataTransfer();dt.items.add(new File(['{"entries":{"1":{"key":["银河"],"content":"这是一份手写的世界书样张。"}}}'],'worldbook-sample.json',{type:'application/json'}));p.files=dt.files;p.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        } else if (sample.startsWith('import-file')) {
          await wait('.memory-import-file button:not([disabled])');
          const filename = sample === 'import-file-long' ? '记'.repeat(60) + 'LongMemoryFilename'.repeat(12) + '.md' : '旧记忆.md';
          const text = '- 2026-11-01 约好下次一起去看夏天的银河 ⟨银河⟩\n- 2026-11-02 窗边的薄荷长高了，周末要换花盆 ⟨薄荷⟩';
          await js(`(()=>{const p=document.querySelector('.memory-import input[type=file]'),dt=new DataTransfer(),file=new File([${JSON.stringify(sample === 'import-file-empty' ? '' : text)}],${JSON.stringify(filename)},{type:'text/markdown'});
            if(${JSON.stringify(sample)}==='import-file-loading')file.text=()=>new Promise(()=>{});
            if(${JSON.stringify(sample)}==='import-file-error')file.text=async()=>{throw Error('unreadable');};
            dt.items.add(file);p.files=dt.files;p.dispatchEvent(new Event('change',{bubbles:true}));})()`);
          if (sample === 'import-file-error') await waitText('.memory-import [role=alert]', '读不了这份文件，请重新选择。');
          else if (sample === 'import-file-loading') await wait('.memory-import-file button[disabled]');
          else {
            await waitText('.memory-import-file', filename);
            assert.equal(await js(`document.querySelector('#memory-import-list').value`), sample === 'import-file-empty' ? '' : text);
          }
          await js(`document.querySelector('.memory-import-file').scrollIntoView({block:'center'})`);
          if (sample === 'import-file-focus') {
            await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            await js(`document.querySelector('.memory-import-file button').focus()`);
            assert.equal(await js(`document.querySelector('.memory-import-file button').matches(':focus-visible')`), true);
          }
          if (sample === 'import-file-hover' || sample === 'import-file-pressed') {
            const point = await js(`(()=>{const r=document.querySelector('.memory-import-file button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
            await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
            if (sample === 'import-file-pressed') await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
            assert.equal(await js(`document.querySelector('.memory-import-file button').matches(${JSON.stringify(sample === 'import-file-pressed' ? ':active' : ':hover')})`), true);
          }
          report.file = await js(`(()=>{const n=document.querySelector('.memory-import-file button'),r=n.getBoundingClientRect(),s=getComputedStyle(n);return {text:document.querySelector('#memory-import-list').value,filename:document.querySelector('.memory-import-file p').textContent,disabled:n.disabled,focus:n.matches(':focus-visible'),width:r.width,height:r.height,color:s.color,background:s.backgroundColor,border:s.borderColor,outline:s.outlineColor};})()`);
          assert.ok(report.file.width >= 24 && report.file.height >= 24);
        } else {
          await wait('#memory-import-prompt'); await clickText('.memory-import-prompt button', '复制'); assert.equal(await js('window.memoryFixture.copied'), true);
          if (sample !== 'import-empty') { await js(`document.querySelector('#memory-import-list').focus()`); await win.webContents.insertText('- 2026-11-01 约好下次一起去看夏天的银河 ⟨银河⟩'); }
        }
        if (sample !== 'import-empty' && !sample.startsWith('import-file')) {
          await clickText('.memory-import button', '预览');
          if (sample === 'import-unknown') { await wait('.memory-import [role=alert]'); assert.equal(await js(`document.querySelector('.memory-import [role=alert]').textContent`), '认不出这份文件，酒馆世界书请到「酒馆世界书」那档。'); }
          else {
            await wait('.memory-import-results');
            if (sample === 'import-done') { await clickText('.memory-import button', '导入'); await wait('.memory-import-results[aria-label="导入结果"]'); }
            await js(`document.querySelector('.memory-import-results').previousElementSibling.scrollIntoView({block:'start'})`);
          }
        }
      } else if (sample.startsWith('recall')) {
        await clickText('.memory-library>.ui-segmented button', '召回监控');
        if (sample === 'recall-empty') await waitText('.memory-recall [role=status]', '还没有召回记录');
        else { await wait('.memory-recall-round'); await click(`[data-round-id="${sample === 'recall-raw' ? '2' : '3'}"] .memory-entry-open`); await js(`document.querySelector('[data-round-id="${sample === 'recall-raw' ? '2' : '3'}"]').scrollIntoView({block:'start'})`); }
      } else if (sample === 'empty') await waitText('.memory-library [role=status]', '还没有记忆条目');
      else if (sample === 'home-required') await wait('.memory-library [role=alert]');
      else await wait('.memory-entry');
    }
    await js('document.fonts.ready'); await delay(100);
    Object.assign(report, await js(`(()=>{
      const root=document.querySelector('.desktop:not([hidden])'),page=root.querySelector('.memory-external-prompt[open]')||root.querySelector('.memory-library')||root.querySelector('.dashboard-surface'),rect=n=>n.getBoundingClientRect();
      const box=rect(page),visible=n=>{const r=rect(n);return r.width>0&&r.height>0&&r.top>=box.top&&r.bottom<=box.bottom};
      const buttons=[...page.querySelectorAll('button')].filter(n=>visible(n)&&!n.disabled).map(n=>{const r=rect(n),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {label:n.textContent.trim().slice(0,60),hit:hit===n||n.contains(hit)}});
      const elements=[...page.querySelectorAll('.memory-entry,.memory-editor,.memory-toolbar,.memory-library-heading,.memory-import-row,.memory-import-results,.memory-import-file,.memory-external-header,.memory-external-notice,.memory-external-kind')];
      const outside=elements.filter(n=>rect(n).left<box.left||rect(n).right>box.right).map(n=>n.className);
      const cards=[...page.querySelectorAll('.memory-entry,.memory-import-row')].map(rect);
      const overlaps=cards.some((r,i)=>i>0&&r.top<cards[i-1].bottom);
      const section=root.querySelector('.memory-external');
      const plainBox=n=>{const r=rect(n);return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};};
      const foot=section?[...section.children].at(-1):null;
      const sectionCards=section?[...section.querySelectorAll('.memory-entry')]:[];
      const footer=foot&&foot.classList.contains('memory-help')?{text:foot.textContent.trim(),box:plainBox(foot),button:foot.querySelector('button')?plainBox(foot.querySelector('button')):null,lastCard:sectionCards.length?plainBox(sectionCards.at(-1)):null,list:section.querySelector('.memory-entry-list')?plainBox(section.querySelector('.memory-entry-list')):null}:null;
      return {overflow:document.documentElement.scrollWidth>innerWidth||page.scrollWidth>page.clientWidth,outside,overlaps,buttons,entries:page.querySelectorAll('.memory-entry').length,requests:window.memoryFixture.calls,viewport:[innerWidth,innerHeight],footer};
    })()`));
    assert.equal(report.overflow, false); assert.deepEqual(report.outside, []); assert.equal(report.overlaps, false);
    assert.ok(report.buttons.length); assert.ok(report.buttons.every(button => button.hit));
    if (sample === 'expanded') assert.ok(report.buttons.some(button => button.label === '留下'));
    assert.deepEqual(report.console.filter(item => item.level === 'error' || item.level === 3), []);
    fs.writeFileSync(path.join(output, `${width}-${sample}.png`), (await win.webContents.capturePage()).toPNG());
  } catch (error) { report.error = error.stack; }
  finally {
    fs.writeFileSync(path.join(output, `${width}-${sample}.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
