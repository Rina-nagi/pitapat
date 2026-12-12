import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ImportFlow from '../src/ImportFlow.js';
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const compiled = buildSync({ entryPoints: [fileURLToPath(new URL('../src/ImportDialog.jsx', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
const module = { exports: {} };
vm.runInNewContext(compiled, { module, exports: module.exports, require });
const ImportDialog = module.exports.default;
const windows = { unsupported: { runner: 'codex', state: 'stopped' }, writer: { runner: 'pi', state: 'stopped' }, reviewer: { runner: 'claude', state: 'idle' } };
const item = i => ({ uuid: `conversation-${i}`, sessionId: `session-${i}`, title: `Conversation ${i}`, messageCount: 4, sizeBytes: 250, updatedAt: '2026-01-01T00:00:00Z' });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const markup = flow => renderToStaticMarkup(React.createElement(ImportDialog, { windows: flow.state.windows, workspaces: flow.state.workspaces, flow, onClose() {} }));
function setup(overrides = {}) {
  const calls = [];
  const listeners = new Set();
  const window = { mousecrew: {
    onImportEvent: callback => { listeners.add(callback); return () => listeners.delete(callback); },
    cancelImportCompression: async () => true,
    pickImportFiles: async () => ['/local/export/conversations.json'],
    listWebConversations: async (files, cursor) => { calls.push(['web', files, cursor]); const start = cursor ?? 0; return { items: Array.from({ length: cursor ? 2 : 10 }, (_, i) => ({ ...item(i + start), filePath: files[0] })), total: 12, nextCursor: cursor ? null : 10 }; },
    listCliSessions: async (source, window, cursor) => { calls.push(['cli', source, window, cursor]); return { items: [{ ...item(0), uuid: undefined, messageCount: null, path: '/sessions/session-0.jsonl' }], skippedFiles: 2, nextCursor: null }; },
    planImport: async (...args) => { calls.push(['plan', ...args]); return { fits: true }; },
    importConversation: async args => { calls.push(['import', args]); return { ok: true, sessionId: 'actual-session' }; },
    ...overrides,
  } };
  const flow = new ImportFlow({ windows, workspaces: [{ id: 'desk', displayName: 'Desk', windows: Object.keys(windows) }, { id: 'empty', displayName: 'Empty', windows: [] }], bridge: window.mousecrew, readSessions: async id => { calls.push(['sessions', id]); return { current: 'actual-session', currentTitle: 'Actual server title', total: 120, sessions: [{ sessionId: 'not-current', title: 'Another page' }], nextCursor: 'more' }; } });
  return { flow, calls, window, emitImport: event => listeners.forEach(listener => listener(event)), listenerCount: () => listeners.size };
}
async function listing(flow, window = 'writer', source = 'web') {
  assert.equal(flow.chooseWindow(window), true);
  await flow.next(); flow.chooseSource(source); await flow.next();
  if (source === 'web') await flow.pickFile();
  await flow.next();
}

test('windows without an import-capable runner are disabled', () => {
  const { flow } = setup();
  assert.equal(flow.chooseWindow('unsupported'), false);
  const html = markup(flow);
  assert.match(html, /disabled=""[^>]*><span>unsupported/);
  assert.match(html, /先登录开一个窗口/);
  assert.match(html, />claude</); assert.match(html, />pi</);
});

test('a collected side the default workspace list leaves out is still listed and choosable', () => {
  const flow = new ImportFlow({ windows: { seat: { runner: 'claude' }, held: { displayName: 'Held', runner: 'pi' } }, workspaces: [{ id: 'desk', displayName: 'Desk', windows: ['seat'] }], sides: [{ id: 'held', workspace: 'desk', side: { collected: true } }], bridge: {}, readSessions: async () => ({}) });
  assert.match(markup(flow), /<span>Held/);
  assert.equal(flow.chooseWindow('held'), true);
});

test('web file picker hides the path, pages from the start then the next cursor, and refreshes real sessions', async () => {
  const { flow, calls } = setup();
  flow.chooseWindow('writer'); await flow.next(); await flow.next();
  const emptyPage = markup(flow);
  assert.match(emptyPage, /还没选文件/); assert.doesNotMatch(emptyPage, /conversations\.json/);
  await flow.pickFile();
  const filePage = markup(flow);
  assert.match(filePage, /conversations.json/); assert.doesNotMatch(filePage, /\/local\/export|type="file"|还没选文件/);
  await flow.next(); await flow.toggle(flow.state.items[0]); await flow.loadPage(true);
  assert.equal(flow.state.items.length, 12); assert.equal(flow.state.selected.length, 1);
  assert.deepEqual(calls.filter(c => c[0] === 'web').map(c => c[2]), [null, 10]);
  assert.deepEqual(calls.filter(c => c[0] === 'web').map(c => c[1]), [['/local/export/conversations.json'], ['/local/export/conversations.json']]);
  await flow.importSelected();
  assert.equal(calls.find(c => c[0] === 'import')[1].filePath, '/local/export/conversations.json');
  assert.equal(flow.state.results[0].kind, 'success');
  assert.match(markup(flow), /Actual server title/);
  assert.match(markup(flow), /已保存 120 段会话/);
  assert.deepEqual(calls.at(-1), ['sessions', 'writer']);
});

test('several picked files show one label, list together, and plan and import each row from its own file', async () => {
  const files = ['/local/export/conversations.json', '/local/export/notes.md', '/local/export/chat.jsonl'];
  const { flow, calls } = setup({
    pickImportFiles: async () => files,
    listWebConversations: async (picked, cursor) => { calls.push(['web', picked, cursor]); return { items: [{ ...item(0), filePath: files[0] }, { ...item(1), uuid: `${files[1]}#0`, filePath: files[1] }], total: 2, nextCursor: null }; },
  });
  flow.chooseWindow('writer'); await flow.next(); await flow.next(); await flow.pickFile();
  assert.equal(flow.state.filename, 'conversations.json 等 3 个文件');
  const filePage = markup(flow);
  assert.match(filePage, /conversations.json 等 3 个文件/); assert.match(filePage, /网页版聊天记录/); assert.doesNotMatch(filePage, /\/local\/export/);
  await flow.next();
  assert.deepEqual(calls.find(c => c[0] === 'web').slice(1), [files, null]);
  await flow.toggle(flow.state.items[1]);
  assert.deepEqual(calls.find(c => c[0] === 'plan')[1], { source: 'web', windowId: 'writer', filePath: files[1], uuid: `${files[1]}#0` });
  await flow.importSelected();
  assert.deepEqual(calls.find(c => c[0] === 'import')[1], { source: 'web', windowId: 'writer', filePath: files[1], uuid: `${files[1]}#0` });
});

test('cancelling the file picker keeps the files already chosen', async () => {
  let answer = ['/local/export/a.json', '/local/export/b.json'];
  const { flow } = setup({ pickImportFiles: async () => answer });
  flow.chooseWindow('writer'); await flow.next(); await flow.next(); await flow.pickFile();
  answer = null; await flow.pickFile();
  assert.deepEqual(flow.state.filePaths, ['/local/export/a.json', '/local/export/b.json']); assert.equal(flow.state.filename, 'a.json 等 2 个文件');
  answer = []; await flow.pickFile();
  assert.equal(flow.state.filename, 'a.json 等 2 个文件');
});

test('the source page offers all four sources in order and describes new local copies honestly', async () => {
  const { flow } = setup(); flow.chooseWindow('writer'); await flow.next();
  const html = markup(flow), names = ['网页版聊天记录', 'Claude Code', 'Codex', 'pi'];
  for (const [index, name] of names.entries()) { assert.ok(html.includes(name)); if (index) assert.ok(html.indexOf(names[index - 1]) < html.indexOf(name)); }
  assert.doesNotMatch(html, /这台电脑上的|导入时洗成纯文本|选择网页版导出的文件/);
  assert.match(html, /部分来源可能不兼容。/);
  assert.doesNotMatch(html, /暂不支持导入|选中 Claude 窗口能读取/);
  for (const [source, name] of [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['pi', 'pi']]) {
    flow.chooseSource(source); await flow.next();
    assert.match(markup(flow), new RegExp(`查找这台电脑上的 ${name} 会话，原来的会话不会被改动。`));
    flow.back();
  }
});

for (const source of ['claude-code', 'codex', 'pi']) {
  test(`${source} scans with the target window and forwards the original session path and title`, async () => {
    const { flow, calls } = setup();
    await listing(flow, 'reviewer', source);
    assert.deepEqual(calls[0], ['cli', source, 'reviewer', null]);
    assert.match(markup(flow), /250 B/); assert.doesNotMatch(markup(flow), /null messages/);
    assert.match(markup(flow), /已跳过 2 个无法读取的文件/);
    await flow.toggle(flow.state.items[0]); await flow.importSelected();
    const forwarded = calls.find(c => c[0] === 'import')[1];
    assert.equal(forwarded.path, '/sessions/session-0.jsonl');
    assert.equal(forwarded.title, 'Conversation 0');
    assert.equal(forwarded.sessionId, undefined);
    assert.equal(flow.state.results[0].kind, 'success');
  });
}

for (const source of ['web', 'claude-code', 'codex', 'pi']) test(`${source} multi-select imports are serial and a rejected middle item does not stop the last`, async () => {
  let active = 0, maximum = 0;
  const gates = [deferred(), deferred(), deferred()]; const invoked = [];
  const { flow } = setup({ listCliSessions: async () => ({ items: Array.from({ length: 3 }, (_, i) => ({ ...item(i), path: `/sessions/session-${i}.jsonl` })), nextCursor: null }), importConversation: async args => {
    const index = invoked.length; invoked.push(args.path || args.uuid); active++; maximum = Math.max(active, maximum);
    await gates[index].promise; active--;
    if (index === 1) throw new Error('Connection lost after import request');
    return { ok: true };
  } });
  await listing(flow, 'reviewer', source); for (const entry of flow.state.items.slice(0, 3)) await flow.toggle(entry);
  const running = flow.importSelected(); await flush(); assert.equal(invoked.length, 1);
  gates[0].resolve(); await flush(); assert.equal(invoked.length, 2);
  gates[1].resolve(); await flush(); assert.equal(invoked.length, 3);
  gates[2].resolve(); await running;
  assert.equal(maximum, 1);
  assert.deepEqual(invoked, [0, 1, 2].map(i => source === 'web' ? `conversation-${i}` : `/sessions/session-${i}.jsonl`));
  assert.deepEqual(flow.state.results.map(r => r.kind), ['success', 'error', 'success']);
  assert.match(markup(flow), /Connection lost after import request/);
  assert.match(markup(flow), /请先查看窗口的会话记录，再决定是否重试/);
});

for (const source of ['web', 'claude-code', 'codex', 'pi']) for (const target of ['reviewer', 'writer']) test(`${source} to ${target} checks length before enabling import and reports success consistently`, async () => {
  const gate = deferred(), { flow, calls } = setup({ planImport: async args => { calls.push(['plan', args]); return gate.promise; } });
  await listing(flow, target, source);
  const entry = flow.state.items[0], pending = flow.toggle(entry);
  const args = { source, windowId: target, ...(source === 'web' ? { filePath: '/local/export/conversations.json', uuid: entry.uuid } : { path: entry.path, title: entry.title }) };
  assert.deepEqual(calls.find(c => c[0] === 'plan')[1], args);
  assert.equal(flow.canImport(), false); assert.match(markup(flow), /正在检查会话长度…/);
  assert.match(markup(flow), /disabled=""[^>]*>导入选中的会话/);
  await flow.importSelected(); assert.equal(calls.filter(c => c[0] === 'import').length, 0);
  gate.resolve({ fits: false, compressCount: 50, keepCount: 20, compressCalls: 2 }); await pending;
  assert.equal(flow.canImport(), true); assert.match(markup(flow), /前 50 条压缩，后 20 条保留原文，要调用模型 2 次/);
  await flow.importSelected(); assert.deepEqual(calls.find(c => c[0] === 'import')[1], args);
  assert.equal(flow.state.results[0].text, '导入成功。'); assert.match(markup(flow), /导入成功。/);
});

test('local length-check failures show the returned error or rejection message', async () => {
  const { flow, window } = setup({ planImport: async () => ({ code: 'unsupported', error: '读不到这个型号的窗口大小。' }) });
  await listing(flow, 'writer', 'pi'); await flow.toggle(flow.state.items[0]);
  assert.match(markup(flow), /读不到这个型号的窗口大小。/);
  await flow.toggle(flow.state.items[0]); flow.chooseSource('codex'); await flow.loadPage(false);
  window.mousecrew.planImport = async () => { throw Error('会话文件暂时读不到，请重新选择。'); };
  await flow.toggle(flow.state.items[0]); assert.match(markup(flow), /会话文件暂时读不到，请重新选择。/);
  assert.equal(flow.state.plans['session-0'].pending, undefined);
});

test('compression consent is unchecked and disabled until explicitly agreed; authoritative counts replace the plan', async () => {
  const { flow, calls } = setup({
    planImport: async (...args) => { calls.push(['plan', ...args]); return { fits: false, compressCount: 780, keepCount: 420, compressCalls: 2 }; },
    importConversation: async args => { calls.push(['import', args]); return { needsCompression: true, compressCount: 790, keepCount: 410, compressCalls: 3 }; },
  });
  await listing(flow, 'reviewer'); await flow.toggle(flow.state.items[0]);
  assert.deepEqual(calls.find(c => c[0] === 'plan')[1], { source: 'web', windowId: 'reviewer', filePath: '/local/export/conversations.json', uuid: 'conversation-0' });
  assert.match(markup(flow), /前 780 条压缩，后 420 条保留原文/);
  const pending = flow.importSelected(); await flush();
  assert.match(markup(flow), /前 790 条压缩，后 410 条保留原文，要调用模型 3 次/);
  assert.match(markup(flow), /disabled=""[^>]*>压缩并导入/);
  assert.equal(flow.agreeCompression(), false);
  assert.equal(calls.filter(c => c[0] === 'import').length, 1);
  flow.skipCompression(); await pending;
  assert.equal(flow.state.results[0].kind, 'skipped');
  assert.equal(calls.some(c => c[0] === 'sessions'), false);
});

const compressionNeeded = { needsCompression: true, compressCount: 70, keepCount: 30, compressCalls: 2 };
async function selectedClaude(flow, count = 1) {
  await listing(flow, 'reviewer');
  for (const entry of flow.state.items.slice(0, count)) await flow.toggle(entry);
}

test('a pi window that cannot fit a local session requests consent, follows progress and refreshes sessions on completion', async () => {
  const gate = deferred(), requests = [];
  const h = setup({ importConversation: async args => { requests.push(args); return args.compress ? gate.promise : compressionNeeded; } });
  await listing(h.flow, 'writer', 'pi'); await h.flow.toggle(h.flow.state.items[0]);
  const pending = h.flow.importSelected(); await flush();
  assert.equal(h.flow.state.compression.phase, 'consent');
  assert.match(markup(h.flow), /我同意使用这扇窗口所用模型的额度/);
  assert.match(markup(h.flow), /disabled=""[^>]*>压缩并导入/);
  assert.equal(h.flow.agreeCompression(), false);
  h.flow.setCompressionConsent(true); assert.doesNotMatch(markup(h.flow), /disabled=""[^>]*>压缩并导入/);
  assert.equal(h.flow.agreeCompression(), true); assert.equal(h.flow.agreeCompression(), false); await flush();
  await h.flow.importSelected(); assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { ...requests[0], compress: true });
  h.emitImport({ type: 'compression_progress', phase: 'started', chunk: 1, totalChunks: 2 });
  assert.match(markup(h.flow), /第 1 \/ 共 2 块/); assert.equal(h.flow.state.compression.completed, 0);
  h.emitImport({ type: 'compression_progress', phase: 'completed', chunk: 1, totalChunks: 2 });
  assert.equal(h.flow.state.compression.completed, 1);
  h.emitImport({ type: 'compression_progress', phase: 'started', chunk: 2, totalChunks: 2 });
  assert.match(markup(h.flow), /第 2 \/ 共 2 块/);
  gate.resolve({ ok: true }); await pending;
  assert.equal(h.flow.state.results[0].kind, 'success'); assert.equal(h.listenerCount(), 0);
  assert.match(markup(h.flow), /Actual server title/);
});

test('a multi-selection pauses at the long conversation; skip resumes the next item without compressing', async () => {
  const requests = [];
  const { flow } = setup({ importConversation: async args => { requests.push(args); return args.uuid === 'conversation-1' ? compressionNeeded : { ok: true }; } });
  await selectedClaude(flow, 3); const pending = flow.importSelected(); await flush();
  assert.deepEqual(requests.map(r => r.uuid), ['conversation-0', 'conversation-1']);
  flow.skipCompression(); await pending;
  assert.deepEqual(requests.map(r => r.uuid), ['conversation-0', 'conversation-1', 'conversation-2']);
  assert.ok(requests.every(r => !r.compress));
  assert.deepEqual(flow.state.results.map(r => r.kind), ['success', 'skipped', 'success']);
});

test('cancel waits for the main-process result, displays nothing written and stops the rest of the batch', async () => {
  const gate = deferred(); let cancelCalls = 0;
  const h = setup({ importConversation: async args => { if (!args.compress) return compressionNeeded; await gate.promise; throw new Error("Error invoking remote method 'import:conversation': Error: 会话压缩已取消。"); }, cancelImportCompression: async () => { cancelCalls++; return true; } });
  await selectedClaude(h.flow, 2); const pending = h.flow.importSelected(); await flush(); h.flow.setCompressionConsent(true); h.flow.agreeCompression(); await flush();
  await h.flow.cancelCompression(); assert.equal(cancelCalls, 1);
  assert.equal(h.flow.state.busy, 'importing'); assert.doesNotMatch(markup(h.flow), /已取消，什么都没写/);
  gate.resolve(); await pending;
  assert.match(markup(h.flow), /已取消，什么都没写/);
  assert.deepEqual(h.flow.state.results.map(r => r.kind), ['cancelled', 'skipped']);
  assert.equal(h.listenerCount(), 0);
});

test('Chinese cancellation survives real preload and Electron IPC without an error code', { timeout: 40000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'import-ipc-cancel-'));
  const home = path.join(root, 'home'); mkdirSync(home);
  try {
    buildSync({ entryPoints: [fileURLToPath(new URL('../src/ImportFlow.js', import.meta.url))], bundle: true, format: 'esm', outfile: path.join(root, 'flow.mjs') });
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\'"><script type="module" src="./client.mjs"></script>');
    writeFileSync(path.join(root, 'client.mjs'), `import ImportFlow from './flow.mjs';
window.runCancellation=async()=>{
  let caught;
  const bridge={...window.mousecrew,importConversation:async args=>{try{return await window.mousecrew.importConversation(args);}catch(error){caught={message:error.message,code:error.code??null};throw error;}}};
  const flow=new ImportFlow({bridge,windows:{seat:{runner:'claude'}},workspaces:[{id:'desk',windows:['seat']}],windowId:'seat',readSessions:async()=>{throw Error('unexpected session read');}});
  flow.patch({items:[{uuid:'one',filePath:'synthetic.json'},{uuid:'two',filePath:'synthetic.json'}],selected:['one','two']});
  const until=async predicate=>{for(let i=0;i<500;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,20));}throw Error('IPC compression state not ready');};
  const pending=flow.importSelected();await until(()=>flow.state.compression?.phase==='consent');
  flow.setCompressionConsent(true);flow.agreeCompression();await until(()=>flow.state.compression?.chunk===1);
  await flow.cancelCompression();await pending;
  const result={caught,results:flow.state.results.map(({kind,text})=>({kind,text})),busy:flow.state.busy};flow.dispose();return result;
};`);
    writeFileSync(path.join(root, 'main.cjs'), `const {app,BrowserWindow,ipcMain}=require('electron');
const {EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const Compressor=require(${JSON.stringify(fileURLToPath(new URL('../../main/ClaudeCompressor.js', import.meta.url)))});
app.setPath('home',${JSON.stringify(home)});app.setPath('userData',${JSON.stringify(path.join(home, 'user-data'))});
setTimeout(()=>app.exit(2),20000).unref();
app.whenReady().then(async()=>{try{
  const win=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(fileURLToPath(new URL('../../preload/index.js', import.meta.url)))},sandbox:true,contextIsolation:true}});
  const compressor=new Compressor({locator:{locate:async()=>'/synthetic/claude'},cwd:${JSON.stringify(path.join(home, 'compress'))},buildPrompt:()=> 'synthetic',spawnImpl:()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>true})});
  let controller;
  ipcMain.handle('import:conversation',(_event,args)=>{if(!args.compress)return {needsCompression:true,compressCount:2,keepCount:1,compressCalls:1};controller=new AbortController();return compressor.compress({chunks:[[{role:'user',text:'synthetic'}]],claudeHome:${JSON.stringify(home)},claudeHomeExplicit:false,signal:controller.signal,onProgress:progress=>win.webContents.send('import:event',{type:'compression_progress',...progress})});});
  ipcMain.handle('import:cancel-compression',()=>{controller.abort();return true;});
  await win.loadFile(${JSON.stringify(path.join(root, 'index.html'))});
  console.log('IPC_CANCEL_RESULT '+JSON.stringify(await win.webContents.executeJavaScript('window.runCancellation()')));win.destroy();app.exit(0);
}catch(error){console.error(error);app.exit(1);}});`);
    const result = spawnSync(testElectron(), [path.join(root, 'main.cjs')], { env: testElectronEnv({ home, claudeConfig: home, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const line = result.stdout.split('\n').find(value => value.startsWith('IPC_CANCEL_RESULT ')); assert.ok(line, result.stdout);
    const actual = JSON.parse(line.slice('IPC_CANCEL_RESULT '.length));
    assert.equal(actual.caught.code, null);
    assert.equal(actual.caught.message, "Error invoking remote method 'import:conversation': Error: 会话压缩已取消。");
    assert.deepEqual(actual.results, [{ kind: 'cancelled', text: '已取消，什么都没写。' }, { kind: 'skipped', text: '已停止后续导入。' }]);
    assert.equal(actual.busy, '');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('failed compression keeps the exact main-process failure message', async () => {
  const text = '会话压缩失败（第 1 / 共 2 块）：model_error';
  const { flow } = setup({ importConversation: async args => { if (args.compress) throw new Error(text); return compressionNeeded; } });
  await selectedClaude(flow); const pending = flow.importSelected(); await flush(); flow.setCompressionConsent(true); flow.agreeCompression(); await pending;
  assert.equal(flow.state.results[0].text, text); assert.match(markup(flow), /model_error/);
});

test('a cancellation that loses the race to successful import never claims nothing was written', async () => {
  const gate = deferred();
  const { flow } = setup({ importConversation: async args => args.compress ? gate.promise : compressionNeeded });
  await selectedClaude(flow); const pending = flow.importSelected(); await flush(); flow.setCompressionConsent(true); flow.agreeCompression(); await flush();
  await flow.cancelCompression(); gate.resolve({ ok: true }); await pending;
  assert.equal(flow.state.results[0].kind, 'success'); assert.doesNotMatch(markup(flow), /什么都没写/);
});

test('cancel during main-process preparation is retried when compression starts', async () => {
  const gate = deferred(); let cancels = 0;
  const h = setup({ importConversation: async args => { if (!args.compress) return compressionNeeded; await gate.promise; throw new Error('会话压缩已取消。'); }, cancelImportCompression: async () => { cancels++; return cancels > 1; } });
  await selectedClaude(h.flow); const pending = h.flow.importSelected(); await flush(); h.flow.setCompressionConsent(true); h.flow.agreeCompression(); await flush();
  await h.flow.cancelCompression(); assert.equal(cancels, 1);
  h.emitImport({ type: 'compression_progress', phase: 'started', chunk: 1, totalChunks: 2 }); await flush(); assert.equal(cancels, 2);
  gate.resolve(); await pending; assert.equal(h.flow.state.results[0].kind, 'cancelled');
});

test('disposing a waiting decision releases the queue without starting another import', async () => {
  let requests = 0;
  const { flow } = setup({ importConversation: async () => { requests++; return compressionNeeded; } });
  await selectedClaude(flow, 2); const pending = flow.importSelected(); await flush(); flow.dispose(); await pending;
  assert.equal(requests, 1);
});

test('disposing a running compression cancels it and cleans its event subscription after settling', async () => {
  const gate = deferred(); let cancels = 0;
  const h = setup({ importConversation: async args => { if (!args.compress) return compressionNeeded; await gate.promise; throw new Error('会话压缩已取消。'); }, cancelImportCompression: async () => { cancels++; return true; } });
  await selectedClaude(h.flow); const pending = h.flow.importSelected(); await flush(); h.flow.setCompressionConsent(true); h.flow.agreeCompression(); await flush();
  h.flow.dispose(); await flush(); assert.equal(cancels, 1); gate.resolve(); await pending; assert.equal(h.listenerCount(), 0);
});

test('unsupported listing and importing are shown honestly', async () => {
  const { flow, window } = setup({ listCliSessions: async () => ({ code: 'unsupported' }), importConversation: async () => ({ code: 'unsupported' }) });
  await listing(flow, 'reviewer', 'claude-code');
  assert.equal(flow.state.error.kind, 'unsupported');
  assert.match(markup(flow), /暂不支持这种导入方式/);
  flow.back(); flow.chooseSource('web'); await flow.next(); await flow.pickFile(); await flow.next();
  await flow.toggle(flow.state.items[0]); await flow.importSelected();
  assert.equal(flow.state.results[0].kind, 'unsupported');
  assert.ok(window.mousecrew);
});

test('loading another page does not strand an in-flight length check', async () => {
  const gate = deferred(); const { flow } = setup({ planImport: () => gate.promise });
  await listing(flow, 'reviewer'); const pending = flow.toggle(flow.state.items[0]);
  await flow.loadPage(true); gate.resolve({ fits: true }); await pending;
  assert.equal(flow.canImport(), true);
});

test('a failed next page keeps the shown rows and offers another read', async () => {
  let failing = true;
  const { flow } = setup({ listWebConversations: async (file, cursor) => {
    if (cursor !== null && failing) throw new Error('这一页读不到');
    return cursor === null ? { items: Array.from({ length: 10 }, (_, i) => item(i)), total: 12, nextCursor: 10 } : { items: [item(10), item(11)], total: 12, nextCursor: null };
  } });
  await listing(flow);
  await flow.loadPage(true);
  assert.equal(flow.state.items.length, 10); assert.equal(flow.state.nextCursor, 10); assert.equal(flow.state.busy, '');
  const failed = markup(flow); assert.match(failed, /这一页没读到。/); assert.match(failed, /再读一次/); assert.match(failed, /Conversation 0/);
  failing = false; await flow.loadPage(true);
  assert.equal(flow.state.items.length, 12); assert.equal(flow.state.nextCursor, null); assert.equal(flow.state.error, null);
});

function elementOf(html, className) {
  const marker = html.indexOf(`class="${className}"`);
  const from = html.lastIndexOf('<div', marker);
  if (marker < 0 || from < 0) return '';
  const tags = /<div\b|<\/div>/g;
  tags.lastIndex = from;
  let depth = 0, match;
  while ((match = tags.exec(html))) {
    depth += match[0] === '</div>' ? -1 : 1;
    if (depth === 0) return html.slice(from, tags.lastIndex);
  }
  return '';
}

test('the page edge scrolls with the conversation list instead of sitting under it', async () => {
  const { flow } = setup({ listCliSessions: async (source, window, cursor) => ({ items: [item(cursor ? 1 : 0)], skippedFiles: 0, nextCursor: cursor ? null : 'next' }) });
  await listing(flow, 'reviewer', 'claude-code');
  const html = markup(flow), box = elementOf(html, 'import-conversations');
  assert.match(box, /显示更多/);
  assert.match(box, /Conversation 0/);
  assert.doesNotMatch(html.replace(box, ''), /import-end/);
});

test('skipped file counts stay with the listing whose pages they came from', async () => {
  const late = deferred(), gate = deferred();
  let listings = 0;
  const { flow } = setup({ listCliSessions: async (source, window, cursor) => {
    if (cursor === 'late') return late.promise;
    if (cursor === 'next') return gate.promise;
    return listings++ === 0
      ? { items: [item(0)], skippedFiles: 7, nextCursor: 'late' }
      : { items: [item(5)], skippedFiles: 1, nextCursor: 'next' };
  } });
  await listing(flow, 'writer', 'claude-code');
  assert.equal(flow.state.skippedFiles, 7);
  const stale = flow.loadPage(true);
  flow.setWindows({ ...windows, writer: { runner: 'claude', state: 'stopped' } });
  await listing(flow, 'writer', 'claude-code');
  assert.equal(flow.state.skippedFiles, 1);
  const more = flow.loadPage(true);
  late.resolve({ items: [item(9)], skippedFiles: 7, nextCursor: null }); await stale;
  gate.resolve({ items: [item(6)], skippedFiles: 2, nextCursor: null }); await more;
  assert.equal(flow.state.skippedFiles, 3);
  assert.deepEqual(flow.state.items.map(row => row.uuid), ['conversation-5', 'conversation-6']);
});

test('a changed window invalidates a delayed list instead of reusing the wrong target', async () => {
  const gate = deferred(); const { flow } = setup({ listWebConversations: () => gate.promise });
  flow.chooseWindow('writer'); await flow.next(); await flow.next(); await flow.pickFile();
  const listing = flow.next();
  flow.setWindows({ ...windows, writer: { runner: 'codex', state: 'stopped' } });
  gate.resolve({ items: [item(0)], total: 1 }); await listing;
  assert.equal(flow.state.step, 0); assert.equal(flow.state.items.length, 0); assert.equal(flow.state.busy, '');
});

test('Claude Code uses checkboxes and keeps both selected sessions through import', async () => {
  const { flow } = setup({ listCliSessions: async () => ({ items: [item(1), item(2)], skippedFiles: 0, nextCursor: null }) });
  flow.readSessions = async () => ({ current: null, currentTitle: null, total: 0, sessions: [], nextCursor: null });
  await listing(flow, 'reviewer', 'claude-code');
  await flow.toggle(flow.state.items[0]); await flow.toggle(flow.state.items[1]);
  assert.deepEqual(flow.state.selected, ['conversation-1', 'conversation-2']);
  assert.match(markup(flow), /type="checkbox"/); assert.doesNotMatch(markup(flow), /type="radio"/);
  await flow.importSelected();
  assert.deepEqual(flow.state.results.map(row => row.text), ['导入成功。', '导入成功。']);
  assert.match(markup(flow), /导入成功。/);
  assert.match(markup(flow), /已保存 0 段会话/);
});

test('IPC busy errors explain a busy window', async () => {
  const { flow } = setup({ importConversation: async () => { throw new Error('Error invoking remote method: agent is busy'); } });
  await listing(flow); await flow.toggle(flow.state.items[0]); await flow.importSelected();
  assert.match(markup(flow), /这扇窗口正忙，请稍后重试。/);
  assert.match(markup(flow), /agent is busy/);
});

test('compressed structured failures preserve the main-process busy text exactly', async () => {
  const error = 'agent is busy: adoption rejected';
  const { flow } = setup({ importConversation: async args => args.compress ? { ok: false, error, code: 'busy' } : compressionNeeded });
  await selectedClaude(flow); const pending = flow.importSelected(); await flush();
  flow.setCompressionConsent(true); flow.agreeCompression(); await pending;
  assert.equal(flow.state.results[0].text, error);
});

test('import groups concrete windows and rejects empty workspaces and removed targets', () => {
  const { flow } = setup();
  assert.match(markup(flow), />Desk</); assert.match(markup(flow), />Empty</); assert.match(markup(flow), /disabled=""[^>]*>先登录开一个窗口/);
  assert.equal(flow.chooseWindow('empty'), false); assert.equal(flow.chooseWindow('writer'), true);
  flow.setWorkspaces([{ id: 'empty', windows: [] }]);
  assert.equal(flow.state.windowId, ''); assert.equal(flow.chooseWindow('writer'), false); assert.equal(flow.canImport(), false);
});
