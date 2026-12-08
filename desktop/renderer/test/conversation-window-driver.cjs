const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [dir, output, sceneArg] = process.argv.slice(2);
app.setPath('home', path.join(dir, 'home'));
app.setPath('appData', path.join(dir, 'app-data'));
app.setPath('userData', path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = [];
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  try {
    for (const scene of [sceneArg]) {
      const win = new BrowserWindow({ show: false, useContentSize: true, width: 1440, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false, partition: scene } });
      const errors = [];
      win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
      const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
      const settle = async () => { await delay(80); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
      const wait = async (fn, ...args) => { for (let n = 0; n < 150; n++) { if (await js(fn, ...args)) return; await delay(30); } throw Error('not ready: ' + fn); };
      const stats = () => js(() => {
        const node = document.querySelector('[role=log]');
        const rows = [...node.querySelectorAll('[data-chat-message-id]')];
        const top = node.getBoundingClientRect().top;
        const visible = rows.find(row => row.getBoundingClientRect().bottom > top && row.getBoundingClientRect().top < top + node.clientHeight);
        return { count: rows.length, first: rows[0]?.dataset.chatMessageId, last: rows.at(-1)?.dataset.chatMessageId, visible: visible?.dataset.chatMessageId, offset: visible?.getBoundingClientRect().top - top, gap: node.scrollHeight - node.scrollTop - node.clientHeight, jumping: !!document.querySelector('.jump-latest-button'), badge: document.querySelector('.jump-latest-badge')?.textContent, reads: window.fixture.reads };
      });
      const unchanged = async before => {
        const after = await js(id => {
          const node = document.querySelector('[role=log]');
          const row = node.querySelector('[data-chat-message-id="' + id + '"]');
          return row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top : null;
        }, before.visible);
        assert.ok(after !== null && Math.abs(after - before.offset) <= 1, JSON.stringify({ scene, before, after }));
      };
      const edge = async where => {
        const before = await js(where => {
          const node = document.querySelector('[role=log]');
          const next = where === 'up' ? 1 : node.scrollHeight;
          const deltaY = where === 'up' ? -120 : 120;
          node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }));
          node.scrollTop = next;
          const top = node.getBoundingClientRect().top;
          const visible = [...node.querySelectorAll('[data-chat-message-id]')].find(row => row.getBoundingClientRect().bottom > top && row.getBoundingClientRect().top < top + node.clientHeight);
          node.dispatchEvent(new Event('scroll'));
          node.dispatchEvent(new Event('scrollend'));
          return { visible: visible?.dataset.chatMessageId, offset: visible?.getBoundingClientRect().top - top };
        }, where);
        await settle();
        return before;
      };
      await win.loadFile(path.join(dir, 'index.html'), { hash: 'scene=' + scene });
      await wait(() => document.querySelectorAll('[data-chat-message-id]').length > 0);
      await settle();
      assert.equal((await stats()).count, 50, scene + ' initially mounts 50 of 700');
      if (output && scene.endsWith('private')) fs.writeFileSync(path.join(output, scene + '-bottom.png'), (await win.webContents.capturePage()).toPNG());
      for (const count of [100, 150, 150]) {
        const before = await edge('up');
        await unchanged(before);
        assert.equal((await stats()).count, count, scene + ' grow/trim');
      }
      assert.equal((await stats()).reads, 0, 'only mounts already held history');
      const detached = await stats();
      await js(() => window.fixture.push()); await settle();
      assert.equal((await stats()).last, detached.last, 'new tail stays unmounted');
      await unchanged(detached);
      if (scene !== 'desktop-home') assert.equal((await stats()).badge, '1', 'new tail still counted');
      if (output && scene.endsWith('private')) fs.writeFileSync(path.join(output, scene + '-older.png'), (await win.webContents.capturePage()).toPNG());
      for (let n = 0; n < 6 && (await stats()).last !== 'm701'; n++) {
        await edge('down');
        const current = await stats();
        assert.ok(current.count <= 150);
        if (current.last !== 'm701' && scene !== 'desktop-home') assert.equal(current.jumping, true, 'not following an unloaded tail');
      }
      assert.equal((await stats()).last, 'm701', 'downward window reaches newest');
      await js(() => { const node = document.querySelector('[role=log]'); node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -10 })); node.scrollTop -= 10; node.dispatchEvent(new Event('scroll')); node.dispatchEvent(new Event('scrollend')); }); await settle();
      await edge('down');
      await js(() => window.fixture.push(60)); await settle();
      const following = await stats();
      assert.ok(following.count <= 100 && following.gap <= 1, JSON.stringify({ scene, following }));
      await edge('up'); await edge('up'); await edge('up');
      if (scene !== 'desktop-home') {
        await js(() => document.querySelector('.jump-latest-button').click()); await settle(); await delay(400);
        assert.equal((await stats()).count, 50, 'jump resets to recent 50');
        assert.ok((await stats()).gap <= 1, 'jump sticks to latest');
      }
      if (!scene.endsWith('home')) {
        for (let n = 0; n < 25 && (await stats()).first !== 'm1'; n++) await edge('up');
        assert.equal((await stats()).reads, 0);
        const before = await edge('up'); await settle();
        assert.equal((await stats()).reads, 1, 'readOlder only at held beginning');
        assert.equal((await stats()).first, 'm-49', 'returned page is mounted');
        await unchanged(before);
      }
      if (scene.endsWith('private')) {
        await js(() => window.fixture.hide()); await settle();
        await js(() => { window.fixture.remember(250); window.fixture.show(); }); await settle();
        const entered = await stats();
        assert.equal(entered.last, await js(() => window.fixture.messages.at(-1).id), 'private re-entry ignores the old saved reading page');
        assert.ok(entered.gap <= 1, 'private re-entry starts at the true latest bottom');
        for (let n = 0; n < 25 && !await js(() => document.querySelector('[data-chat-message-id="m250"]')); n++) await edge('up');
        await js(() => {
          const node = document.querySelector('[role=log]'), row = node.querySelector('[data-chat-message-id="m250"]');
          node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }));
          node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top + 12;
          node.dispatchEvent(new Event('scroll'));
          node.dispatchEvent(new Event('scrollend'));
        });
        await settle();
        await js(() => window.fixture.image(240));
        await wait(() => window.fixture.pictureWaiting(240));
        await settle();
        const before = await stats();
        await js(() => window.fixture.release(240));
        await wait(() => document.querySelector('img[alt="photo.png"]')?.naturalHeight > 0);
        await settle();
        await unchanged(before);
        await js(() => window.fixture.hide()); await settle();
        await js(() => {
          window.fixture.remember(window.fixture.messages.at(-1).rowId, true);
          window.fixture.push(); window.fixture.show();
        }); await settle();
        assert.equal((await stats()).last, await js(() => window.fixture.messages.at(-1).id), 're-entry includes new output after the previously remembered bottom');
        assert.ok((await stats()).gap <= 1);
        await win.loadFile(path.join(dir, 'index.html'), { query: { scenario: 'delayed' }, hash: 'scene=' + scene + '&n=0&saved=250' });
        await wait(() => window.fixture.messages.length === 0 && document.querySelector('[role=log]'));
        await js(() => window.fixture.push(100)); await settle();
        const delayed = await stats();
        assert.equal(delayed.last, 'm100', 'delayed first page starts at the latest message');
        assert.ok(delayed.gap <= 1);
        assert.equal(delayed.reads, 0, 'private entry does not hunt the old saved position');
      }
      if (scene.endsWith('home')) {
        const id = Number((await stats()).visible.slice(1)) - 1;
        await js(() => { document.querySelector('[role=log]').style.overflowAnchor = 'none'; });
        await js(id => window.fixture.image(id), id); await settle();
        await js(() => document.querySelector('.home-attachment>button').click());
        await wait(id => window.fixture.pictureWaiting(id), id);
        const before = await stats();
        const height = await js(id => document.querySelector('[data-chat-message-id="m' + id + '"]').getBoundingClientRect().height, id);
        await js(id => window.fixture.release(id), id);
        await wait(() => document.querySelector('.home-attachment-image img')?.naturalHeight > 0);
        await settle();
        assert.ok(await js((id, height) => document.querySelector('[data-chat-message-id="m' + id + '"]').getBoundingClientRect().height > height, id, height), 'loaded old home image really grows its row');
        await unchanged(before);
      }
      await js(() => window.fixture.forget());
      await win.loadFile(path.join(dir, 'index.html'), { query: { scenario: 'refresh' }, hash: 'scene=' + scene + '&n=1000' });
      await wait(() => document.querySelector('[data-chat-message-id="m1000"]'));
      await settle();
      for (let n = 0; n < 4; n++) await edge('up');
      assert.equal((await stats()).first, 'm751');
      await js(() => {
        const node = document.querySelector('[role=log]');
        const row = node.querySelector('[data-chat-message-id="m825"]');
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 }));
        node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top + 12;
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
      });
      await settle();
      const refreshing = await stats();
      assert.equal(refreshing.visible, 'm825');
      if (output) fs.writeFileSync(path.join(output, scene + '-refresh-before.png'), (await win.webContents.capturePage()).toPNG());
      await js(() => window.fixture.refresh()); await settle();
      assert.deepEqual(await js(() => {
        const rows = window.fixture.messages;
        return { count: rows.length, first: rows[0].id, last: rows.at(-1).id, retained: rows.some(row => row.id === 'm825') };
      }), { count: 201, first: 'm801', last: 'm1001', retained: true }, 'real latest-page merge trims the held prefix but retains m825');
      await unchanged(refreshing);
      if (output) fs.writeFileSync(path.join(output, scene + '-refresh-after.png'), (await win.webContents.capturePage()).toPNG());
      for (const edges of [['first'], ['last'], ['first', 'last']]) {
        const before = await stats();
        await js(ids => window.fixture.remove(ids), edges.map(edge => before[edge]));
        await settle();
        await unchanged(before);
        assert.ok((await stats()).count <= 150, 'recovered reading window stays bounded');
      }
      assert.equal((await stats()).reads, 0, 'refresh does not fetch older pages to hide a lost anchor');
      if (output) fs.writeFileSync(path.join(output, scene + '-refresh.png'), (await win.webContents.capturePage()).toPNG());
      console.log('PASS ' + scene + ' refresh/removing-head/tail/both keeps m825');
      assert.deepEqual(errors, [], scene + ' console');
      report.push({ scene, passed: true, final: await stats() });
      console.log('PASS ' + scene + ' window/anchor/follow/restore');
      win.destroy();
    }
    fs.writeFileSync(path.join(output || dir, sceneArg + '-report.json'), JSON.stringify(report, null, 2));
    app.exit(0);
  } catch (error) { console.error(error.stack); app.exit(1); }
});
