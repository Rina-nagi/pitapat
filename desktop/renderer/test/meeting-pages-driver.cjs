const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [base, dir, output, scene, mode] = process.argv.slice(2);
app.setPath('home', path.join(dir, 'home'));
app.setPath('appData', path.join(dir, 'app-data'));
app.setPath('userData', path.join(dir, 'user-data'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const watchdog = setTimeout(() => { console.error('meeting page watchdog: ' + scene); app.exit(9); }, 60000);

function session(win) {
  const js = (fn, ...args) => win.webContents.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')');
  const wait = async (fn, ...args) => { for (let i = 0; i < 150; i++) { if (await js(fn, ...args)) return; await delay(30); } throw new Error('not ready: ' + fn); };
  const settle = async () => { await delay(80); await js(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); };
  const shot = async name => fs.writeFileSync(path.join(output, `${mode}-${scene}-${name}.png`), (await win.webContents.capturePage()).toPNG());
  const stats = () => js(() => {
    const log = document.querySelector('[role=log]'), rows = [...(log?.querySelectorAll('[data-chat-message-id]') || [])];
    const top = log?.getBoundingClientRect().top;
    const visible = rows.find(row => row.getBoundingClientRect().bottom > top && row.getBoundingClientRect().top < top + log.clientHeight);
    return { held: window.fixture.meeting.messages.length, mounted: document.querySelectorAll('.chat-message').length, first: rows[0]?.dataset.chatMessageId, last: rows.at(-1)?.dataset.chatMessageId, visible: visible?.dataset.chatMessageId, offset: visible?.getBoundingClientRect().top - top, calls: window.fixture.calls.slice(), paging: window.fixture.meeting.paging };
  });
  const up = async () => { await js(() => { const log = document.querySelector('[role=log]'); const atEdge = log.scrollTop <= 0; log.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 })); if (!atEdge) { log.scrollTop = 0; log.dispatchEvent(new Event('scroll')); log.dispatchEvent(new Event('scrollend')); } }); await settle(); };
  return { js, wait, settle, shot, stats, up };
}

async function room(s, win) {
  await s.wait(() => window.fixture?.meeting.historyLoaded && document.querySelectorAll('.chat-message').length > 0); await s.settle();
  await s.shot('bottom');
  if (mode === 'before') return;
  const first = await s.stats(); assert.equal(first.held, 200); assert.equal(first.mounted, 50);
  assert.equal(first.calls.filter(route => route.includes('/history')).length, 1); assert.ok(first.calls.includes('/api/meetings/room-a/history?limit=200'));
  const edgeId = await s.js(() => String(window.fixture.meeting.messages[0].id));
  for (let i = 0; i < 12 && (await s.stats()).first !== edgeId; i++) { await s.up(); assert.ok((await s.stats()).mounted <= 150); }
  assert.equal((await s.stats()).first, edgeId); assert.equal((await s.stats()).held, 200);
  const long = await s.js(id => {
    const log = document.querySelector('[role=log]');
    log.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
    log.scrollTop = 1;
    const row = log.querySelector('[data-chat-message-id="' + id + '"]'), box = row.getBoundingClientRect(), viewport = log.getBoundingClientRect();
    const result = { tall: box.height > log.clientHeight, fills: box.top < viewport.bottom && box.bottom > viewport.bottom };
    log.dispatchEvent(new Event('scroll')); log.dispatchEvent(new Event('scrollend')); return result;
  }, edgeId);
  assert.deepEqual(long, { tall: true, fills: true }, 'the oldest held system row really fills the viewport');
  await s.wait(() => window.fixture.meeting.messages.length === 400); await s.settle();
  const older = await s.stats(); assert.ok(older.mounted <= 150); assert.equal(older.calls.filter(route => route.includes('&before=')).length, 1);
  await s.shot('older');
  for (let i = 0; i < 20 && (await s.stats()).held !== 450; i++) { await s.up(); assert.ok((await s.stats()).mounted <= 150); }
  await s.wait(() => window.fixture.meeting.messages.length === 450 && window.fixture.meeting.paging.older === null); await s.settle();
  assert.equal((await s.stats()).calls.filter(route => route.includes('&before=')).length, 2);
  assert.equal(await s.js(() => window.fixture.meeting.messages.length === new Set(window.fixture.meeting.messages.map(row => row.id)).size), true);
  const firstId = await s.js(() => String(window.fixture.meeting.messages[0].id));
  for (let i = 0; i < 12 && (await s.stats()).first !== firstId; i++) await s.up();
  assert.equal((await s.stats()).first, firstId); assert.ok((await s.stats()).mounted <= 150);
  assert.equal(await s.js(() => document.querySelector('[role=log]').textContent.includes('没有更早的了')), true);
  await s.shot('first');
  if (scene === 'desktop-room') { win.setContentSize(960, 900); await s.settle(); await s.shot('narrow'); }
}

