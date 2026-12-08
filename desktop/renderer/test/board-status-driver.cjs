const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const states = 'p.board-empty,p.board-notice[role=alert],.browser-error span,.ui-status-message';
const cases = {
  overview: '.board-summary-list p', queue: '.board-summary-list p', thread: '.thread-next',
  'inspector-threads': '.inspector-pane p:last-child', 'inspector-orders': '.board-scroll p',
  'reply-recipients': 'dialog [role=alert]', 'reply-send': 'dialog [role=alert]', share: 'dialog [role=alert]',
  browser: '.browser-content button:not([aria-label])',
  'browser-narrow': '.side-panel .browser-content button:not([aria-label])',
  'browser-min': '.side-panel .browser-content button:not([aria-label])',
  mobile: '.discussion-body [role=status],.discussion-body .board-empty',
  candidate: '.project-candidates .board-notice',
};

function measure(selectors) {
  const style = node => {
    const s = getComputedStyle(node);
    return { fontSize: s.fontSize, lineHeight: s.lineHeight, padding: s.padding, margin: s.margin, color: s.color, textAlign: s.textAlign, background: s.backgroundColor, opacity: s.opacity };
  };
  const rect = node => node.getBoundingClientRect();
  const inside = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return [...document.querySelectorAll(selectors)].filter(node => node.checkVisibility()).map(node => {
    node.scrollIntoView({ block: 'nearest' });
    const range = document.createRange(); range.selectNodeContents(node);
    const probe = document.createElement('span'); probe.style.fontSize = 'var(--font-body)'; node.append(probe);
    const bodyFont = getComputedStyle(probe).fontSize; probe.remove();
    const lines = [...range.getClientRects()];
    const siblings = [...node.parentElement.children].filter(sibling => sibling !== node && sibling.checkVisibility());
    const bounded = lines.length > 0 && lines.every(line => inside(line, rect(node)) && inside(line, rect(node.parentElement)));
    const clear = lines.every(line => siblings.every(sibling => !overlaps(line, rect(sibling))));
    const hit = lines.every(line => node.contains(document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2)));
    return { text: node.textContent, role: node.getAttribute('role'), shared: node.classList.contains('ui-status-message'), ...style(node), bodyFont, bounded, clear, hit };
  });
}

function measureBrowserRetry(selector) {
  const button = document.querySelector(selector), row = button.parentElement, text = row.querySelector('span');
  const scroll = text.scrollHeight > text.clientHeight ? text : row;
  const range = document.createRange(), value = text.firstChild;
  const line = index => {
    range.setStart(value, index); range.setEnd(value, index + 1);
    const { top, bottom } = range.getBoundingClientRect(), box = scroll.getBoundingClientRect();
    return { visible: top >= box.top && bottom <= box.bottom, top: top - box.top };
  };
  const hitButton = () => {
    const r = button.getBoundingClientRect(), x = Math.round((r.left + r.right) / 2), y = Math.round((r.top + r.bottom) / 2);
    return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  };
  scroll.scrollTop = 0;
  const first = line(0), retry = hitButton();
  scroll.scrollTop = scroll.scrollHeight;
  const last = line(value.length - 1), scrolled = scroll.scrollTop > 0, retryAtEnd = hitButton();
  scroll.scrollTop = 0;
  return { width: row.closest('.side-panel').offsetWidth, first, last, scrolled, retry, retryAtEnd, horizontalOverflow: scroll.scrollWidth > scroll.clientWidth };
}

