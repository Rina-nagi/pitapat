const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const board = '.mobile-board-state', reply = '.mobile-reply-form', mention = '.mobile-mention-menu';
const cases = {
  'pending:loading': [board, '正在读取…', 'loading'],
  'pending:error': [board, '待拍板读不到', 'error'],
  'pending:offline': [board, '家里连不上', 'error'],
  'pending:empty': [board, '没有等你拍的事', 'empty'],
  'threads:loading': [board, '正在读取…', 'loading'],
  'threads:error': [board, '线读不到', 'error'],
  'threads:offline': [board, '家里连不上', 'error'],
  'threads:empty': [board, '还没有没结的公共主线', 'empty'],
  'thread:loading': ['.mobile-board-thread', '正在读取这条线…', 'loading'],
  'thread:error': [board, '这条线读不到', 'error'],
  'thread:offline': [board, '家里连不上', 'error'],
  'thread:asks-error': ['.mobile-thread-asks', '待拍板读不到，等下再试。', 'error'],
  'thread:asks-empty': ['.mobile-thread-asks', '这条线上没有等你拍的。', 'empty'],
  'thread:log-empty': ['.mobile-board-card', '还没有日志。', 'empty'],
  'reply:loading': [reply, '正在读能回给谁…', 'loading'],
  'reply:error': [reply, '读不到能回给谁，等下再试。', 'error'],
  'reply:send': [reply, '暂时没有递出去', 'error', 'form button[type=submit]:enabled'],
  'reply:empty': [reply, '没有别的窗口可抄送。', 'empty'],
  'mention:loading': [mention, '正在读取群成员…', 'loading', 'textarea'],
  'mention:empty': [mention, '没有匹配的群成员', 'empty', 'textarea'],
  'composer:error': ['.mobile-composer', '未能打断，请重试。', 'error', 'button[aria-label=打断]'],
  'groups:error': ['.mobile-groups', '群名称没能保存', 'error'],
  'members:empty': ['.mobile-crew-members', '还没有鼠鼠加入', 'empty'],
  'windows:empty': ['.mobile-windows', '家里还没有小机窗口。', 'empty'],
  'recent:empty': ['.mobile-recent-files', '还没有最近文件。', 'empty'],
  'welcome:error': ['.mobile-welcome', '配对没成功', 'error'],
  'offer:error': ['dialog', '暂时联系不上家', 'error', 'dialog button[data-variant=primary]'],
  'push:loading': ['.mobile-push', '正在读取推送状态…', 'loading'],
  'push:error': ['.mobile-push', '暂时读不到推送状态', 'error'],
  'chat:empty': ['.mobile-messages', '开始聊聊吧。', 'empty'],
  'chat:offline': ['.mobile-messages', '正在读取消息…', 'loading'],
};
for (const platform of ['mobile', 'private', 'meeting']) {
  cases[`edge-${platform}:reading`] = ['.older-edge', '正在读更早的…', 'loading'];
  cases[`edge-${platform}:failed`] = ['.older-edge', '读不到更早的，', 'error'];
}

function findState(scope, text, after) {
  const selector = after ? '.ui-status-message' : '.mobile-board-state,p,h3';
  return [...document.querySelectorAll(selector)].find(node => (node.matches(scope) || node.closest(scope)) && node.textContent.includes(text) && node.checkVisibility());
}

function measure(node) {
  const style = getComputedStyle(node), box = node.parentElement.getBoundingClientRect();
  const probe = document.createElement('span');
  probe.style.cssText = 'font-size:var(--font-body);color:var(--danger-ink)';
  node.append(probe);
  const { fontSize: body, color: danger } = getComputedStyle(probe);
  probe.remove();
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), lines = [];
  while (walker.nextNode()) {
    const leaf = walker.currentNode;
    if (!leaf.textContent.trim() || leaf.parentElement.closest('button')) continue;
    const range = document.createRange(); range.selectNodeContents(leaf);
    lines.push(...range.getClientRects());
  }
  const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const within = (line, outer) => line.left >= outer.left && line.right <= outer.right && line.top >= outer.top && line.bottom <= outer.bottom;
  const hit = line => node.contains(document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2));
  const edge = node.closest('.older-edge'), firstRow = edge?.parentElement.querySelector('[data-chat-message-id]');
  const rowClear = edge ? !!firstRow && edge.getBoundingClientRect().bottom <= firstRow.getBoundingClientRect().top : null;
  return { font: style.fontSize, body, color: style.color, danger, margin: style.margin, padding: style.padding, align: style.textAlign, role: node.getAttribute('role'), kind: node.className, tag: node.localName, bounded: lines.length > 0 && lines.every(line => within(line, box) && within(line, viewport)), visible: lines.length > 0 && lines.every(hit), rowClear };
}