async function edgeInput(s, win, newer = false) {
  const point = await s.js(() => { const box = document.querySelector('[role=log]').getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }; });
  if (scene.includes('keyboard')) {
    await s.js(() => document.querySelector('[role=log]').focus());
    const keyCode = newer ? 'PageDown' : 'PageUp';
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  } else if (scene.startsWith('mobile')) {
    if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
    const touch = require('./touch-input.cjs')(win.webContents);
    await touch.start([point]); await touch.move([{ ...point, y: point.y + (newer ? -80 : 80) }]); await touch.end();
  } else win.webContents.sendInputEvent({ type: 'mouseWheel', ...point, deltaY: newer ? -420 : 420, deltaX: 0, canScroll: true });
  await s.settle();
}

async function foldedRoom(s, win) {
  await s.wait(() => window.fixture?.meeting.historyLoaded && document.querySelector('.meeting-skipped')); await s.settle();
  const original = await s.stats();
  assert.equal(original.held, 200); assert.equal(original.mounted, 50);
  assert.equal(await s.js(() => { const log = document.querySelector('[role=log]'); return log.scrollHeight === log.clientHeight; }), true);
  if (scene.includes('keyboard')) {
    const guards = await s.js(() => ['textarea', '.meeting-skipped summary'].map(selector => {
      const event = new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true });
      document.querySelector(selector).dispatchEvent(event); return event.defaultPrevented;
    }));
    assert.deepEqual(guards, [false, false], 'input and child controls retain their own keys');
    assert.equal((await s.stats()).first, original.first);
  }
  await s.shot('folded-bottom'); await edgeInput(s, win);
  assert.notEqual((await s.stats()).first, original.first, 'collapsed messages can move older without scroll distance');
  for (let i = 0; i < 20 && (await s.stats()).paging.older !== null; i++) await edgeInput(s, win);
  await s.wait(() => window.fixture.meeting.messages.length === 450 && window.fixture.meeting.paging.older === null);
  const firstId = await s.js(() => String(window.fixture.meeting.messages[0].id));
  for (let i = 0; i < 10 && (await s.stats()).first !== firstId; i++) await edgeInput(s, win);
  const first = await s.stats(); assert.equal(first.first, firstId); assert.ok(first.mounted <= 150);
  assert.equal(first.calls.filter(route => route.includes('&before=')).length, 2);
  assert.equal(await s.js(() => [...document.querySelectorAll('.meeting-skipped')].every(group => !group.open)), true);
  assert.equal(await s.js(() => new Set(window.fixture.meeting.messages.map(row => row.id)).size), 450);
  await s.shot('folded-first');
  for (let i = 0; i < 15 && await s.js(() => !!document.querySelector('.jump-latest-dock')); i++) await edgeInput(s, win, true);
  assert.equal(await s.js(() => !!document.querySelector('.jump-latest-dock')), false, 'collapsed messages can return to latest without expanding');
  console.log('collapsed input pages', JSON.stringify({ initial: original.first, first: first.first, held: first.held, reads: 2, input: scene.includes('keyboard') ? 'PageUp' : scene.startsWith('mobile') ? 'touch' : 'wheel' }));
}