module.exports = async function run({ dir, output, label }) {
  for (const key of ['home', 'userData', 'appData']) {
    const target = path.join(dir, key); fs.mkdirSync(target); app.setPath(key, target); assert.equal(app.getPath(key), target);
  }
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const results = {}, errors = [];
  for (const [scene, selector] of Object.entries(cases)) {
    const mobile = scene === 'mobile', narrowBrowser = scene === 'browser-min' || scene === 'browser-narrow';
    const width = mobile ? 390 : 1200, height = mobile ? 844 : 900;
    const win = new BrowserWindow({ show: false, useContentSize: true, width, height, webPreferences: { partition: 'board-status-' + scene, sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
    win.setContentSize(width, height);
    win.webContents.on('console-message', event => { if (event.level === 'error') errors.push([scene, event.message]); });
    const js = source => win.webContents.executeJavaScript(source, true);
    const wait = async source => {
      for (let i = 0; i < 160; i++) {
        if (await js(source)) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error(`${scene}: ${source}\n${await js('document.body.innerText')}`);
    };
    const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = async selector => { await wait(`!!${select(selector)}`); await js(`${select(selector)}.click()`); };
    try {
      await win.loadFile(path.join(dir, mobile ? 'mobile' : 'desktop', narrowBrowser ? 'side-panel.html' : 'index.html'), { query: { case: scene } });
      await wait('!!window.boardStatusSample');
      const view = await js('[innerWidth,innerHeight]'), storage = await js('boardStatusSample.storage');
      assert.deepEqual(view, [width, height]); assert.deepEqual(storage, [0, 0]);
      if (!mobile && !narrowBrowser) assert.ok(await js(`['.sidebar','.right-inspector'].every(s=>document.querySelector(s).checkVisibility())`));
      if (scene === 'inspector-threads') await click('.inspector-heading [role=tab]:last-child');
      if (mobile) await click('.discussion-head');
      if (scene === 'reply-send' || scene === 'share') {
        const field = scene === 'share' ? 'dialog select' : 'dialog textarea';
        await wait(`!!${select(field)}`);
        await js(`(()=>{const field=${select(field)};Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value').set.call(field,${scene === 'share' ? 'field.options[1].value' : 'boardStatusSample.sampleText'});field.dispatchEvent(new Event('${scene === 'share' ? 'change' : 'input'}',{bubbles:true}));})()`);
        await click('dialog [data-variant=primary]:not(:disabled)');
      }
      await wait(`!!${select(selector)}?.checkVisibility()`);
      if (mobile) await wait('document.querySelector(".discussion-body")?.textContent.includes("没有讨论日志。")');
      await js('document.fonts.ready');
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const read = selector => js(`(${measure})(${JSON.stringify(selector)})`);
      const status = await read(scene.startsWith('reply') || scene === 'share' ? 'dialog [role=alert]' : states);
      const retained = scene === 'thread' ? (await read('.thread-next'))[0] : scene === 'candidate' ? (await read('.board-notice'))[0] : null;
      const browser = narrowBrowser ? await js(`(${measureBrowserRetry})(${JSON.stringify(selector)})`) : null;
      if (output) {
        const image = await win.webContents.capturePage(); assert.ok(!image.isEmpty());
        fs.writeFileSync(path.join(output, `${label}-${scene}.png`), image.toPNG());
      }
      if (label === 'after') {
        assert.ok(status.length > 0, scene);
        for (const state of status) {
          assert.ok(state.shared && state.clear, `${scene}: ${JSON.stringify(state)}`);
          if (!narrowBrowser) assert.ok(state.bounded && state.hit, `${scene}: ${JSON.stringify(state)}`);
          assert.equal(state.fontSize, state.bodyFont, `${scene}: ${state.text}`);
        }
        if (browser) {
          assert.ok(browser.first.visible, `${scene}: 滚到顶时首行应完整可读 ${JSON.stringify(browser)}`);
          assert.ok(browser.scrolled && browser.last.visible && !browser.horizontalOverflow, `${scene}: 长文应可纵向读到尾 ${JSON.stringify(browser)}`);
          assert.ok(browser.retry && browser.retryAtEnd, `${scene}: 滚动前后都能点重新同步 ${JSON.stringify(browser)}`);
        }
        assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'), scene);
        if (scene === 'queue' || scene === 'thread') assert.ok(status.some(state => state.role === 'alert' && state.text.includes('读不到')), scene);
        if (scene === 'reply-send') assert.ok(await js('document.querySelector("dialog textarea").value === boardStatusSample.sampleText'));
      }
      if (scene === 'browser' || browser) {
        const attempts = await js('boardStatusSample.showCount()');
        await js('boardStatusSample.allowSync()');
        if (browser?.retry) {
          const point = browser.retry;
          win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
          win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
        } else await click(selector);
        await wait(`boardStatusSample.showCount()>${attempts}&&!${select(selector)}`);
      }
      results[scene] = { view, storage, status, retained, ...(browser && { browser }) };
      console.log(scene, `${width}x${height}`, JSON.stringify(storage));
    } finally { win.destroy(); }
  }
  if (output) fs.writeFileSync(path.join(output, `${label}-computed.json`), JSON.stringify({ results, errors }, null, 2));
  assert.deepEqual(errors, []);
};
