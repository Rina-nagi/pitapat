const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { boot, express, http } = require('./routes-helpers.cjs');
const renderer = path.join(__dirname, '../desktop/renderer');
const { build } = createRequire(path.join(renderer, '../package.json'))('esbuild');
const entry = path.join(renderer, 'test/meeting-pages-entry.jsx');

function seed(ctx) {
  const room = (id, status, topic) => ctx.store.meeting.create.run({ id, topic, status, initiator: 'human', members: '["backend"]', created_at: '2026-11-01T00:00:00.000Z', next_member: 0, round_seen: '[]', round_skips: '[]', cursors: '{}' });
  room('room-a', 'open', '会议历史：' + '很长的会议名字'.repeat(9));
  room('room-b', 'paused', '暂停的会议'); room('room-c', 'open', '另一场会议');
  for (let i = 0; i < 120; i++) room(`ended-${String(i).padStart(3, '0')}`, 'ended', `第${i}场会议 · 同一时刻建立的已结束会议`);
  for (let i = 1; i <= 450; i++) ctx.store.msg.insert.run('meeting-room-a', i === 251 ? 'system' : 'assistant',
    i === 251 ? '长系统通知：' + '这一条系统通知很长，仍然必须能继续往前翻。'.repeat(1000) : `第${i}条：**会议的示例内容**，这里检查往前翻页和正在阅读的位置。`,
    '2026-11-01T00:00:00.000Z', JSON.stringify({ sender: 'backend' }));
  for (let i = 0; i < 450; i++) ctx.store.msg.insert.run('meeting-room-c', 'assistant', '没有补充',
    '2026-11-01T00:00:00.000Z', JSON.stringify({ sender: 'backend' }));
}

async function bundle(source, output) {
  for (const platform of ['desktop', 'mobile']) {
    const main = platform === 'mobile' ? 'mobile/main.jsx' : 'src/main.jsx';
    const css = [...readFileSync(path.join(source, main), 'utf8').matchAll(/import '([^']+\.css)'/g)].map(([, name]) => `import ${JSON.stringify(path.resolve(source, path.dirname(main), name))};`);
    const plugins = [{ name: 'fixture-source', setup(builder) {
      builder.onResolve({ filter: /^\.\.\/(src|mobile)\// }, args => args.importer === entry ? { path: path.resolve(source, 'test', args.path) } : undefined);
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: path.join(source, 'public', args.path) }));
    } }];
    await build({ stdin: { contents: `import ${JSON.stringify(entry)};\n${[...new Set(css)].join('\n')}`, loader: 'jsx', resolveDir: source }, bundle: true, format: 'esm', outdir: path.join(output, platform), entryNames: 'app', logLevel: 'silent', loader: { '.ttf': 'file', '.otf': 'file' }, plugins });
    writeFileSync(path.join(output, platform, 'index.html'), '<!doctype html><link rel="icon" href="data:,"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./app.js"></script>');
  }
  cpSync(path.join(source, 'public/assets'), path.join(output, 'assets'), { recursive: true });
}

async function runScene(t, driver, base, dir, output, scene, mode) {
  const { testElectron, testElectronEnv } = await import('../desktop/renderer/test/test-electron.mjs');
  const own = mkdtempSync(path.join(dir, `${mode}-${scene}-`));
  for (const name of ['home', 'app-data', 'user-data']) mkdirSync(path.join(own, name));
  const child = spawn(testElectron(), [driver, base, own, output, scene, mode], { env: testElectronEnv({ home: path.join(own, 'home') }), stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const [status] = await once(child, 'close');
  assert.equal(status, 0, log); console.log(log);
  const report = JSON.parse(readFileSync(path.join(output, `${mode}-${scene}.json`), 'utf8'));
  assert.equal(report.passed, true); rmSync(own, { recursive: true, force: true });
}

test('real meeting hook and HTTP backend page 450 messages and 120 ended rooms on desktop and mobile', { timeout: 240000 }, async t => {
  if (process.platform === 'linux') return t.skip('Linux desktop is out of scope: the desktop dependencies carry no Electron binary, so there is no Electron to start');
  const dir = mkdtempSync(path.join(tmpdir(), 'meeting-pages-'));
  const { ctx } = await boot(t); seed(ctx);
  const output = process.env.MEETING_PAGES_OUTPUT || path.join(dir, 'samples'); mkdirSync(output, { recursive: true });
  const driver = path.join(dir, 'driver.cjs'); copyFileSync(path.join(renderer, 'test/meeting-pages-driver.cjs'), driver);
  copyFileSync(path.join(renderer, 'test/touch-input.cjs'), path.join(dir, 'touch-input.cjs'));
  const host = express(); host.use(express.static(dir)); host.use(ctx.app);
  const server = http.createServer(host); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    if (process.env.MEETING_PAGES_BASELINE) {
      await bundle(path.join(process.env.MEETING_PAGES_BASELINE, 'desktop/renderer'), dir);
      for (const scene of ['desktop-room', 'mobile-room', 'desktop-list', 'mobile-list']) await runScene(t, driver, base, dir, output, scene, 'before');
    }
    await bundle(renderer, dir);
    for (const scene of ['desktop-room', 'mobile-room', 'desktop-folded-room', 'mobile-folded-room', 'desktop-keyboard-folded-room', 'desktop-legacy-room', 'mobile-legacy-room', 'desktop-sidebar', 'desktop-list', 'mobile-list']) await t.test(scene, async () => runScene(t, driver, base, dir, output, scene, 'after'));
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true });
  }
});
