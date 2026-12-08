const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const perms = require('./permission-fixture');

const main = path.join(__dirname, '../desktop/main');
const source = fs.readFileSync(path.join(main, 'MainWindowRecovery.js'), 'utf8');
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

function harness(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'window-recovery-'));
  const timers = new Map();
  const calls = [];
  const warnings = [];
  const dialogs = [];
  const window = new EventEmitter();
  const contents = new EventEmitter();
  let now = 1_800_000_000_000;
  let nextTimer = 0;
  const h = { window, contents, directory, timers, calls, warnings, dialogs, stopped: false, destroyed: false, crashed: false, reloads: 0, kills: 0, probes: [], hideThrows: false, loadThrows: false, loadRejects: false, delayedGone: false, loadError: null, loadDeferred: false, pendingLoads: [], delayedAbort: false, visible: true, shows: 0, presentations: [] };
  window.webContents = contents;
  window.isVisible = () => h.visible;
  window.show = () => { h.visible = true; h.shows += 1; };
  window.isDestroyed = contents.isDestroyed = () => h.destroyed;
  contents.isCrashed = () => h.crashed;
  contents.executeJavaScript = () => new Promise((resolve, reject) => h.probes.push({ resolve, reject }));
  contents.forcefullyCrashRenderer = () => {
    h.kills += 1;
    calls.push('kill');
    if (h.crashed) return;
    h.crashed = true;
    if (!h.delayedGone) h.gone('killed');
  };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, require, Date: ClockDate, AbortController,
    process: { versions: { electron: '44.4.5' } },
    console: { warn: line => warnings.push(line) },
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  h.recovery = new module.exports({
    window, isStopping: () => h.stopped,
    logDirectory: () => directory,
    beforeReload: () => { calls.push('hide'); if (h.hideThrows) throw new Error('renderer gone'); },
    loadPage: () => {
      calls.push('load'); h.reloads += 1; h.crashed = false;
      if (h.loadThrows) throw h.loadError || new Error('secret sync error');
      if (h.loadDeferred) return new Promise((resolve, reject) => h.pendingLoads.push({ resolve, reject }));
      return h.loadRejects ? Promise.reject(h.loadError || new Error('secret async error')) : Promise.resolve();
    },
    dialog: { showMessageBox: (parent, options) => {
      assert.equal(parent, window);
      h.presentations.push({ visible: h.visible, shows: h.shows, alreadyOpen: dialogs.filter(d => d.active).length });
      return new Promise(resolve => {
        const prompt = { options, active: true, respond: response => { prompt.active = false; resolve({ response }); } };
        dialogs.push(prompt);
        options.signal.addEventListener('abort', () => { if (!h.delayedAbort) prompt.respond(options.cancelId); }, { once: true });
      });
    } },
  });
  h.gone = (reason = 'crashed') => { h.crashed = reason !== 'clean-exit'; contents.emit('render-process-gone', {}, { reason, exitCode: 7 }); };
  h.failed = (code = -105, mainFrame = true) => contents.emit('did-fail-load', {}, code, 'secret-error', 'http://127.0.0.1:1/?k=liangfen-7731', mainFrame);
  h.loaded = () => { h.crashed = false; contents.emit('did-finish-load'); };
  h.hang = () => window.emit('unresponsive');
  h.responsive = () => window.emit('responsive');
  h.logs = () => fs.existsSync(path.join(directory, 'main-window-log.jsonl'))
    ? fs.readFileSync(path.join(directory, 'main-window-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  h.respond = async response => { dialogs.at(-1).respond(response); await flush(); };
  h.tick = async ms => {
    const end = now + ms;
    while (true) {
      const due = [...timers].filter(([, item]) => item.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, item] = due;
      now = item.at; timers.delete(id); item.fn(); await flush();
    }
    now = end;
    await flush();
  };
  h.count = () => [h.reloads, dialogs.length, warnings.length];
  t.after(() => { h.recovery.dispose(); fs.chmodSync(directory, 0o700); fs.rmSync(directory, { recursive: true, force: true }); });
  return h;
}

async function state(t, name) {
  const h = harness(t);
  if (name !== 'initial') h.loaded();
  if (name === 'spent') {
    h.gone(); h.loaded(); await h.respond(0);
  }
  if (name === 'loading') h.recovery.reload();
  if (name === 'prompt') h.failed();
  if (name === 'stopped') h.stopped = true;
  return h;
}
const states = ['initial', 'fresh', 'spent', 'loading', 'prompt', 'stopped'];
const difference = (before, after) => after.map((n, i) => n - before[i]);

for (const name of states) {
  test(`table gone / ${name}`, async t => {
    const h = await state(t, name); const before = h.count();
    h.gone();
    assert.deepEqual(difference(before, h.count()), {
      initial: [1, 0, 1], fresh: [1, 0, 1], spent: [0, 1, 1], loading: [0, 1, 1], prompt: [0, 0, 1], stopped: [0, 0, 0],
    }[name]);
    if (['initial', 'fresh'].includes(name)) {
      assert.deepEqual(h.calls, ['hide', 'load']);
      assert.equal(h.logs().at(-1).autoReloads, 1);
    }
    if (name === 'loading') { await h.tick(30_000); assert.equal(h.dialogs.length, 1); }
  });
  for (const [event, run] of [
    ['clean-exit', h => h.gone('clean-exit')],
    ['cancelled-load', h => h.failed(-3)],
    ['subframe-failure', h => h.failed(-105, false)],
    ['idle-responsive', h => h.responsive()],
  ]) test(`table ${event} / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); run(h);
    assert.deepEqual(h.count(), before);
  });
  test(`table load-failed / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); h.failed();
    assert.deepEqual(difference(before, h.count()), name === 'stopped' ? [0, 0, 0] : name === 'prompt' ? [0, 0, 1] : [0, 1, 1]);
    if (name !== 'stopped') assert.equal(h.dialogs.at(-1).options.message, '界面没加载出来');
    if (name === 'loading') { await h.tick(30_000); assert.equal(h.dialogs.length, 1); }
  });
  test(`table unresponsive / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); h.hang();
    assert.deepEqual(difference(before, h.count()), ['initial', 'stopped'].includes(name) ? [0, 0, 0] : [0, 0, 1]);
    assert.equal(h.kills, 0);
    if (['fresh', 'spent'].includes(name)) {
      await h.tick(29_999); assert.equal(h.dialogs.length, before[1]);
      await h.tick(1); assert.equal(h.dialogs.at(-1).options.message, '界面没反应了');
    }
  });
  test(`table did-finish-load / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); h.loaded();
    assert.deepEqual(difference(before, h.count()), name === 'loading' ? [0, 0, 1] : [0, 0, 0]);
    if (name === 'loading') { assert.equal(h.logs().at(-1).event, 'reloaded'); assert.equal(h.timers.size, 0); }
  });
  test(`table ready-timeout / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); await h.tick(30_000);
    assert.deepEqual(difference(before, h.count()), name === 'loading' ? [0, 1, 1] : [0, 0, 0]);
    if (name === 'loading') assert.equal(h.logs().at(-1).event, 'ready-timeout');
  });
  test(`table manual-reload / ${name}`, async t => {
    const h = await state(t, name); const before = h.count(); h.recovery.reload();
    assert.deepEqual(difference(before, h.count()), ['initial', 'loading', 'stopped'].includes(name) ? [0, 0, 0] : [1, 0, 1]);
    if (['fresh', 'spent', 'prompt'].includes(name)) assert.deepEqual(h.calls.slice(-2), ['hide', 'load']);
  });
  for (const stop of ['closed', 'destroyed', 'before-quit']) test(`table ${stop} / ${name}`, async t => {
    const h = await state(t, name);
    if (stop === 'before-quit') { h.stopped = true; h.recovery.dispose(); }
    else if (stop === 'destroyed') h.contents.emit(stop);
    else h.window.emit(stop);
    const before = h.count();
    h.gone(); h.failed(); h.hang(); h.responsive(); h.loaded(); h.recovery.reload();
    await h.tick(60_000);
    assert.deepEqual(h.count(), before);
    assert.equal(h.timers.size, 0);
    assert.equal(h.dialogs.some(d => d.active), false);
  });
}

test('automatic quota survives successful load until ten minutes, manual reload never renews it', async t => {
  const h = harness(t); h.loaded(); h.gone();
  assert.equal(h.logs()[0].action, 'auto-reload');
  h.loaded();
  assert.equal(h.dialogs[0].options.message, '界面刚才崩了一次，已经重新加载好了。');
  assert.match(h.dialogs[0].options.detail, /终端已经关掉/);
  await h.respond(0);
  await h.tick(599_000); h.gone();
  assert.equal(h.reloads, 1); assert.equal(h.dialogs.at(-1).options.message, '界面又出问题了');
  await h.respond(0); h.loaded();
  assert.equal(h.reloads, 2); assert.equal(h.logs().at(-1).autoReloads, 1);
  await h.tick(2_000); h.gone();
  assert.equal(h.reloads, 3); assert.equal(h.logs().at(-1).action, 'auto-reload');
});

test('manual reloads do not spend the first automatic quota', async t => {
  const h = await state(t, 'fresh');
  h.recovery.reload(); h.recovery.reload(); assert.equal(h.reloads, 1);
  h.loaded(); assert.equal(h.dialogs.length, 0); assert.equal(h.logs().at(-1).autoReloads, 0);
  h.gone(); assert.equal(h.reloads, 2); assert.equal(h.logs().at(-1).autoReloads, 1);
});

for (const name of ['fresh', 'spent', 'loading']) test(`responsive cancels wait / ${name}`, async t => {
  const h = await state(t, name); const before = h.count();
  h.hang(); await h.tick(29_000); h.responsive();
  if (name === 'loading') h.loaded();
  await h.tick(60_000);
  assert.equal(h.dialogs.length, before[1]); assert.equal(h.reloads, before[0]);
  assert.equal(h.logs().filter(row => row.event === 'responsive').length, 1);
});

test('responsive aborts only the hung native dialog, including a late reload answer', async t => {
  const h = await state(t, 'fresh'); h.hang(); await h.tick(30_000);
  const prompt = h.dialogs[0];
  assert.deepEqual(Array.from(prompt.options.buttons), ['再等等', '重新加载界面']);
  h.responsive(); assert.equal(prompt.options.signal.aborted, true);
  prompt.respond(1); await flush(); await h.tick(60_000);
  assert.equal(h.reloads, 0); assert.equal(h.dialogs.length, 1);
  h.failed(); h.hang(); h.responsive();
  assert.equal(h.dialogs.at(-1).active, true);
});

test('wait again starts one fresh thirty second wait, not a second dialog', async t => {
  const h = await state(t, 'fresh'); h.hang(); await h.tick(10_000); h.hang();
  await h.tick(20_000); assert.equal(h.dialogs.length, 1);
  await h.respond(0); await h.tick(29_999); assert.equal(h.dialogs.length, 1);
  await h.tick(1); assert.equal(h.dialogs.length, 2); assert.equal(h.kills, 0);
});

for (const delayed of [false, true]) test(`hung manual recovery kills before load and consumes its own gone / delayed=${delayed}`, async t => {
  const h = await state(t, 'fresh'); h.delayedGone = delayed;
  h.hang(); await h.tick(30_000); await h.respond(1);
  if (delayed) {
    assert.deepEqual(h.calls, ['hide', 'kill']);
    assert.equal(h.reloads, 0);
    h.gone('killed');
  }
  assert.deepEqual(h.calls, ['hide', 'kill', 'load']);
  assert.equal(h.dialogs.length, 1); assert.equal(h.reloads, 1);
  assert.equal(h.logs().filter(row => row.event === 'gone').length, 0);
  h.loaded(); assert.equal(h.logs().at(-1).autoReloads, 0);
  h.gone(); assert.equal(h.reloads, 2);
});

for (const end of ['timeout', 'quit']) test(`a late intentional gone cannot navigate after ${end}`, async t => {
  const h = await state(t, 'fresh'); h.delayedGone = true;
  h.hang(); await h.tick(30_000); await h.respond(1);
  assert.equal(h.reloads, 0);
  if (end === 'timeout') await h.tick(30_000);
  else { h.stopped = true; h.recovery.dispose(); }
  const before = h.count(); h.gone('killed');
  assert.deepEqual(h.count(), before);
  assert.equal(h.reloads, 0);
});

test('a real crash during a reload stops that attempt and asks, even with fresh quota', async t => {
  const h = await state(t, 'loading'); h.gone();
  assert.equal(h.reloads, 1); assert.equal(h.dialogs[0].options.message, '界面又出问题了');
  h.loaded(); await h.tick(30_000);
  assert.equal(h.logs().some(row => row.event === 'reloaded'), false);
  assert.equal(h.dialogs.length, 1);
});

test('one prompt stays single while failures, hangs and readiness deadlines collide', async t => {
  const h = await state(t, 'fresh'); h.recovery.reload(); h.hang();
  await h.tick(30_000);
  assert.equal(h.dialogs.length, 1);
  h.gone(); h.failed(); h.hang(); h.loaded();
  assert.equal(h.dialogs.length, 1); assert.equal(h.reloads, 1);
  assert.equal(h.logs().at(-1).action, 'none');
  await h.respond(1); h.recovery.reload(); h.loaded();
  assert.equal(h.reloads, 2);
});

test('a recovery timeout with a hung renderer lets the user retry after killing it', async t => {
  const h = await state(t, 'fresh'); h.hang(); await h.tick(1_000);
  h.recovery.reload(); h.hang(); await h.tick(30_000);
  assert.equal(h.dialogs.length, 1);
  await h.respond(0); h.loaded();
  assert.equal(h.reloads, 2);
});

test('first-load failure can be retried from its dialog, and a later menu also works', async t => {
  const h = harness(t); h.failed(); await h.respond(0);
  assert.equal(h.reloads, 1); h.loaded(); h.failed(); await h.respond(1);
  assert.equal(h.reloads, 1); h.recovery.reload(); assert.equal(h.reloads, 2);
});

test('stopping alone suppresses every event and timer without caching a second exit state', async t => {
  const h = await state(t, 'fresh'); h.recovery.reload(); h.hang();
  h.stopped = true; const before = h.count();
  h.gone(); h.failed(); h.hang(); h.responsive(); h.loaded(); h.recovery.reload();
  await h.tick(30_000); assert.deepEqual(h.count(), before);
});

test('a destroyed window is ignored even before its closed notification', async t => {
  const h = await state(t, 'fresh'); h.destroyed = true;
  h.gone(); h.failed(); h.hang(); h.recovery.reload();
  assert.deepEqual(h.count(), [0, 0, 0]);
});

test('logs use only allowed fields and never the failing URL or error text in file or console', async t => {
  const h = await state(t, 'fresh'); h.failed();
  const allowed = new Set(['at', 'event', 'reason', 'exitCode', 'errorCode', 'action', 'autoReloads', 'electron']);
  const rows = h.logs();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].errorCode, -105); assert.equal(rows[0].electron, '44.4.5');
  assert.equal(new Date(rows[0].at).toISOString(), rows[0].at);
  for (const row of rows) assert.ok(Object.keys(row).every(key => allowed.has(key)));
  assert.doesNotMatch(JSON.stringify(rows) + h.warnings.join(''), /liangfen-7731|secret-error|validatedURL/);
  assert.equal(h.warnings[0], JSON.stringify(rows[0]));
});

test('unwritable log directory and a failed browser-state send do not stop recovery', async t => {
  const h = await state(t, 'fresh'); h.hideThrows = true;
  perms.restrict(h.directory, 0o500);
  try {
    assert.doesNotThrow(() => h.gone());
    assert.equal(h.reloads, 1); assert.equal(h.warnings.length, 1);
    assert.equal(fs.existsSync(path.join(h.directory, 'main-window-log.jsonl')), false);
  } finally {
    perms.allow(h.directory, 0o700);
  }
});

test('over-one-MiB logs rotate once and replace only the previous backup', async t => {
  const h = await state(t, 'fresh'); const file = path.join(h.directory, 'main-window-log.jsonl');
  fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1)); fs.writeFileSync(`${file}.1`, 'old');
  h.gone();
  assert.equal(fs.statSync(`${file}.1`).size, 1024 * 1024 + 1);
  assert.equal(h.logs().length, 1); assert.equal(h.logs()[0].event, 'gone');
  h.loaded(); assert.equal(h.logs().length, 2);
});

for (const rejection of ['loadThrows', 'loadRejects']) test(`loader failure stays inside recovery / ${rejection}`, async t => {
  const h = await state(t, 'fresh'); h[rejection] = true;
  h.recovery.reload(); await flush();
  assert.equal(h.dialogs.length, 1); assert.equal(h.dialogs[0].options.message, '界面没加载出来');
  assert.doesNotMatch(h.warnings.join(''), /secret/);
});

for (const development of [false, true]) test(`createMainWindow keeps one fixed load target / dev=${development}`, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'window-wiring-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const app = new EventEmitter(); app.isPackaged = false;
  app.getPath = () => { throw new Error('getPath must be lazy'); };
  const loads = []; let injected; let disposed = 0; let shown = 0;
  class Window extends EventEmitter {
    constructor() {
      super(); this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.session = { async clearCache() {}, webRequest: { onHeadersReceived() {} } };
    }
    getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
    getContentBounds() { return this.getBounds(); }
    loadURL(url) { loads.push(url); return Promise.resolve(); }
    loadFile(file) { loads.push(file); return Promise.resolve(); }
  }
  const env = development ? { MOUSECREW_RENDERER_URL: 'http://127.0.0.1:5173/' } : {};
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(main, 'createMainWindow.js'), 'utf8'), {
    module, URL, __dirname: main, process: { env },
    require: name => name === 'electron' ? { app, BrowserWindow: Window, dialog: {}, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) } }
      : name === './MainWindowRecovery' ? class { constructor(options) { injected = options; } dispose() { disposed += 1; } }
        : name.startsWith('.') ? require(path.join(main, name)) : require(name),
  });
  const beforeReload = () => {}; const isStopping = () => false;
  const window = module.exports({ port: 1, onLoaded: () => { shown += 1; }, onClosed() {}, beforeReload, isStopping });
  assert.equal(injected.beforeReload, beforeReload); assert.equal(injected.isStopping, isStopping);
  const expected = development ? 'http://127.0.0.1:5173/' : path.join(main, '../renderer/dist/index.html');
  assert.equal(loads[0], expected); assert.equal(shown, 0);
  window.webContents.emit('did-finish-load'); window.webContents.emit('did-finish-load');
  assert.equal(shown, 1);
  env.MOUSECREW_RENDERER_URL = 'http://127.0.0.1:1/';
  await window.loadURL('http://127.0.0.1:1/failed'); await injected.loadPage();
  assert.equal(loads.at(-1), expected);
  app.emit('before-quit'); assert.equal(disposed, 1);
  window.emit('closed'); assert.equal(app.listenerCount('before-quit'), 0);
});

for (const name of states) for (const event of ['restart', 'crash', 'give-up']) {
  test(`table backend ${event} / ${name}`, async t => {
    const h = await state(t, name); h.window.recovery = h.recovery;
    const module = { exports: {} }; let options; let attached = 0; let hidden = 0;
    vm.runInNewContext(fs.readFileSync(path.join(main, 'ServerProcess.js'), 'utf8'), {
      module, __dirname: main, process: { env: {} }, setTimeout: fn => fn(),
      require: specifier => specifier === 'electron' ? { app: { getPath: () => h.directory } }
        : specifier === './BackendWatchdog' ? class { start() {} stop() {} }
          : specifier === './createMainWindow' ? opts => { options = opts; return h.window; }
            : specifier.startsWith('.') ? require(path.join(main, specifier)) : require(specifier),
    });
    const server = new module.exports({ attachWindow: () => { attached += 1; }, detachWindow() {}, hide: () => { hidden += 1; } });
    server.ensureWindow(); assert.equal(attached, 1);
    options.beforeReload(); assert.equal(hidden, 1);
    assert.equal(options.isStopping(), false); server.stopping = true;
    assert.equal(options.isStopping(), true); server.stopping = false;
    server.launch = () => {};
    const before = h.count();
    if (event === 'restart') await server.restart();
    if (event === 'give-up') server._giveUp('probe', 'probe');
    if (event === 'crash') { const child = {}; server.process = child; server.onExit(child, 7); }
    server.ensureWindow();
    assert.equal(server.window, h.window); assert.equal(attached, 1); assert.deepEqual(h.count(), before);
    server.reloadWindow();
    assert.equal(h.reloads - before[0], ['initial', 'loading', 'stopped'].includes(name) ? 0 : 1);
  });
}

test('a new window has its own quota and the old closed window cannot recover', async t => {
  const old = await state(t, 'spent'); old.window.emit('closed');
  const fresh = harness(t); fresh.gone(); old.gone();
  assert.equal(fresh.reloads, 1); assert.equal(old.reloads, 1);
});

for (const name of states) {
  test(`cancelled close preserves crash recovery / ${name}`, async t => {
    const h = await state(t, name); const before = h.count();
    const timers = h.timers.size; const active = h.dialogs.map(d => d.active);
    h.window.emit('close');
    assert.equal(h.window.isDestroyed(), false);
    assert.deepEqual(h.count(), before);
    assert.equal(h.timers.size, timers);
    assert.deepEqual(h.dialogs.map(d => d.active), active);
    h.gone();
    assert.deepEqual(difference(before, h.count()), {
      initial: [1, 0, 1], fresh: [1, 0, 1], spent: [0, 1, 1], loading: [0, 1, 1], prompt: [0, 0, 1], stopped: [0, 0, 0],
    }[name]);
    if (['initial', 'fresh'].includes(name)) {
      assert.deepEqual(h.calls, ['hide', 'load']);
      h.loaded(); assert.equal(h.dialogs.at(-1).options.message, '界面刚才崩了一次，已经重新加载好了。');
    }
  });
  test(`cancelled close preserves manual recovery / ${name}`, async t => {
    const h = await state(t, name); const before = h.count();
    h.window.emit('close'); h.recovery.reload();
    assert.deepEqual(difference(before, h.count()), ['initial', 'loading', 'stopped'].includes(name) ? [0, 0, 0] : [1, 0, 1]);
    if (['fresh', 'spent', 'prompt'].includes(name)) {
      assert.deepEqual(h.calls.slice(-2), ['hide', 'load']);
      assert.equal(h.logs().at(-1).autoReloads, name === 'spent' ? 1 : 0);
    }
  });
}

for (const name of ['fresh', 'spent']) test(`cancelled close preserves hung wait and prompt / ${name}`, async t => {
  const h = await state(t, name); const before = h.count();
  h.hang(); await h.tick(29_000); h.window.emit('close');
  await h.tick(999); assert.equal(h.dialogs.length, before[1]);
  await h.tick(1); assert.equal(h.dialogs.length, before[1] + 1);
  const prompt = h.dialogs.at(-1);
  assert.equal(prompt.options.message, '界面没反应了');
  h.window.emit('close'); assert.equal(prompt.active, true);
  h.responsive(); await flush(); await h.tick(60_000);
  assert.equal(prompt.active, false);
  assert.equal(h.dialogs.length, before[1] + 1);
  assert.equal(h.reloads, before[0]);
});

for (const mode of ['loadThrows', 'loadRejects']) for (const field of ['errno', 'code']) {
  test(`cancelled navigation stops its readiness wait / ${mode} / ${field}`, async t => {
    const h = await state(t, 'fresh'); h[mode] = true;
    h.loadError = Object.assign(new Error('secret cancelled URL'), { [field]: field === 'errno' ? -3 : 'ERR_ABORTED' });
    h.recovery.reload(); h.failed(-3); await flush();
    assert.equal(h.dialogs.length, 0); assert.equal(h.timers.size, 0);
    await h.tick(60_000);
    assert.deepEqual(h.logs().map(row => row.event), ['user-reload']);
    assert.equal(h.dialogs.length, 0);
    h[mode] = false; h.recovery.reload(); h.loaded();
    assert.equal(h.reloads, 2); assert.equal(h.logs().at(-1).event, 'reloaded');
  });
}

test('late cancellation cannot cancel a newer navigation attempt', async t => {
  const h = await state(t, 'fresh'); h.loadDeferred = true;
  h.recovery.reload(); h.failed(); await h.respond(0);
  assert.equal(h.pendingLoads.length, 2);
  h.pendingLoads[0].reject(Object.assign(new Error('cancelled'), { errno: -3 }));
  await flush(); assert.equal(h.timers.size, 1); assert.equal(h.dialogs.length, 1);
  h.pendingLoads[1].resolve(); h.loaded(); await h.tick(60_000);
  assert.equal(h.logs().filter(row => row.event === 'load-failed').length, 1);
  assert.equal(h.logs().at(-1).event, 'reloaded');
});

for (const mode of ['loadThrows', 'loadRejects']) test(`real navigation rejection retains its error code / ${mode}`, async t => {
  const h = await state(t, 'fresh'); h[mode] = true;
  h.loadError = Object.assign(new Error('secret failing URL'), { errno: -105 });
  h.recovery.reload(); await flush();
  assert.equal(h.dialogs.at(-1).options.message, '界面没加载出来');
  assert.equal(h.logs().at(-1).errorCode, -105);
  assert.doesNotMatch(h.warnings.join(''), /secret|URL/);
});

for (const kind of ['recovered', 'hung']) for (const fault of ['gone', 'failed']) {
  test(`new ${fault} replaces ${kind} prompt after it closes`, async t => {
    const h = await state(t, 'fresh'); h.delayedAbort = true;
    if (kind === 'recovered') { h.gone(); h.loaded(); }
    else { h.hang(); await h.tick(30_000); }
    const old = h.dialogs.at(-1); const reloads = h.reloads;
    h[fault]();
    assert.equal(old.options.signal.aborted, true);
    assert.equal(h.dialogs.length, 1);
    assert.equal(h.reloads, reloads);
    old.respond(1); await flush();
    assert.equal(h.dialogs.length, 2);
    assert.equal(h.dialogs.at(-1).options.message, fault === 'gone' ? '界面又出问题了' : '界面没加载出来');
    assert.equal(h.reloads, reloads);
    assert.equal(h.logs().at(-1).action, 'ask');
    assert.equal(h.presentations.every(p => p.alreadyOpen === 0), true);
    h.gone(); h.failed(); await flush();
    assert.equal(h.dialogs.length, 2); assert.equal(h.logs().at(-1).action, 'none');
  });
}

test('replacement coalesces faults while waiting for the old native prompt to close', async t => {
  const h = await state(t, 'fresh'); h.delayedAbort = true;
  h.gone(); h.loaded(); const old = h.dialogs[0];
  h.gone(); h.failed(); h.hang();
  assert.equal(h.dialogs.length, 1);
  old.respond(0); await flush();
  assert.equal(h.dialogs.length, 2); assert.equal(h.dialogs[1].options.message, '界面没加载出来');
  await h.tick(60_000); assert.equal(h.dialogs.length, 2);
  assert.equal(h.presentations.every(p => p.alreadyOpen === 0), true);
});

for (const end of ['quit', 'destroyed', 'manual']) test(`pending prompt replacement is discarded by ${end}`, async t => {
  const h = await state(t, 'fresh'); h.delayedAbort = true;
  h.gone(); h.loaded(); const old = h.dialogs[0]; h.gone();
  if (end === 'quit') { h.stopped = true; h.recovery.dispose(); }
  else if (end === 'destroyed') { h.destroyed = true; h.contents.emit('destroyed'); }
  else { h.recovery.reload(); h.loaded(); }
  const before = h.count(); old.respond(0); await flush(); await h.tick(60_000);
  assert.deepEqual(h.count(), before);
  assert.equal(h.dialogs.length, 1);
});

test('first load failure shows its hidden parent before presenting the native prompt', async t => {
  const h = harness(t); h.visible = false;
  h.failed();
  assert.equal(h.shows, 1); assert.equal(h.visible, true);
  assert.deepEqual(h.presentations, [{ visible: true, shows: 1, alreadyOpen: 0 }]);
  assert.equal(h.dialogs[0].options.message, '界面没加载出来');
  h.failed(); assert.equal(h.shows, 1); assert.equal(h.dialogs.length, 1);
  assert.equal(h.reloads, 0);
});

for (const entry of ['prompt', 'menu']) test(`dead renderer with late unresponsive reloads immediately / ${entry}`, async t => {
  const h = await state(t, 'spent'); h.gone(); h.hang();
  assert.equal(h.contents.isCrashed(), true);
  if (entry === 'prompt') await h.respond(0);
  else { h.recovery.reload(); await flush(); }
  assert.equal(h.reloads, 2); assert.equal(h.kills, 0);
  assert.deepEqual(h.calls.slice(-2), ['hide', 'load']);
  assert.equal(h.logs().at(-1).autoReloads, 1);
  h.loaded(); await h.tick(31_000);
  assert.equal(h.dialogs.length, 2);
  assert.equal(h.logs().some(row => row.event === 'ready-timeout'), false);
});

test('a late unresponsive on a dead renderer does not start a new wait', async t => {
  const h = await state(t, 'spent'); h.gone(); await h.respond(1);
  const before = h.count(); h.hang(); await h.tick(31_000);
  assert.deepEqual(h.count(), before); assert.equal(h.timers.size, 0);
});

test('an unresponsive the live renderer answers is not asked about after 30 seconds', async t => {
  const h = await state(t, 'fresh'); h.hang(); await flush();
  assert.equal(h.probes.length, 1);
  h.probes[0].resolve(0); await flush();
  await h.tick(31_000);
  assert.equal(h.dialogs.length, 0); assert.equal(h.timers.size, 0);
  assert.deepEqual(h.logs().slice(-2).map(row => [row.event, row.action]), [['unresponsive', 'wait'], ['responsive', 'none']]);
});

test('after two unresponsive signals only the answer to the latest question counts', async t => {
  const h = await state(t, 'fresh'); h.hang(); await flush(); h.hang(); await flush();
  assert.equal(h.probes.length, 2);
  h.probes[0].resolve(0); await flush();
  await h.tick(30_000);
  assert.equal(h.dialogs.at(-1).options.message, '界面没反应了');
});

test('an answer that comes after the hung prompt is up closes the prompt', async t => {
  const h = await state(t, 'fresh'); h.hang(); await flush();
  await h.tick(30_000);
  const prompt = h.dialogs.at(-1);
  assert.equal(prompt.options.message, '界面没反应了'); assert.equal(prompt.active, true);
  h.probes[0].resolve(0); await flush();
  assert.equal(prompt.active, false); assert.equal(prompt.options.signal.aborted, true);
  await h.tick(31_000); assert.equal(h.dialogs.length, 1);
});

test('a question the renderer can no longer answer changes nothing', async t => {
  const h = await state(t, 'fresh'); h.hang(); await flush();
  const before = h.count();
  h.probes[0].reject(new Error('Render frame was disposed')); await flush();
  assert.deepEqual(h.count(), before);
  await h.tick(30_000);
  assert.equal(h.dialogs.at(-1).options.message, '界面没反应了');
});

test('no question goes to the first page still loading or to a dead renderer', async t => {
  const first = await state(t, 'initial'); first.hang(); await flush();
  assert.equal(first.probes.length, 0);
  const dead = await state(t, 'spent'); dead.gone(); dead.hang(); await flush();
  assert.equal(dead.probes.length, 0);
});

test('manual recovery checks current renderer death even after an earlier live hang', async t => {
  const h = await state(t, 'fresh'); h.hang();
  h.crashed = true; h.recovery.reload();
  assert.equal(h.reloads, 1); assert.equal(h.kills, 0);
  h.loaded(); await h.tick(31_000);
  assert.equal(h.dialogs.length, 0); assert.equal(h.logs().at(-1).autoReloads, 0);
});

for (const kind of ['gone', 'failed']) for (const fault of ['gone', 'failed']) {
  test(`retry prompt remains the same after asynchronous ${fault} / ${kind}`, async t => {
    const h = await state(t, 'spent'); h[kind]();
    const prompt = h.dialogs.at(-1); const count = h.dialogs.length;
    h[fault]();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.dialogs.length, count);
    assert.equal(h.dialogs.at(-1), prompt);
    assert.equal(prompt.active, true);
    assert.equal(prompt.options.signal.aborted, false);
    assert.equal(h.logs().at(-1).action, 'none');
  });
}
