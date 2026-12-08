const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');

module.exports = async function ({ runDir, output, label, screenshots, platform, kind, phase, base }) {
  const home = path.join(runDir, 'home'), userData = path.join(runDir, 'user-data');
  fs.mkdirSync(home); fs.mkdirSync(userData); app.setPath('home', home); app.setPath('userData', userData); app.setPath('sessionData', userData);
  const paths = { home: app.getPath('home'), userData: app.getPath('userData'), sessionData: app.getPath('sessionData') };
  assert.equal(paths.home, home); assert.equal(paths.userData, userData); assert.equal(paths.sessionData, userData);
  const report = { platform, kind, phase, paths, samples: [], console: [], errors: [], expectedNetworkErrors: [], checks: [] };
  let win, expectingWriteFailure = false;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const width = platform === 'mobile' ? 390 : kind.endsWith('narrow') ? 960 : 1100, height = platform === 'mobile' ? 844 : 900;
  const visibleIds = ['a', 'a-side', 'b', 'b-side'], visibleNames = ['甲', '甲 · 界面线', '乙', '乙 · 故事线'];
  const originalIds = ['b-side', 'a-sleep', 'a', 'b', 'a-side'];
  const renamed = { app: '新的工单群', home: '新的家群', meeting: '新的会议名' };
  const defaults = { app: '工单群', home: '样张家群', meeting: '暂停中的会议' };
  app.on('window-all-closed', () => {});
  try {
    await app.whenReady();
    win = new BrowserWindow({ show: false, width, height, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => {
      const row = { level: event.level, message: event.message }; report.console.push(row);
      if (event.level !== 'error') return;
      if (expectingWriteFailure && /Failed to load resource:.*500/.test(event.message)) report.expectedNetworkErrors.push(row);
      else report.errors.push(row);
    });
    const js = code => win.webContents.executeJavaScript(code, true);
    const wait = async (condition, description = condition) => {
      for (let i = 0; i < 200; i++) { if (await js(condition)) return; await delay(20); }
      throw Error(`Missing ${description}: ` + await js('document.body.innerText'));
    };
    const click = async selector => { await wait(`!!document.querySelector(${JSON.stringify(selector)})`); await js(`document.querySelector(${JSON.stringify(selector)}).click()`); await delay(50); };
    const state = async () => (await fetch(`${base}/sample/state`)).json();
    const control = async body => { const response = await fetch(`${base}/sample/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(response.status, 200); return response.json(); };
    const snap = async name => {
      await js('document.fonts.ready'); await delay(80);
      const geometry = await js('({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})');
      const file = `${label}-${platform}-${kind}-${phase}-${name}.png`;
      if (screenshots) fs.writeFileSync(path.join(output, file), (await win.webContents.capturePage()).toPNG());
      report.samples.push({ name, file: screenshots ? file : null, geometry }); console.log(`${label} ${platform} ${kind} ${phase} ${name}`);
      assert.deepEqual(geometry, { width, height, overflow: false });
    };
    await win.loadURL(`${base}/${platform}/index.html?kind=${kind}`);
    await wait(platform === 'mobile' ? "!!document.querySelector('.mobile-nav')" : "!!document.querySelector('.desktop:not([hidden]) .tabs')");
    report.initialStorage = await js('window.groupInitialStorage'); assert.deepEqual(report.initialStorage, { local: 0, session: 0 });
    if (platform === 'mobile') {
      await js("[...document.querySelectorAll('.mobile-nav button')].find(n=>n.textContent==='group').click()");
      await wait("!!document.querySelector('.mobile-groups')");
      if (kind === 'names') {
        const expected = label === 'after' ? ['新的工单群', '新的家群'] : ['工单群', '样张家群'];
        await wait(`[...document.querySelectorAll('.mobile-groups .mobile-contact-card strong')].map(n=>n.textContent).join('|')===${JSON.stringify(expected.join('|'))}`);
        await snap('persisted-list'); report.checks.push('phone reads actual persisted names');
      } else {
        await js("[...document.querySelectorAll('.mobile-groups button')].find(n=>n.querySelector('strong')?.textContent==='工单群').click()");
        await wait("!!document.querySelector('.mobile-composer') && !document.querySelector('.mnav-under')");
        const members = await js("[...document.querySelectorAll('.mobile-crew-members [data-member]')].map(n=>n.dataset.member)");
        assert.deepEqual(members, originalIds); report.checks.push('phone header retains original side-window policy');
        if (kind === 'mention') {
          await click('[aria-label="选择要@的成员"]');
          await wait("!!document.querySelector('.mobile-mention-menu')");
          const names = await js("[...document.querySelectorAll('.mobile-mention-menu button')].map(n=>n.textContent)");
          if (label === 'after') assert.deepEqual(names, visibleNames); else assert.equal(names.length, 5);
        }
        await snap(kind);
      }
    } else {
      await js("[...document.querySelectorAll('.desktop:not([hidden]) .tabs button')].find(n=>n.textContent==='group').click()");
      await js("document.querySelector('.desktop:not([hidden]) .sidebar button.session').click()");
      await wait("!!document.querySelector('.group-title') && document.querySelectorAll('.meeting-list-row').length===3");
      const members = await js("[...document.querySelectorAll('.group-members [data-member]')].map(n=>n.dataset.member)");
      assert.deepEqual(members, [...(label === 'after' ? ['a', 'b'] : originalIds), ...(kind.startsWith('crowded') ? Array.from({ length: 16 }, (_, index) => `crowded-${index}`) : [])]);
      assert.equal(await js("document.body.innerText.includes('群聊消息')"), label === 'before');
      if (kind === 'top') await snap('top');
      if (kind.startsWith('long-name') || kind.startsWith('crowded')) {
        const long = kind.startsWith('long-name'), expected = label === 'before' ? '工单群' : long ? '群'.repeat(60) : kind === 'crowded-short' ? '新的工单群' : '工单群';
        await wait(`document.querySelector('.group-title').textContent===${JSON.stringify(expected)}`);
        report.titleLayout = await js("(()=>{const t=document.querySelector('.group-title'),g=document.querySelector('.group-heading'),s=g.querySelector('.group-interjection-entry'),m=g.querySelector('.group-members'),u=m.querySelector('ul'),r=document.createRange();r.selectNodeContents(t);const css=getComputedStyle(t);return{title:t.getBoundingClientRect().toJSON(),text:r.getBoundingClientRect().toJSON(),heading:g.getBoundingClientRect().toJSON(),settings:s.getBoundingClientRect().toJSON(),members:m.getBoundingClientRect().toJSON(),scroll:t.scrollWidth,client:t.clientWidth,tooltip:t.getAttribute('aria-description'),ellipsis:css.textOverflow,overflow:css.overflow,whiteSpace:css.whiteSpace,memberScroll:u.scrollWidth,memberClient:u.clientWidth}})()");
        await snap(kind);
        const box = report.titleLayout;
        assert.ok(box.title.right <= box.members.left && box.members.right <= box.settings.left && box.settings.right <= box.heading.right && box.settings.right <= width && box.settings.top >= box.heading.top && box.settings.bottom <= box.heading.bottom && box.title.height <= box.heading.height && box.members.width >= 24, 'group title and visible member strip must leave the complete settings control inside the header');
        if (long && label === 'after') {
          assert.ok(box.scroll > box.client); assert.equal(box.ellipsis, 'ellipsis'); assert.equal(box.whiteSpace, 'nowrap'); assert.equal(box.tooltip, expected);
        } else {
          assert.ok(box.text.width <= box.title.width + 0.5 && box.scroll <= box.client, 'default and short titles remain complete even with a full member strip');
        }
        if (kind.startsWith('crowded')) assert.ok(box.memberScroll > box.memberClient, 'overflow remains in the original member strip');
        if (kind === 'crowded-default') {
          for (const [selector, name] of [['.home-sidebar-name', '样张家群'], ['.meeting-list-row', label === 'before' ? '会议室' : '界面讨论室']]) {
            await click(selector); await wait(`document.querySelector('.conversation-header h2')?.textContent===${JSON.stringify(name)}`);
            const title = await js("(()=>{const t=document.querySelector('.conversation-header h2'),r=t.getBoundingClientRect();return{scroll:t.scrollWidth,client:t.clientWidth,left:r.left,right:r.right,height:r.height,header:document.querySelector('.conversation-header').getBoundingClientRect().toJSON()}})()");
            assert.ok(title.scroll <= title.client && title.left >= title.header.left && title.right <= title.header.right && title.height <= title.header.height);
            await snap(name);
          }
        }
      }
      if (kind === 'mention') {
        await click('[aria-label="唤醒群成员"]'); await wait("!!document.querySelector('.mention-menu [role=menuitem]')");
        const names = await js("[...document.querySelectorAll('.mention-menu [role=menuitem]')].map(n=>n.textContent)");
        if (label === 'after') assert.deepEqual(names, visibleNames); else assert.equal(names.length, 5);
        await snap('mention');
      }
      if (kind === 'interjection') {
        const entryText = await js("document.querySelector('[aria-label=\"工单群插话设置\"]').textContent");
        assert.equal(entryText, label === 'after' ? '' : '插话设置');
        await click('[aria-label="工单群插话设置"]'); await wait("!!document.querySelector('dialog input[inputmode=numeric]')");
        const ids = await js("[...document.querySelectorAll('dialog input[type=checkbox]')].map(n=>n.value)");
        assert.deepEqual(ids, ['human', ...(label === 'after' ? visibleIds : originalIds)]);
        await snap('interjection');
        await js("(()=>{const n=document.querySelector('dialog input[inputmode=numeric]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,'21');n.dispatchEvent(new Event('input',{bubbles:true}))})()");
        await js("document.querySelector('dialog form').requestSubmit()"); await wait("!document.querySelector('dialog[open]')");
        assert.deepEqual((await state()).settings.groups.app.senders, ['human', 'a-sleep']);
        report.checks.push('hidden collected sender is preserved in actual PUT');
      }
      if (kind === 'create') {
        await click('[aria-label="新建群聊"]'); await wait("!!document.querySelector('dialog input[type=checkbox]')");
        const names = await js("[...document.querySelectorAll('dialog input[type=checkbox]')].map(n=>n.closest('label').textContent)");
        if (label === 'after') assert.deepEqual(names, visibleNames); else assert.equal(names.length, 5);
        assert.equal(await js("document.querySelector('dialog').textContent.includes('工作群')"), label === 'before');
        assert.equal(await js("document.querySelector('dialog button[type=submit]').disabled"), true);
        await snap('create');
      }
      if (kind.startsWith('rename-')) {
        const group = kind.slice(7); let targetName = phase === 'reopen' ? renamed[group] : defaults[group];
        const target = () => group === 'meeting' ? `[...document.querySelectorAll('.meeting-list-row')].find(n=>n.querySelector('strong').textContent===${JSON.stringify(targetName)})` : `[...document.querySelectorAll('.sidebar-scroll button.session')].find(n=>${group === 'home' ? '' : '!'}n.querySelector('.home-sidebar-name'))`;
        if (group === 'home') { await js(`${target()}.click()`); await wait("!!document.querySelector('.home-group-heading')"); }
        if (group === 'meeting') { await js("[...document.querySelectorAll('.meeting-list-row')].find(n=>n.querySelector('strong').textContent==='界面讨论室').click()"); await wait("!!document.querySelector('.meeting-room')"); }
        const openMenu = async () => {
          const point = await js(`(()=>{const n=${target()};n.scrollIntoView({block:'nearest'});const r=n.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
          await delay(80);
          win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point });
          win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point });
          await delay(80);
        };
        const openRename = async () => { await openMenu(); await wait("!!document.querySelector('[role=menu][aria-label=群聊菜单] button:not(:disabled)')"); await click('[role="menu"][aria-label="群聊菜单"] button'); await wait("!!document.querySelector('#group-name')"); };
        const fill = async value => { await js(`(()=>{const n=document.querySelector('#group-name');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}))})()`); };
        const save = async value => { await fill(value); await js("document.querySelector('dialog form').requestSubmit()"); await wait("!document.querySelector('dialog[open]')"); };
        if (label === 'before') {
          await openMenu(); assert.equal(await js("!!document.querySelector('[role=menu][aria-label=群聊菜单]')"), false);
          await snap('no-menu-or-dialog'); report.checks.push('baseline has no group rename menu or dialog; no synthetic replacement was rendered');
        } else if (phase === 'reopen') {
          await wait(`!!${target()}`); assert.equal((await state())[group === 'meeting' ? 'meetings' : 'names'] !== undefined, true);
          if (group === 'meeting') { await js(`${target()}.click()`); await wait(`document.querySelector('.conversation-header h2')?.textContent===${JSON.stringify(targetName)}`); }
          else await wait(`document.querySelector('.conversation-header h2')?.textContent===${JSON.stringify(targetName)}`);
          await snap('reopened');
          if (group !== 'meeting') {
            await openRename(); await save(''); targetName = defaults[group];
            await wait(`document.querySelector('.conversation-header h2')?.textContent===${JSON.stringify(targetName)}`);
            assert.equal((await state()).names[group], null); await snap('empty-restores-default');
          } else {
            const before = (await state()).calls.filter(call => call.method === 'PATCH').length;
            await openRename(); await fill('  '); await js("document.querySelector('dialog form').requestSubmit()");
            await wait("document.querySelector('#group-name-error')?.textContent.includes('还没有写好')");
            assert.equal((await state()).calls.filter(call => call.method === 'PATCH').length, before); await snap('empty-remains-required');
          }
        } else {
          await openMenu(); await wait("!!document.querySelector('[role=menu][aria-label=群聊菜单] button:not(:disabled)')"); await snap('context-menu');
          await click('[role="menu"][aria-label="群聊菜单"] button'); await wait("!!document.querySelector('#group-name')");
          assert.deepEqual(await js("({id:document.activeElement.id,start:document.activeElement.selectionStart,end:document.activeElement.selectionEnd,value:document.activeElement.value})"), { id: 'group-name', start: 0, end: targetName.length, value: targetName });
          await snap('rename-dialog'); await save(renamed[group]); targetName = renamed[group];
          await wait(`!!${target()}`);
          assert.equal(await js(`document.activeElement===${target()}`), true, 'dialog returns focus to the real sidebar trigger');
          if (group === 'meeting') {
            assert.equal(await js("document.querySelector('.conversation-header h2').textContent"), '界面讨论室', 'renaming an unselected room does not switch selection');
            const written = (await state()).calls.filter(call => call.method === 'PATCH'); assert.deepEqual(written.map(call => [call.route, call.body]), [['/api/meetings/room-2', { topic: renamed[group] }]]);
            await js(`${target()}.click()`);
          } else assert.equal((await state()).names[group], renamed[group]);
          await wait(`document.querySelector('.conversation-header h2')?.textContent===${JSON.stringify(renamed[group])}`); await snap('saved');
          if (group === 'app') {
            await control({ action: 'fail-name-write', value: true }); await openRename(); await fill('失败的草稿'); expectingWriteFailure = true;
            await js("document.querySelector('dialog form').requestSubmit()"); await wait("document.querySelector('#group-name-error')?.textContent.includes('group_names_write_failed')");
            assert.equal(await js("document.querySelector('#group-name').value"), '失败的草稿'); assert.equal((await state()).names.app, renamed.app);
            await snap('failed-keeps-draft'); await click('dialog .ui-dialog-actions button[type=button]');
            await control({ action: 'fail-name-write', value: false }); await delay(100); expectingWriteFailure = false;
            assert.equal((await state()).calls.filter(call => call.status === 500).length, 1);
          }
        }
      }
    }
    assert.deepEqual(report.errors, []);
  } catch (error) { report.error = error.stack; console.error(error); }
  finally {
    fs.writeFileSync(path.join(output, `${label}-${platform}-${kind}-${phase}.json`), JSON.stringify(report, null, 2));
    win?.destroy(); app.exit(report.error ? 1 : 0);
  }
};
