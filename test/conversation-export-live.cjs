const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const repo = path.resolve(__dirname, '..');

async function driver(scene, output, mode) {
  const { app, BrowserWindow, session, dialog, ipcMain } = require('electron');
  const ConversationExport = require('../desktop/main/ConversationExport');
  const home = path.join(scene, 'home'), userData = path.join(scene, 'user-data'), appData = path.join(home, 'app-data');
  fs.mkdirSync(userData); fs.mkdirSync(appData);
  app.setPath('home', home); app.setPath('appData', appData); app.setPath('userData', userData);
  const report = { pid: process.pid, mode, paths: { home: app.getPath('home'), userData: app.getPath('userData'), appData: app.getPath('appData') }, scenes: [], exports: [], console: [] };
  for (const [key, expected] of Object.entries({ home, userData, appData })) assert.equal(report.paths[key], expected);
  const fixture = JSON.parse(fs.readFileSync(path.join(scene, 'connection.json'), 'utf8'));
  let win;
  const save = () => fs.writeFileSync(path.join(output, 'electron.json'), JSON.stringify(report, null, 2));
  const exporter = new ConversationExport({ dialog, connection: () => fixture.connection, mainWindow: () => win });
  ipcMain.handle('connection', () => ({ ok: true, value: fixture.connection }));
  ipcMain.handle('devices:list', () => ({ ok: true, value: [{ id: 'local', name: '隔离样张电脑', kind: 'local', state: 'ready', enabled: true }] }));
  ipcMain.handle('conversation:export', async (event, input) => {
    report.stage = `system-save-${input.kind}`; save();
    console.log(`NATIVE_SAVE_WAIT kind=${input.kind} pid=${process.pid} choose=${path.join(output, input.kind + '.jsonl')}`);
    const result = await exporter.export(event, input);
    report.exports.push({ input, result }); save(); return result;
  });
  app.on('window-all-closed', () => {}); await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    for (const kind of ['workspace', 'session']) {
      const storage = path.join(userData, 'Partitions', kind); fs.mkdirSync(storage, { recursive: true });
      assert.deepEqual(fs.readdirSync(storage), []);
      const browserSession = session.fromPartition('persist:' + kind);
      assert.equal(browserSession.getStoragePath(), storage);
      win = new BrowserWindow({ show: false, title: '隔离原话导出验收', webPreferences: {
        session: browserSession, preload: path.join(repo, 'desktop/preload/index.js'),
        sandbox: true, contextIsolation: true, backgroundThrottling: false,
      } });
      win.setContentSize(1100, 900);
      win.webContents.on('console-message', event => report.console.push({ kind, level: event.level, message: event.message }));
      win.webContents.beginFrameSubscription(true, () => {});
      const js = code => win.webContents.executeJavaScript(code, true);
      const wait = async condition => {
        for (let i = 0; i < (mode === 'live' ? 1800 : 300); i++) { if (await js(condition)) return; await delay(100); }
        throw Error('Not ready: ' + condition);
      };
      await win.loadFile(path.join(scene, 'index.html'), { query: { kind } });
      await wait('!!document.querySelector("dialog[open]") && [...document.querySelectorAll("button")].some(n=>n.textContent==="导出原话")');
      if (kind === 'workspace') await wait('!!document.querySelector(".workspace-docs") && !document.querySelector(".workspace-docs").textContent.includes("正在读取")');
      if (kind === 'session') await wait('document.querySelector(".session-history-list")?.getAttribute("aria-busy")==="false"');
      assert.deepEqual(await js('window.exportInitialStorage'), { local: 0, session: 0 });
      assert.equal(await js('typeof window.mousecrew.exportConversation'), 'function');
      const selector = kind === 'session' ? '.session-history-row[aria-current=true] button' : '.workspace-settings-dialog button';
      await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent==='导出原话').scrollIntoView({block:'center'})`);
      await js('document.fonts.ready'); await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const sceneReport = await js(`(()=>{const d=document.querySelector('dialog'),box=d.getBoundingClientRect(),buttons=[...d.querySelectorAll('button')].filter(n=>n.textContent==='导出原话');return {kind:${JSON.stringify(kind)},storage:exportInitialStorage,entries:buttons.map(n=>({text:n.textContent,disabled:n.disabled,within:(()=>{const r=n.getBoundingClientRect();return r.left>=box.left&&r.right<=box.right&&r.top>=box.top&&r.bottom<=box.bottom})()})),alerts:[...d.querySelectorAll('[role=alert]')].map(n=>n.textContent)}})()`);
      assert.ok(sceneReport.entries.some(e => e.within && !e.disabled));
      assert.deepEqual(sceneReport.alerts, []);
      fs.writeFileSync(path.join(output, `${kind}.png`), (await win.webContents.capturePage()).toPNG());
      if (mode === 'live') {
        win.showInactive();
        const point = await js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent==='导出原话'&&!n.disabled),r=n.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
        win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
        win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
        await wait('!!document.querySelector("[role=status]")?.textContent.includes("已导出") || !!document.querySelector("[role=alert]")');
        const exported = report.exports.at(-1);
        assert.equal(exported?.result.ok, true); assert.equal(exported.result.canceled, undefined);
        sceneReport.exported = exported.result.count;
      }
      win.webContents.endFrameSubscription(); win.destroy(); win = null;
      await browserSession.clearStorageData(); await browserSession.closeAllConnections();
      fs.rmSync(storage, { recursive: true, force: true }); assert.equal(fs.existsSync(storage), false);
      sceneReport.storageRemoved = true; report.scenes.push(sceneReport); save();
    }
    assert.deepEqual(report.console.filter(row => ['warning', 'error'].includes(row.level)), []);
    report.stage = 'done'; save();
  } catch (error) { report.error = error.stack; save(); console.error(error); }
  finally { win?.destroy(); app.exit(report.error ? 1 : 0); }
}

async function main(output, mode) {
  if (!['samples', 'live'].includes(mode)) throw Error('mode must be samples or live');
  fs.mkdirSync(output, { recursive: true });
  const scene = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-export-live-'));
  const home = path.join(scene, 'home'), claude = path.join(scene, 'claude'), bin = path.join(scene, 'bin'), workDir = path.join(scene, 'workspace');
  for (const directory of [home, claude, bin, workDir]) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho isolated-export-fixture\nexit 0\n', { mode: 0o755 });
  const { build } = require('../src/server');
  const { normalizeAgent } = require('../src/config');
  const { runDailyBackup } = require('../src/lib/db-backup');
  const { DatabaseSync } = require('node:sqlite');
  const http = require('node:http');
  const dbPath = path.join(scene, 'store.db'), tokenFile = path.join(scene, 'auth.json');
  const token = 'synthetic-export-app-token';
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const ctx = build({ config: { host: '127.0.0.1', port: 0, dbPath, tokenFile,
    archivePath: path.join(scene, 'archive.jsonl'), projectsDir: path.join(scene, 'projects'),
    projectDiscoveryFile: path.join(scene, 'discovery.json'), notify: { type: 'none' }, delivery: {},
    nudge: { enabled: false }, contextWatch: { enabled: false }, crewMcp: true,
    workspaces: [{ id: 'desk', displayName: '导出验收', mouseName: '测试鼠', workDir }],
  }, agents: [normalizeAgent({ id: 'one', displayName: '测试鼠', workspace: 'desk', workDir, runner: 'claude', transport: 'local', localMcp: false, lifetick: false })] });
  const server = http.createServer(ctx.app);
  try {
    const runtime = ctx.manager.runtime('one');
    runtime.adoptSession('example-first', '导出这一段原话', 'claude');
    runtime.adoptSession('example-second', '以前的另一段会话', 'claude');
    const [first, second] = runtime.sessions;
    assert.equal(runtime.switchSession(first.localSessionId).ok, true);
    const one = ctx.manager.get('one'), archived = { ...one, id: 'archived-two', displayName: '已归档测试窗' };
    assert.equal(ctx.conversationArchive.backfill(runDailyBackup({ db: ctx.store.db, dbPath })).ready, true);
    let serial = 0;
    const add = (window, role, content, metadata) => {
      const inserted = ctx.store.msg.insert.run(`dm-${window.id}`, role, content, `2026-01-01T00:00:${String(++serial).padStart(2, '0')}.000Z`, JSON.stringify(metadata || {}));
      ctx.conversationArchive.record(ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(inserted.lastInsertRowid)), window);
    };
    for (const [role, content, caller] of [['user', '这一段她说的话'], ['assistant', '这一段的App回复', 'dm'], ['assistant', '这一段的心跳回复', 'heartbeat']]) add(one, role, content, { caller, localSessionId: first.localSessionId });
    add(one, 'user', '另一段的人话', { localSessionId: second.localSessionId });
    add(one, 'assistant', '另一段的回复', { caller: 'dm:post', localSessionId: second.localSessionId });
    add(archived, 'user', '已归档窗口的人话', { localSessionId: 'archived-session' });
    add(archived, 'assistant', '已归档窗口的回复', { caller: 'heartbeat:bridge', localSessionId: 'archived-session' });
    add(one, 'user', '还没跑起来的人话');
    add(one, 'system', '不可导出的系统提示', { localSessionId: first.localSessionId });
    add(one, 'assistant', '不可导出的群聊回复', { caller: 'group:bridge', localSessionId: first.localSessionId });
    ctx.conversationArchive.repository.import({ messageId: 999, at: '2025-12-31T00:00:00.000Z', speaker: '她', windowId: archived.id, source: 'App', content: '旧archive导回原话' }, { partition: '', workspaceId: 'desk' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const connection = { baseUrl: `http://127.0.0.1:${server.address().port}`, token };
    fs.writeFileSync(path.join(scene, 'connection.json'), JSON.stringify({ connection }), { mode: 0o600 });
    const desktopRequire = createRequire(path.join(repo, 'desktop/package.json'));
    await desktopRequire('esbuild').build({ entryPoints: [path.join(repo, 'desktop/renderer/test/conversation-export-sample.jsx')], bundle: true, format: 'esm', outfile: path.join(scene, 'app.js'), logLevel: 'silent', loader: { '.md': 'text' }, plugins: [{ name: 'sample-assets', setup(builder) { builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true })); } }] });
    fs.cpSync(path.join(repo, 'desktop/renderer/public/assets'), path.join(scene, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(scene, 'index.html'), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';connect-src http://127.0.0.1:*;img-src \'self\' data: blob:;font-src \'self\'"><link rel="stylesheet" href="app.css"><div id="root"></div><script type="module" src="app.js"></script></html>');
    const { testElectron, testElectronEnv } = await import(pathToFileURL(path.join(repo, 'desktop/renderer/test/test-electron.mjs')));
    const executable = testElectron(), args = [__filename, '--driver', scene, output, mode];
    const environment = testElectronEnv({ home, claudeConfig: claude, searchPath: [bin, process.env.PATH].join(path.delimiter), extra: { CFFIXED_USER_HOME: home } });
    console.log(`ELECTRON_ISOLATION env -i HOME=${home} CFFIXED_USER_HOME=${home} CLAUDE_CONFIG_DIR=${claude} TMPDIR=${environment.TMPDIR} PATH=${environment.PATH} LANG=en_US.UTF-8 ${executable} ${args.join(' ')}`);
    const child = spawn(executable, args, { env: environment, stdio: ['ignore', 'inherit', 'inherit'] });
    const [code] = await once(child, 'exit'); assert.equal(code, 0);
    if (mode === 'live') {
      const readOnly = new DatabaseSync(dbPath, { readOnly: true });
      const sql = `SELECT COUNT(*) AS n FROM messages m JOIN conversation_message_origins o ON o.message_id=m.id
        WHERE o.partition='' AND o.workspace_id='desk' AND (m.role='user' OR (m.role='assistant'
        AND json_extract(m.metadata,'$.caller') IN ('dm','dm:telegram','dm:post','self-wake','heartbeat','heartbeat:bridge')))`;
      const counts = { workspace: readOnly.prepare(sql).get().n,
        session: readOnly.prepare(sql + " AND m.channel='dm-one' AND json_extract(m.metadata,'$.localSessionId')=?").get(first.localSessionId).n };
      readOnly.close();
      const report = { sql, sessionParameter: first.localSessionId, counts, files: {} };
      for (const kind of ['workspace', 'session']) {
        const content = fs.readFileSync(path.join(output, kind + '.jsonl'), 'utf8');
        const entries = content.trimEnd().split('\n').map(line => JSON.parse(line));
        assert.equal(entries.length, counts[kind]); report.files[kind] = entries.length;
      }
      fs.writeFileSync(path.join(output, 'database-counts.json'), JSON.stringify(report, null, 2));
      console.log('EXPORT_SQL_COUNTS ' + JSON.stringify({ database: counts, files: report.files }));
    }
    console.log(`EXPORT_${mode.toUpperCase()}_OK fresh_storage_scenes=2 real_preload=true real_backend=true`);
  } finally {
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); ctx.store.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(scene, { recursive: true, force: true });
  }
}

if (process.versions.electron) driver(...process.argv.slice(process.argv.indexOf('--driver') + 1)).catch(error => { console.error(error); require('electron').app.exit(1); });
else main(path.resolve(process.argv[2]), process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