async function sample({ dir, output, after, scene, config }) {
  const desktop = /^edge-(?:private|meeting)/.test(scene);
  const [width, height] = desktop ? [1100, 900] : [390, 844];
  const win = new BrowserWindow({ show: false, useContentSize: true, width, height, webPreferences: { partition: 'mobile-status-' + scene, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const createdSize = win.getContentSize();
  win.setContentSize(width, height);
  const contents = win.webContents;
  const errors = [];
  contents.debugger.on('message', (_event, method, entry) => {
    if (method === 'Runtime.exceptionThrown') errors.push(entry.exceptionDetails.exception?.description || entry.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && entry.type === 'error') errors.push(entry.args.map(arg => arg.value ?? arg.description));
    if (method === 'Log.entryAdded' && entry.entry.level === 'error') errors.push(entry.entry.text);
  });
  const js = source => contents.executeJavaScript(source, true);
  const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const wait = async source => {
    for (let index = 0; index < 160; index++) {
      if (await js(source)) return;
      if (errors.length) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error(`${scene}: ${source}\n${JSON.stringify(errors)}\n${await js('document.body.innerText')}`);
  };
  const [scope, text, kind, trigger] = config;
  const state = `(${findState})(${JSON.stringify(scope)},${JSON.stringify(text)},${after})`;
  let step = 'starting';
  const watchdog = setTimeout(() => { console.error(`${scene} timed out: ${step}`); app.exit(1); }, 10000);
  try {
    step = 'open blank page';
    await win.loadURL('about:blank');
    step = 'enable console';
    contents.debugger.attach('1.3');
    await contents.debugger.sendCommand('Runtime.enable');
    await contents.debugger.sendCommand('Log.enable');
    step = 'load page';
    await win.loadFile(path.join(dir, desktop ? 'desktop' : 'mobile', 'index.html'), { query: { scene } });
    step = 'state';
    await wait('!!window.sample');
    const viewport = await js('({width:innerWidth,height:innerHeight,ratio:devicePixelRatio})');
    console.log('MOBILE_STATUS_WINDOW ' + JSON.stringify({ scene, requested: [width, height], createdSize, content: win.getContentSize(), bounds: win.getBounds(), viewport }));
    assert.deepEqual([viewport.width, viewport.height], [width, height]);
    assert.deepEqual(await js('sample.storage'), [0, 0]);
    if (trigger) {
      await wait(`!!${select(trigger)}`);
      if (trigger === 'textarea') await js(`(() => { const field=${select(trigger)}; field.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'@不存在'); field.setSelectionRange(field.value.length,field.value.length); field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      else await js(`${select(trigger)}.click()`);
    }
    await wait(`!!${state}`);
    step = 'fonts';
    await js('document.fonts.ready');
    step = 'paint';
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    step = 'measure';
    const result = await js(`(${measure})(${state})`);
    assert.deepEqual(errors, [], scene);
    if (output) {
      step = 'capture';
      const capture = await contents.capturePage();
      assert.ok(!capture.isEmpty(), scene);
      fs.writeFileSync(path.join(output, `${scene.replace(':', '-')}.png`), capture.toPNG());
    }
    if (after) {
      const expectedRole = kind === 'error' ? 'alert' : 'status';
      assert.equal(result.role, expectedRole, scene);
      assert.ok(result.kind.split(' ').includes(`ui-state-${kind}`), scene);
      assert.equal(result.font, result.body, scene);
      if (kind === 'error') assert.equal(result.color, result.danger, scene);
      assert.ok(result.bounded && result.visible && result.rowClear !== false, `${scene}: ${JSON.stringify(result)}`);
      assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'), scene);
      if (scope === board && kind === 'error') {
        const before = await js('sample.reads');
        assert.equal(await js(`${state}.nextElementSibling.textContent`), '再试一次', scene);
        await js(`${state}.nextElementSibling.click()`);
        await wait(`sample.reads > ${before}`);
      }
      if (scope === '.older-edge' && kind === 'error') {
        await js(`${state}.querySelector('button').click()`);
        assert.equal(await js('sample.retries'), 1, scene);
      }
      if (scene === 'reply:send') assert.deepEqual(await js('[sample.posts,document.querySelector("textarea").value]'), [1, '第三项可以开始了。']);
    }
    console.log(`${scene}: ${width}×${height}, empty storage`, JSON.stringify(result));
    return result;
  } finally { clearTimeout(watchdog); win.destroy(); }
}

module.exports = async function run({ dir, output, after }) {
  for (const key of ['home', 'appData', 'userData']) {
    const target = path.join(dir, key); fs.mkdirSync(target); app.setPath(key, target); assert.equal(app.getPath(key), target);
  }
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const results = {};
  for (const [scene, config] of Object.entries(cases)) results[scene] = await sample({ dir, output, after, scene, config });
  if (output) fs.writeFileSync(path.join(output, 'computed.json'), JSON.stringify(results, null, 2));
};
