const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const [dir, scene, samples] = process.argv.slice(2);
app.setPath('home', path.join(dir, 'home'));
app.setPath('appData', path.join(dir, 'app-data'));
app.setPath('userData', path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const errors = [];
  try {
    const win = new BrowserWindow({ show: false, useContentSize: true, width: 1440, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
    const settle = async () => { await delay(100); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
    const wait = async (fn, ...args) => { for (let n = 0; n < 150; n++) { if (await js(fn, ...args)) return; await delay(20); } throw Error('not ready: ' + fn); };
    const click = async selector => { await js(selector => { const node = document.querySelector(selector); if (!node) throw Error('missing click target: ' + selector); node.click(); }, selector); await settle(); };
    const patch = async update => { await js(update => window.fixture.patch(update), update); await settle(); };
    const hits = kind => js(kind => window.callbackHits.filter(hit => hit.kind === kind), kind);
    const counts = () => js(() => ({ ...window.renderCounts }));
    await win.loadFile(path.join(dir, 'index.html'), { hash: 'scene=' + scene });
    await wait(() => window.fixture && document.querySelector('[data-chat-message-id="m700"]'));
    await js(() => document.fonts.ready); await settle();
    if (samples) fs.writeFileSync(path.join(samples, scene + '-700-streaming.png'), (await win.webContents.capturePage()).toPNG());
    const initial = await counts();
    assert.ok(Object.keys(initial).length > 20 && initial.m700 > 0, 'counters observe genuinely mounted message bodies: ' + JSON.stringify(initial));
    if (scene === 'group') {
      assert.ok(initial.m697 > 0, 'counter includes the real historical order card body');
      assert.equal(await js(() => { const card = document.querySelector('.group-order-card[data-chat-message-id="m697"]'); return !!card && card.getBoundingClientRect().height > 0 && card.textContent.includes('旧工单卡片'); }), true);
    }
    for (const mode of ['text', 'tick']) {
      const before = await counts();
      await js(mode => window.fixture.advance(mode), mode); await settle();
      const after = await counts();
      assert.ok(after.m700 > before.m700, mode + ': changed tail is rendered');
      if (scene === 'group') console.log(JSON.stringify({ mode, orderCard: [before.m697, after.m697], ordinaryOld: [before.m698, after.m698], changedTail: [before.m700, after.m700] }));
      for (const [id, count] of Object.entries(before)) if (id !== 'm700') assert.equal(after[id], count, mode + ': unchanged ' + id + ' must not render again');
    }
    const beforeCallbacks = await counts();
    const beforeReads = await js(() => window.attachmentReads);
    await js(() => window.fixture.callbacks()); await settle();
    assert.deepEqual(await counts(), beforeCallbacks, 'new callback identities and equal new objects do not redraw old bodies');
    assert.equal(await js(() => window.attachmentReads), beforeReads, 'callbacks alone do not reread history images');
    await click('[data-chat-message-id="m680"] .message-path-link');
    assert.equal((await hits('file')).at(-1).version, 2, 'file click uses the latest callback');
    await patch({ workDir: '/workspace/second' });
    await js(() => { const row = document.querySelector('[data-chat-message-id="m680"]'); [...row.querySelectorAll('.message-path-link')].find(node => node.textContent.includes('docs/sample.md')).click(); });
    assert.match((await hits('file')).at(-1).value.path, /second\/docs\/sample\.md$/, 'changed file context reaches the real link');
    await js(() => window.fixture.change('m665', { text: '旧消息自己改了', content: '旧消息自己改了' })); await settle();
    assert.match(await js(() => document.querySelector('[data-chat-message-id="m665"]').textContent), /旧消息自己改了/);
    if (scene === 'private') {
      await click('[data-chat-message-id="m670"] [aria-label="撤回"]');
      await click('dialog[open] button[data-variant="danger"]');
      assert.deepEqual((await hits('round')).at(-1), { kind: 'round', value: { action: 'retract', id: 'round-v1' }, version: 2 }, 'retract uses the latest callback');
      await click('[data-chat-message-id="m680"] a[href="https://example.org/"]');
      assert.deepEqual((await hits('link')).at(-1), { kind: 'link', value: 'https://example.org/', version: 2 }, 'normal link uses the latest callback');
      const background = '.background-task-action[data-task-id="completed-task"]';
      await js(() => [...document.querySelectorAll('.turn-process-group>details:not([open])>.turn-process-summary')].filter(node => node.querySelector('.background-task-dot')).forEach(node => node.click())); await settle();
      await click(background + ' button.background-task-action-heading');
      assert.deepEqual((await hits('background')).at(-1), { kind: 'background', value: 'completed-task', version: 2 }, 'background task uses the latest callback');
      await patch({ roundDisabled: true });
      assert.equal(await js(() => document.querySelector('[data-chat-message-id="m670"] [aria-label="撤回"]').disabled), true);
      await patch({ roundDisabled: false, roundMessageId: 'round-v2', washLocked: true, loginNeeded: true });
      await click('[data-chat-message-id="m670"] [aria-label="重新生成"]');
      assert.equal((await hits('round')).at(-1).value.id, 'round-v2', 'changed retract candidate reaches the action');
      assert.match(await js(() => document.querySelector('[data-chat-message-id="m655"]').textContent), /攒着，登录好了一起递/);
      assert.match(await js(() => document.querySelector('.wash-progress').textContent), /窗口锁住了/);
      const imageBefore = await js(() => ({ reads: window.attachmentReads, url: document.querySelector('img[alt="photo.png"]').src }));
      await patch({ attachmentRevision: 1 });
      await wait(reads => window.attachmentReads > reads && document.querySelector('img[alt="photo.png"]')?.src, imageBefore.reads);
      assert.notEqual(await js(() => document.querySelector('img[alt="photo.png"]').src), imageBefore.url, 'attachment revision rereads the real image');
      const beforeWaiting = (await counts()).m700;
      await patch({ waiting: true });
      assert.ok((await counts()).m700 > beforeWaiting, 'approval state reaches the message body');
      const waitingSummary = await js(() => ({ active: !!document.querySelector('[data-chat-message-id="m700"] .process-current-activity'), row: document.querySelector('[data-chat-message-id="m700"]')?.outerHTML }));
      assert.equal(waitingSummary.active, true, 'approval state updates the visible summary: ' + JSON.stringify({ ...waitingSummary, errors }));
      const beforeDisconnect = (await counts()).m700;
      await patch({ disconnected: true });
      assert.ok((await counts()).m700 > beforeDisconnect, 'disconnect state reaches the message body');
      assert.equal(await js(() => !!document.querySelector('[data-chat-message-id="m700"] .process-current-activity')), false, 'disconnected activity is not presented as live');
    }
    if (scene === 'group') {
      const beforeCard = (await counts()).m697;
      await js(() => window.fixture.change('m697', { date: new Date(1700000000000 + 697001).toISOString(), orderCard: { id: 'DEMO-001', title: '工单卡片自己改了', status: 'closed', fromStatus: 'in_progress', assignee: '另一位窗口', comment: '已经完成' } })); await settle();
      assert.ok((await counts()).m697 > beforeCard, 'changed order card data renders again');
      const card = await js(() => { const row = document.querySelector('.group-order-card[data-chat-message-id="m697"]'); return { title: row.querySelector('h3').textContent, state: row.querySelector('.group-order-state').textContent, people: row.querySelector('.group-order-people').textContent, comment: row.querySelector('p').textContent }; });
      assert.deepEqual(card, { title: '工单卡片自己改了', state: '已完成', people: '指派：另一位窗口', comment: '已经完成' });
    }
    if (scene === 'home') {
      await click('[data-chat-message-id="m699"] .home-delivery button');
      assert.equal((await hits('retry')).at(-1).version, 2);
      await patch({ connected: false });
      assert.equal(await js(() => document.querySelector('[data-chat-message-id="m699"] .home-delivery button').disabled), true, 'disconnect updates an old failed message');
      await patch({ connected: true });
      assert.equal(await js(() => document.querySelector('[data-chat-message-id="m699"] .home-delivery button').disabled), false);
    }
    assert.deepEqual(errors, [], 'no renderer console errors');
    console.log(JSON.stringify({ scene, mountedBodies: Object.keys(initial).length, unchangedOldBodies: true, changedOwnData: true, latestCallbacks: true }));
    win.destroy(); app.exit(0);
  } catch (error) { console.error(error.stack, JSON.stringify(errors)); app.exit(1); }
});