async function legacyRoom(s) {
  await s.wait(() => window.fixture?.meeting.historyLoaded); await s.settle();
  await s.js(() => {
    const fetch = window.fetch.bind(window); window.legacy = { recovered: false, reject: null };
    window.fetch = async (url, options) => {
      if (url === '/api/meetings/room-b/history?limit=200' && !window.legacy.recovered) return new Promise((_resolve, reject) => { window.legacy.reject = reject; });
      const response = await fetch(url, options);
      if (url !== '/api/meetings' && url !== '/api/meetings/room-b/history?limit=200') return response;
      const data = await response.json(); return new Response(JSON.stringify(url === '/api/meetings' ? { meetings: data.meetings } : { messages: data.messages }), { headers: { 'Content-Type': 'application/json' } });
    };
    return window.fixture.meeting.readList();
  });
  await s.js(() => window.fixture.select('room-b')); await s.wait(() => !!window.legacy.reject);
  const check = () => s.js(() => ({ id: window.fixture.meeting.room?.id, title: document.querySelector('.meeting-room h2')?.textContent, composer: !!document.querySelector('.meeting-room textarea') }));
  const pending = await check(); assert.deepEqual(pending, { id: 'room-b', title: '暂停的会议', composer: true }); await s.shot('legacy-reading');
  await s.js(() => window.legacy.reject(new Error('history-only transport failure'))); await s.wait(() => !!window.fixture.meeting.historyError);
  assert.deepEqual(await check(), pending); assert.equal(await s.js(() => document.querySelector('[role=log]').textContent.includes('消息没读到')), true); await s.shot('legacy-failed');
  await s.js(() => { window.legacy.recovered = true; return window.fixture.meeting.readHistory(); }); await s.settle();
  assert.deepEqual(await check(), pending); assert.equal(await s.js(() => window.fixture.meeting.paging.unsupported), true);
  console.log('legacy room survives first read and failure', JSON.stringify(pending));
}

async function list(s) {
  await s.wait(() => window.fixture?.meeting.listLoaded && document.querySelector('.meeting-ended-list')); await s.settle();
  assert.equal(await s.js(() => document.querySelector('.meeting-ended-list').open), false);
  assert.equal(await s.js(() => window.fixture.calls.some(route => route.includes('?cursor='))), false);
  if (mode !== 'before') {
    assert.equal(await s.js(() => document.querySelectorAll('.meeting-ended-list .meeting-list-row').length), 50);
    assert.equal(await s.js(() => document.querySelector('.meeting-ended-list summary').textContent), '已结束 · 120');
  }
  await s.js(() => document.querySelector('.meeting-ended-list summary').click()); await s.settle(); await s.shot('expanded');
  if (mode === 'before') return;
  const down = async () => { await s.js(() => { const row = document.querySelector('.meeting-ended-list').lastElementChild; row.scrollIntoView({ block: 'end' }); }); await s.settle(); };
  await down(); await s.wait(() => window.fixture.meeting.meetings.length >= 103);
  await down(); await s.wait(() => window.fixture.meeting.meetings.length === 123 && window.fixture.meeting.listNextCursor === null); await s.settle();
  assert.equal(await s.js(() => document.querySelectorAll('.meeting-ended-list .meeting-list-row').length), 120);
  assert.equal(await s.js(() => window.fixture.calls.filter(route => route.includes('?cursor=')).length), 2);
  assert.equal(await s.js(() => /已经到底|没有更早|加载更多/.test(document.querySelector('.meeting-ended-list').textContent)), false);
  await s.shot('last');
}

app.whenReady().then(async () => {
  let win;
  try {
    const mobile = scene.startsWith('mobile');
    win = new BrowserWindow({ show: false, useContentSize: true, width: mobile ? 390 : 1440, height: mobile ? 844 : 900, webPreferences: { sandbox: true, backgroundThrottling: false, partition: `${mode}-${scene}` } });
    const errors = []; win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    const s = session(win);
    await win.loadURL(`${base}/${mobile ? 'mobile' : 'desktop'}/index.html?scene=${scene}`);
    await s.js(() => console.error('meeting-pages-console-control')); await delay(30);
    assert.ok(errors.includes('meeting-pages-console-control'), 'console observer has a positive control'); errors.splice(errors.indexOf('meeting-pages-console-control'), 1);
    if (scene.includes('folded')) await foldedRoom(s, win);
    else if (scene.includes('legacy')) await legacyRoom(s);
    else if (scene.endsWith('room')) await room(s, win); else await list(s);
    const overflow = await s.js(() => {
      const detect = () => document.documentElement.scrollWidth > document.documentElement.clientWidth;
      const root = document.documentElement, original = root.style.minWidth; root.style.minWidth = '200vw';
      const positive = detect(); root.style.minWidth = original; return { positive, actual: detect() };
    });
    assert.deepEqual(overflow, { positive: true, actual: false }, 'horizontal overflow check has a positive control');
    assert.deepEqual(errors, [], 'console errors');
    fs.writeFileSync(path.join(output, `${mode}-${scene}.json`), JSON.stringify({ passed: true, scene, mode, state: await s.stats() }, null, 2));
    console.log('PASS ' + mode + ' ' + scene + ' real meeting pages');
    clearTimeout(watchdog); win.destroy(); app.exit(0);
  } catch (error) { console.error(error.stack); win?.destroy(); app.exit(1); }
});
