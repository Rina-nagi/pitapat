const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [dir, output, scene] = process.argv.slice(2);
app.setPath('home', path.join(dir, 'home'));
app.setPath('appData', path.join(dir, 'app-data'));
app.setPath('userData', path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, useContentSize: true, enableLargerThanScreen: true, width: 390, height: 844, webPreferences: { sandbox: true, backgroundThrottling: false, partition: scene } });
    const errors = [];
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
    const settle = async () => { await delay(100); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
    const wait = async fn => { for (let n = 0; n < 150; n++) { if (await js(fn)) return; await delay(30); } throw Error('not ready: ' + fn); };
    const stats = () => js(() => {
      const node = document.querySelector('[role=log]');
      const rows = [...node.querySelectorAll('[data-chat-message-id]')];
      const top = node.getBoundingClientRect().top;
      const visible = rows.find(row => row.getBoundingClientRect().bottom > top + 1 && row.getBoundingClientRect().top < top + node.clientHeight);
      return { count: rows.length, first: rows[0]?.dataset.chatMessageId, last: rows.at(-1)?.dataset.chatMessageId, visible: visible?.dataset.chatMessageId, offset: visible?.getBoundingClientRect().top - top, gap: node.scrollHeight - node.scrollTop - node.clientHeight, jumping: !!document.querySelector('.jump-latest-button'), badge: document.querySelector('.jump-latest-badge')?.textContent, held: window.fixture.messages.length, reads: window.fixture.reads };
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
        const deltaY = where === 'up' ? -120 : 120;
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY }));
        node.scrollTop = where === 'up' ? 1 : node.scrollHeight;
        const top = node.getBoundingClientRect().top;
        const visible = [...node.querySelectorAll('[data-chat-message-id]')].find(row => row.getBoundingClientRect().bottom > top + 1 && row.getBoundingClientRect().top < top + node.clientHeight);
        const before = { visible: visible?.dataset.chatMessageId, offset: visible?.getBoundingClientRect().top - top };
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
        return before;
      }, where);
      await settle();
      return before;
    };
    const selectText = async selector => {
      const points = await js(selector => {
        const element = document.querySelector(selector);
        element.scrollIntoView({ block: 'center' });
        window.getSelection().removeAllRanges();
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        const y = Math.max(document.querySelector('[role=log]').getBoundingClientRect().top, rect.top) + parseFloat(style.fontSize) / 2;
        return { start: Math.ceil(rect.left + 2), end: Math.floor(rect.right - 2), y: Math.ceil(y), userSelect: style.userSelect };
      }, selector);
      win.webContents.sendInputEvent({ type: 'mouseDown', x: points.start, y: points.y, button: 'left', clickCount: 1 });
      for (let step = 1; step <= 8; step++) win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(points.start + (points.end - points.start) * step / 8), y: points.y, button: 'left', modifiers: ['leftButtonDown'] });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: points.end, y: points.y, button: 'left', clickCount: 1 });
      await settle();
      return { userSelect: points.userSelect, text: await js(() => String(window.getSelection())), intercepted: await js(selector => !document.querySelector(selector).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })), selector) };
    };
    const initial = [];
    for (const count of [200, 1000, 700]) {
      await win.loadFile(path.join(dir, 'index.html'), { query: { scene, n: String(count) } });
      await wait(() => document.querySelectorAll('[data-chat-message-id]').length > 0);
      await settle();
      const current = await stats();
      assert.equal(current.held, count);
      assert.equal(current.count, 50, scene + ' initially mounts 50 of ' + count);
      assert.equal(current.first, 'm' + (count - 49), JSON.stringify({ scene, count, current }));
      assert.equal(current.last, 'm' + count, JSON.stringify({ scene, count, current }));
      initial.push(current);
    }
    const contentSize = win.getContentSize();
    if (process.platform === 'win32') assert.ok(contentSize.every((size, index) => Math.abs(size - [390, 844][index]) <= 2), JSON.stringify({ scene, contentSize }));
    else assert.deepEqual(contentSize, [390, 844]);
    if (scene === 'private') fs.writeFileSync(path.join(output, 'private-bottom.png'), (await win.webContents.capturePage()).toPNG());
    for (const count of [100, 150, 150]) {
      const before = await edge('up');
      await unchanged(before);
      assert.equal((await stats()).count, count, scene + ' grow/trim');
    }
    assert.equal((await stats()).reads, 0, 'only mounts already held history');
    const detached = await stats();
    await js(() => window.fixture.push()); await settle();
    assert.equal((await stats()).last, detached.last, 'new tail stays unmounted');
    assert.equal((await stats()).badge, '1', 'new tail still counted');
    await unchanged(detached);
    if (scene === 'private') fs.writeFileSync(path.join(output, 'private-older.png'), (await win.webContents.capturePage()).toPNG());
    for (let n = 0; n < 6 && (await stats()).last !== 'm701'; n++) {
      await edge('down');
      const current = await stats();
      assert.ok(current.count <= 150);
      if (current.last !== 'm701') assert.equal(current.jumping, true, 'not following an unloaded tail');
    }
    assert.equal((await stats()).last, 'm701', 'downward window reaches newest');
    await edge('down');
    await js(() => window.fixture.push(60)); await settle();
    const following = await stats();
    assert.ok(following.count <= 100 && following.gap <= 1, JSON.stringify({ scene, following }));
    await edge('up'); await edge('up'); await edge('up');
    await js(() => document.querySelector('.jump-latest-button').click()); await settle(); await delay(400);
    assert.equal((await stats()).count, 50, 'jump resets to recent 50');
    assert.ok((await stats()).gap <= 1, 'jump sticks to latest');
    await js(() => window.fixture.hide()); await settle();
    await js(() => { window.fixture.remember(250); window.fixture.show(); }); await settle();
    const restored = await stats();
    assert.equal(restored.first, 'm225', 'saved anchor starts 25 messages earlier');
    await unchanged({ visible: 'm250', offset: -12 });
    await js(() => window.fixture.hide()); await settle();
    const saved = await js(() => JSON.parse(localStorage.getItem(window.fixture.storageKey)));
    assert.equal(saved.id, scene === 'home' ? '250' : 250);
    assert.equal(saved.off, -12, 'leaving without movement preserves the original exact offset');
    await js(() => window.fixture.show()); await settle();
    await js(() => { const node = document.querySelector('[role=log]'); node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 3 })); node.scrollTop += 3; node.dispatchEvent(new Event('scroll')); node.dispatchEvent(new Event('scrollend')); }); await settle();
    const moved = await stats();
    await js(() => window.fixture.hide()); await settle();
    const movedSaved = await js(() => JSON.parse(localStorage.getItem(window.fixture.storageKey)));
    assert.notEqual(movedSaved.off, saved.off, 'real scrolling must update the saved offset');
    assert.equal(movedSaved.off, moved.offset, 'save reads the actual moved geometry');
    let system = null;
    if (scene === 'home') {
      await win.loadFile(path.join(dir, 'index.html'), { query: { scene, n: '700', system: '1' } }); await settle();
      await js(() => document.querySelector('.home-system button').click()); await settle();
      const before = await js(() => {
        const node = document.querySelector('[role=log]'), row = node.querySelector('.home-system');
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
        node.scrollTop = 1;
        const state = { offset: row.getBoundingClientRect().top - node.getBoundingClientRect().top, height: row.getBoundingClientRect().height, viewport: node.clientHeight, copyBody: !!row.querySelector('[data-copy-body]') };
        node.dispatchEvent(new Event('scroll'));
        node.dispatchEvent(new Event('scrollend'));
        return state;
      });
      await settle();
      const after = await js(() => {
        const node = document.querySelector('[role=log]'), row = node.querySelector('.home-system');
        return { offset: row.getBoundingClientRect().top - node.getBoundingClientRect().top, count: node.querySelectorAll('.home-message, .home-system').length, older: !!node.querySelector('[data-chat-message-id="m650"]'), copyBody: !!row.querySelector('[data-copy-body]'), reads: window.fixture.reads };
      });
      const ordinary = await selectText('[data-chat-message-id="m652"] [data-copy-body]');
      const systemText = await selectText('.home-system-full p');
      system = { before, after, selection: { ordinary, system: systemText } };
      fs.writeFileSync(path.join(output, 'home-system-edge.png'), (await win.webContents.capturePage()).toPNG());
      fs.writeFileSync(path.join(output, 'home-system-report.json'), JSON.stringify(system, null, 2));
      assert.ok(before.height > before.viewport, 'expanded system notification occupies the viewport');
      assert.equal(before.copyBody, false, 'system notification has no copy body');
      assert.equal(after.copyBody, false, 'window anchors must not give system notifications a copy body');
      assert.equal(after.older, true, 'scrolling above a tall system notification mounts held history');
      assert.equal(after.count, 100, 'system notification uses the existing window page size');
      assert.ok(Math.abs(after.offset - before.offset) <= 1, JSON.stringify(system));
      assert.equal(after.reads, 0, 'system notification mounts held messages without fetching history');
      assert.ok(ordinary.text.length > 0, JSON.stringify(ordinary));
      assert.equal(ordinary.intercepted, true, 'ordinary selected body enters message selection handling');
      assert.ok(systemText.text.length > 0, 'system native text selection is preserved');
      assert.equal(systemText.intercepted, false, 'system text stays outside message selection handling');
      console.log('PASS tall system notification mounts older held rows without moving; system message-copy eligibility and native text selection stay unchanged');
    }
    assert.deepEqual(errors, [], scene + ' console');
    const report = { scene, passed: true, contentSize, initial, detached, following, restored, saved, moved, movedSaved, system };
    fs.writeFileSync(path.join(output, scene + '-report.json'), JSON.stringify(report, null, 2));
    console.log('PASS ' + scene + ' 200/700/1000 held, bounded mount, prepend/trim/follow/jump, exact restore and real movement');
    app.exit(0);
  } catch (error) { console.error(error.stack); app.exit(1); }
});
