const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ImportService = require('../desktop/main/ImportService');
const { packageDirectory } = require('../src/lib/PiPackage');
const readWebExport = require('../kit/import/readWebExport');
const readWebExportConversation = require('../kit/import/readWebExportConversation');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');
const readPiConversation = require('../kit/import/readPiConversation');
const buildCompressPrompt = require('../kit/import/buildCompressPrompt');
const PiCompressor = require('../desktop/main/PiCompressor');

const ROOT = path.join(__dirname, '..');
const PI_PACKAGE_DIRECTORY = packageDirectory(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));
const { SessionManager } = require(path.join(PI_PACKAGE_DIRECTORY, 'dist', 'index.js'));

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-desktop-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function exportFile(t) {
  const root = temporaryRoot(t);
  const file = path.join(root, 'conversations.json');
  fs.writeFileSync(file, JSON.stringify([{
    uuid: 'web-conversation',
    name: 'Web conversation',
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: [],
  }]));
  return { root, file };
}

function makeService({
  root, seats, kit, dialog, env = {}, adopt, compressor, piCompressor, fetchImpl, sendEvent,
}) {
  const requests = [];
  const service = new ImportService({
    dialog: dialog || { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    connection: () => ({ baseUrl: 'http://127.0.0.1:12345', token: 'test-token' }),
    homeDir: root,
    env,
    kit,
    fetchImpl,
    compressor: compressor || { compress: async () => { throw new Error('unexpected compression'); } },
    piCompressor: piCompressor || { compress: async () => { throw new Error('unexpected pi compression'); } },
    sendEvent: sendEvent || (() => {}),
    serverRequest: async (method, route, body) => {
      requests.push({ method, route, body });
      if (route.startsWith('/api/agents/seats?')) return { seats: Object.values(seats), nextCursor: null };
      if (method === 'GET') return seats[decodeURIComponent(route.split('/')[3])];
      if (adopt) return adopt(body);
      return { ok: true };
    },
  });
  return { service, requests };
}

test('the picker and paged lists use the dialog, target window, and one Codex home owner', async (t) => {
  const root = temporaryRoot(t);
  const calls = [];
  let dialogOptions;
  const emptyPage = { items: [], skippedFiles: 0, nextCursor: null };
  const kit = {
    readWebExport: (...args) => { calls.push(['web', ...args]); return []; },
    listClaudeCodeSessions: (...args) => { calls.push(['claude', ...args]); return emptyPage; },
    listCodexSessions: (...args) => { calls.push(['codex', ...args]); return emptyPage; },
    listPiSessions: (...args) => { calls.push(['pi', ...args]); return emptyPage; },
  };
  const seats = {
    claude: { runner: 'claude', claudeHome: '/normalized/claude-home' },
    pi: { runner: 'pi', pi: { sessionDir: '/normalized/pi/sessions/window-a' } },
  };
  const { service } = makeService({
    root,
    seats,
    kit,
    env: { CODEX_HOME: '/configured/codex-home' },
    dialog: {
      async showOpenDialog(options) {
        dialogOptions = options;
        return picked;
      },
    },
  });

  let picked = { canceled: false, filePaths: ['/chosen/conversations-000.json', '/chosen/conversations-001.json'] };
  assert.deepEqual(await service.pickImportFiles(), ['/chosen/conversations-000.json', '/chosen/conversations-001.json']);
  assert.equal(dialogOptions.title, '导入对话');
  assert.deepEqual(dialogOptions.properties, ['openFile', 'multiSelections']);
  assert.deepEqual(dialogOptions.filters, [{ name: '聊天记录', extensions: ['json', 'jsonl', 'md', 'markdown', 'txt'] }]);
  picked = { canceled: true, filePaths: [] };
  assert.equal(await service.pickImportFiles(), null);
  picked = { canceled: false, filePaths: [] };
  assert.equal(await service.pickImportFiles(), null);
  const webExport = path.join(root, 'chosen-export.json');
  fs.writeFileSync(webExport, '[]');
  assert.deepEqual(service.listWebConversations([webExport]), { total: 0, items: [], nextCursor: null });
  assert.deepEqual(await service.listCliSessions('claude-code', 'claude', 10), emptyPage);
  assert.deepEqual(await service.listCliSessions('claude-code', 'pi', 0), emptyPage);
  assert.deepEqual(await service.listCliSessions('codex', 'pi', 30), emptyPage);
  assert.deepEqual(await service.listCliSessions('pi', 'pi', 40), emptyPage);
  assert.equal(calls[0][0], 'web');
  assert.equal(typeof calls[0][1], 'number');
  assert.deepEqual(calls[0][2], { title: 'chosen-export', modifiedAt: fs.statSync(webExport).mtime.toISOString() });
  assert.deepEqual(calls.slice(1), [
    ['claude', ['/normalized/claude-home', path.join(root, '.claude')], { cursor: 10, limit: 10 }],
    ['claude', ['/normalized/claude-home', path.join(root, '.claude')], { cursor: 0, limit: 10 }],
    ['codex', '/configured/codex-home', { cursor: 30, limit: 10 }],
    ['pi', ['/normalized/pi/sessions', path.join(root, '.pi', 'agent', 'sessions')], { cursor: 40, limit: 10 }],
  ]);

  const defaultHomeService = makeService({ root, seats, kit, env: {} }).service;
  await defaultHomeService.listCliSessions('codex', 'pi', 0);
  assert.deepEqual(calls.at(-1), ['codex', path.join(root, '.codex'), { cursor: 0, limit: 10 }]);
});

test('a collected side window past the first seats page still gives the import its Claude home', async (t) => {
  const { boot, normalizeAgent } = require('./routes-helpers.cjs');
  const root = temporaryRoot(t);
  const workspaces = [{ id: 'w1', workDir: root }];
  const rows = Array.from({ length: 205 }, (_, at) => ({
    id: `t-${String(at).padStart(3, '0')}`, displayName: `T${at}`, transport: 'terminal', terminal: { adapter: 'none' }, workspace: 'w1',
  }));
  rows.push({ id: 'zz-collected', displayName: '收起的', transport: 'local', runner: 'claude', workspace: 'w1', workDir: root,
    claudeHome: path.join(root, 'side-claude'), side: { parent: 't-000', parentThread: '主线', branch: '分支', collected: true } });
  const { call } = await boot(t, rows.map(row => normalizeAgent(row, workspaces)), {}, { agents: rows, workspaces });
  const homes = [];
  const seatReads = [];
  const service = new ImportService({
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    connection: () => ({ baseUrl: 'http://127.0.0.1:12345', token: 'test-token' }),
    homeDir: root,
    env: {},
    kit: { listClaudeCodeSessions: (list) => { homes.push(list); return { items: [], skippedFiles: 0, nextCursor: null }; } },
    compressor: { compress: async () => { throw new Error('unexpected compression'); } },
    piCompressor: { compress: async () => { throw new Error('unexpected pi compression'); } },
    sendEvent: () => {},
    serverRequest: async (method, route) => {
      if (route.startsWith('/api/agents/seats?')) seatReads.push(route);
      const read = await call(method, route);
      assert.equal(read.status, 200, route);
      return read.body;
    },
  });
  const sideHome = (await call('GET', '/api/agents/zz-collected/seat')).body.claudeHome;

  await service.listCliSessions('claude-code', 'zz-collected', null);
  assert.deepEqual(homes, [[sideHome, path.join(root, '.claude')]]);
  assert.equal(seatReads.length, 2, '206 windows take two pages of 200');
});

test('the same web export is read and parsed once for every page until the file changes', async (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'export.json');
  const conversations = Array.from({ length: 25 }, (_, index) => ({
    uuid: `conversation-${index}`,
    name: `Conversation ${index}`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    chat_messages: [],
  }));
  fs.writeFileSync(file, JSON.stringify(conversations));
  const reads = [];
  const kit = { readWebExport: (...args) => { reads.push(args); return readWebExport(...args); } };
  const { service } = makeService({ root, kit, seats: { claude: { runner: 'claude', claudeHome: '/normalized/claude-home' } } });

  const first = service.listWebConversations([file]);
  const second = service.listWebConversations([file], first.nextCursor);
  const third = service.listWebConversations([file], second.nextCursor);
  assert.deepEqual([first.items.length, second.items.length, third.items.length], [10, 10, 5]);
  assert.equal(first.total, 25);
  assert.equal(third.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map((item) => item.uuid)).size, 25);
  assert.equal(reads.length, 1);

  const changed = new Date(Date.now() + 5000);
  fs.utimesSync(file, changed, changed);
  assert.equal(service.listWebConversations([file]).items.length, 10);
  assert.equal(reads.length, 2);

  assert.throws(() => service.listWebConversations([file], -1), TypeError);
  assert.throws(() => service.listWebConversations([file], 'next'), TypeError);
  for (const filePaths of [file, [], [''], null]) {
    assert.throws(() => service.listWebConversations(filePaths), TypeError, JSON.stringify(filePaths));
  }
});

function piSeats(root) {
  return {
    pi: {
      runner: 'pi', workDir: '/seat/pi', contextWindow: 200_000,
      pi: { sessionDir: path.join(root, 'sessions'), provider: 'provider-a', model: 'model-a' },
    },
  };
}

function webKit(reads, imported) {
  return {
    readWebExport: (...args) => { reads.push(args); return readWebExport(...args); },
    readWebExportConversation,
    planImport: (messages) => ({ fits: true, said: messages.map((message) => message.text) }),
    toPiSession: (messages) => {
      imported.push(messages[0].text);
      return { sessionId: `session-${imported.length}`, path: '/unused' };
    },
  };
}

function saying(text) {
  return [{ sender: 'human', created_at: '2026-01-01T00:00:01.000Z', content: [{ type: 'text', text }] }];
}

function countReads(t, file) {
  const counted = { whole: 0, slices: [] };
  const originalRead = fs.readSync;
  const originalReadFile = fs.readFileSync;
  fs.readSync = (handle, buffer, ...rest) => {
    const count = originalRead.call(fs, handle, buffer, ...rest);
    if (rest[2] === 0) counted.whole += 1;
    else if (typeof rest[2] === 'number') counted.slices.push(count);
    return count;
  };
  fs.readFileSync = (target, ...rest) => {
    if (target === file || typeof target === 'number') counted.whole += 1;
    return originalReadFile.call(fs, target, ...rest);
  };
  t.after(() => {
    fs.readSync = originalRead;
    fs.readFileSync = originalReadFile;
  });
  return counted;
}

test('choosing and importing a web conversation reads only its bytes after the list read the export', async (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'export.json');
  const filler = 'x'.repeat(20_000);
  const conversations = Array.from({ length: 30 }, (_, index) => ({
    uuid: `conversation-${index}`,
    name: `Conversation ${index}`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    filler,
    chat_messages: saying(`conversation-${index}`),
  }));
  fs.writeFileSync(file, JSON.stringify(conversations));
  const reads = [];
  const imported = [];
  const counted = countReads(t, file);
  const { service } = makeService({ root, kit: webKit(reads, imported), seats: piSeats(root) });

  service.listWebConversations([file]);
  assert.equal(counted.whole, 1);
  const chosen = await service.planImport({ source: 'web', filePath: file, uuid: 'conversation-7', windowId: 'pi' });
  assert.deepEqual(chosen, { fits: true, said: ['conversation-7'], compressCalls: 0, skipped: {} });
  assert.equal(counted.whole, 1);
  assert.equal(counted.slices.length, 1);
  assert.deepEqual(await service.importConversation({ source: 'web', filePath: file, uuid: 'conversation-20', windowId: 'pi' }), { ok: true, sessionId: 'session-1', skipped: {} });
  assert.deepEqual(imported, ['conversation-20']);
  assert.equal(counted.whole, 1);
  assert.equal(counted.slices.length, 2);
  const size = fs.statSync(file).size;
  assert.ok(counted.slices.every((count) => count > 20_000 && count < size / 10), `${counted.slices} of ${size}`);
  await assert.rejects(service.planImport({ source: 'web', filePath: file, uuid: 'missing-conversation', windowId: 'pi' }), { message: '在所选导出文件中找不到会话 missing-conversation。' });

  const changed = new Date(Date.now() + 5000);
  fs.utimesSync(file, changed, changed);
  await service.planImport({ source: 'web', filePath: file, uuid: 'conversation-7', windowId: 'pi' });
  assert.equal(counted.whole, 2);
});

test('a web export changed after the list is read from the file the import opened, or refused, never imported as another conversation', async (t) => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'export.json');
  const conversation = (uuid, revision) => ({ uuid, name: `Conversation ${uuid}`, created_at: '2026-01-01T00:00:00.000Z', chat_messages: saying(`${uuid}-${revision}`) });
  const exportOf = (...items) => JSON.stringify(items);
  let revision = 0;
  const replaceFile = (content) => {
    revision += 1;
    if (process.platform === 'win32') fs.writeFileSync(file, content);
    else {
      fs.writeFileSync(`${file}.saved`, content);
      fs.renameSync(`${file}.saved`, file);
    }
    const stamped = new Date(Date.UTC(2026, 0, 1, 0, 0, revision));
    fs.utimesSync(file, stamped, stamped);
  };
  const reads = [];
  const imported = [];
  const { service } = makeService({ root, kit: webKit(reads, imported), seats: piSeats(root) });
  const importA = () => service.importConversation({ source: 'web', filePath: file, uuid: 'A', windowId: 'pi' });
  const lastImported = () => [imported.at(-1).split('-')[0], imported.at(-1)];

  fs.writeFileSync(file, exportOf(conversation('A', 1), conversation('B', 1)));
  service.listWebConversations([file]);
  replaceFile(exportOf(conversation('B', 2), conversation('A', 2)));
  const originalOpen = fs.openSync;
  let afterOpen = null;
  fs.openSync = (target, ...rest) => {
    const handle = originalOpen.call(fs, target, ...rest);
    const run = target === file ? afterOpen : null;
    if (run) { afterOpen = null; run(); }
    return handle;
  };
  t.after(() => { fs.openSync = originalOpen; });
  const handleSeesRewrite = process.platform === 'win32';
  afterOpen = () => replaceFile(exportOf(conversation('A', 3), conversation('B', 3)));
  await importA();
  assert.deepEqual(lastImported(), ['A', handleSeesRewrite ? 'A-3' : 'A-2']);
  await importA();
  assert.deepEqual(lastImported(), ['A', 'A-3']);
  assert.equal(reads.length, handleSeesRewrite ? 2 : 3);

  fs.utimesSync(file, 1000, 1000);
  service.listWebConversations([file]);
  const listedCtime = fs.statSync(file).ctimeMs;
  do {
    fs.writeFileSync(file, exportOf(conversation('B', 4), conversation('A', 4)));
    fs.utimesSync(file, 1000, 1000);
  } while (fs.statSync(file).ctimeMs === listedCtime);
  await importA();
  assert.deepEqual(lastImported(), ['A', 'A-4']);
  assert.equal(reads.length, handleSeesRewrite ? 4 : 5);

  const originalRead = fs.readSync;
  fs.readSync = (handle, buffer, ...rest) => {
    if (typeof rest[2] === 'number') {
      fs.readSync = originalRead;
      fs.writeFileSync(file, exportOf(conversation('A', 5), conversation('B', 5)));
    }
    return originalRead.call(fs, handle, buffer, ...rest);
  };
  t.after(() => { fs.readSync = originalRead; });
  await assert.rejects(importA(), { message: '所选导出文件刚刚变过，请重新选一次这条会话。' });
  assert.equal(imported.length, 3);
  await importA();
  assert.deepEqual(lastImported(), ['A', 'A-5']);
});

test('a window whose model size cannot be read explains why nothing was imported', async (t) => {
  const { createRequire } = require('node:module');
  const desktopRequire = createRequire(path.join(ROOT, 'desktop', 'package.json'));
  const React = desktopRequire('react');
  const { renderToStaticMarkup } = desktopRequire('react-dom/server');
  const { buildSync } = desktopRequire('esbuild');
  const { default: ImportFlow } = await import('../desktop/renderer/src/ImportFlow.js');
  const compiled = buildSync({ entryPoints: [path.join(ROOT, 'desktop/renderer/src/ImportDialog.jsx')], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const view = { exports: {} };
  vm.runInNewContext(compiled, { module: view, exports: view.exports, require: desktopRequire });
  const root = temporaryRoot(t);
  const windows = { writer: { runner: 'pi', state: 'stopped' } };
  const workspaces = [{ id: 'desk', displayName: 'Desk', windows: ['writer'] }];
  const seats = {
    writer: {
      runner: 'pi',
      workDir: path.join(root, 'work'),
      contextWindow: null,
      pi: {
        sessionDir: path.join(root, 'work', '.mousecrew', 'sessions', 'writer'),
        provider: 'provider-a',
        model: 'model-a',
      },
    },
  };
  const { service } = makeService({
    root,
    seats,
    kit: {
      listCodexSessions: () => ({
        items: [{ sessionId: 'codex-session', title: 'Codex fixture', path: path.join(root, 'fixture.jsonl') }],
        skippedFiles: 0,
        nextCursor: null,
      }),
    },
  });
  const bridge = {
    listCliSessions: service.listCliSessions.bind(service),
    importConversation: service.importConversation.bind(service),
  };
  const expected = '读不到这个型号的窗口大小，没法判断装不装得下。';
  const flow = new ImportFlow({ windows, workspaces, bridge, readSessions: async () => ({ total: 0, sessions: [] }) });
  t.after(() => flow.dispose());
  assert.equal(flow.chooseWindow('writer'), true);
  await flow.next(); flow.chooseSource('codex'); await flow.next(); await flow.next();
  await flow.toggle(flow.state.items[0]); await flow.importSelected();
  assert.equal(flow.state.results[0].kind, 'unsupported');
  assert.equal(flow.state.results[0].text, expected);
  const html = renderToStaticMarkup(React.createElement(view.exports.default, {
    windows, workspaces, flow, onClose() {},
  }));
  assert.ok(html.includes(expected));
  assert.equal(flow.state.busy, '');
});

test('the main-process server client uses its private loopback connection and token', async (t) => {
  const root = temporaryRoot(t);
  const requests = [];
  let response = { ok: true, status: 200, json: async () => ({ runner: 'pi', contextWindow: 1_000 }) };
  const service = new ImportService({
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    connection: () => ({ baseUrl: 'http://127.0.0.1:43210', token: 'private-token' }),
    homeDir: root,
    env: {},
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (response.ok && url.includes('/api/agents/seats?')) {
        return { ok: true, status: 200, json: async () => ({ seats: [], nextCursor: null }) };
      }
      return response;
    },
    kit: { listClaudeCodeSessions: () => ({ items: [], skippedFiles: 0, nextCursor: null }) },
    compressor: { compress: async () => {} },
    piCompressor: { compress: async () => {} },
    sendEvent: () => {},
  });

  assert.deepEqual(await service.listCliSessions('claude-code', 'companion', 0), {
    items: [], skippedFiles: 0, nextCursor: null,
  });
  assert.equal(requests[0].url, 'http://127.0.0.1:43210/api/agents/companion/seat');
  assert.equal(requests[0].options.method, 'GET');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer private-token');
  for (const [reply, expected] of [
    [{ ok: false, status: 502, json: async () => { throw new SyntaxError('invalid_json'); } }, { message: '后台服务返回了无效的 JSON（HTTP 502）。' }],
    [{ ok: false, status: 503, json: async () => ({ code: 'upstream_down' }) }, { message: '后台服务请求失败（HTTP 503）。', status: 503, code: 'upstream_down' }],
    [{ ok: false, status: 409, json: async () => ({ error: 'agent is busy: model_error', code: 'busy' }) }, { message: 'agent is busy: model_error', status: 409, code: 'busy' }],
  ]) {
    response = reply;
    await assert.rejects(service.listCliSessions('claude-code', 'companion', 0), expected);
  }
});

function writeClaudeSession(file, texts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  let parentUuid = null;
  texts.forEach((text, index) => {
    const uuid = `row-${index}`;
    rows.push({
      type: index % 2 === 0 ? 'user' : 'assistant',
      uuid,
      parentUuid,
      sessionId: 'known-session',
      cwd: '/known',
      timestamp: `2026-01-0${index + 1}T00:00:00.000Z`,
      message: {
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: index % 2 === 0 ? text : [{ type: 'text', text }],
      },
    });
    parentUuid = uuid;
  });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function writeCodexSession(file, texts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [{
    timestamp: '2026-01-01T00:00:00.000Z',
    type: 'session_meta',
    payload: { id: 'codex-session', cwd: '/known' },
  }];
  texts.forEach((text, index) => {
    rows.push({
      timestamp: `2026-01-0${index + 1}T00:00:00.000Z`,
      type: 'response_item',
      payload: {
        type: 'message',
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: index % 2 === 0 ? 'input_text' : 'output_text', text }],
      },
    });
  });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function writePiSession(file, texts, name = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const session = SessionManager.create('/known', path.dirname(file));
  texts.forEach((text, index) => {
    session.appendMessage({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text }],
    });
  });
  if (name) session.appendSessionInfo(name);
  fs.renameSync(session.sessionFile, file);
}

function sessionFileNamed(directory, sessionId) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = sessionFileNamed(target, sessionId);
      if (found) return found;
    } else if (entry.name === `${sessionId}.jsonl`) {
      return target;
    }
  }
  return null;
}

function realSeats(root) {
  return {
    claude: {
      runner: 'claude',
      workDir: path.join(root, 'work-claude'),
      claudeHome: path.join(root, 'claude-home'),
      claudeHomeExplicit: false,
      contextWindow: 1_000_000,
    },
    pi: {
      runner: 'pi',
      workDir: path.join(root, 'work-pi'),
      contextWindow: 1_000_000,
      pi: {
        sessionDir: path.join(root, 'work-pi', '.mousecrew', 'sessions', 'pi-window'),
        provider: 'provider-a',
        model: 'model-a',
      },
    },
    codex: { runner: 'codex' },
  };
}

function otherWebExports(root) {
  const write = (name, content) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const gptMessage = (role, text) => ({ author: { role }, create_time: 1_767_225_600, content: { content_type: 'text', parts: [text] } });
  return {
    chatGpt: write('conversations-000.json', [{
      id: 'gpt-one', title: 'GPT conversation', create_time: 1_767_225_600, current_node: 'a',
      mapping: { q: { parent: null, message: gptMessage('user', 'HER-GPT') }, a: { parent: 'q', message: gptMessage('assistant', 'ANSWER-GPT') } },
    }]),
    deepSeek: write('deepseek.json', [{
      id: 'deep-one', title: 'Deep conversation', inserted_at: '2026-01-01T00:00:00+08:00',
      mapping: {
        root: { parent: null, children: ['q'], message: null },
        q: { parent: 'root', children: ['a'], message: { fragments: [{ type: 'REQUEST', content: 'HER-DEEP' }] } },
        a: { parent: 'q', children: [], message: { fragments: [{ type: 'THINK', content: 'thinking' }, { type: 'RESPONSE', content: 'ANSWER-DEEP' }] } },
      },
    }]),
    grok: write('backend.json', { conversations: [{
      conversation: { id: 'grok-one', title: 'Grok conversation', create_time: '2026-01-01T00:00:00Z' },
      responses: [
        { response: { _id: 'q', sender: 'human', message: 'HER-GROK', create_time: '2026-01-01T00:00:01Z' } },
        { response: { _id: 'a', parent_response_id: 'q', sender: 'assistant', message: 'ANSWER-GROK', create_time: '2026-01-01T00:00:02Z' } },
      ],
    }] }),
    jsonl: write('chat lines.jsonl', '{"role":"user","content":"HER-LINE"}\n{"role":"assistant","content":"ANSWER-LINE"}\n'),
    markdown: write('chat text.md', '**User:** HER-TEXT\n\n**Assistant:** ANSWER-TEXT\n'),
  };
}

function exportWith(t, conversations) {
  const root = temporaryRoot(t);
  const file = path.join(root, 'conversations.json');
  fs.writeFileSync(file, JSON.stringify(conversations));
  return { root, file };
}

test('all four sources import into both window kinds and read back with her words intact', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  const webExport = path.join(root, 'export.json');
  fs.writeFileSync(webExport, JSON.stringify([{
    uuid: 'web-one',
    name: 'Web conversation',
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: [
      { sender: 'human', created_at: '2026-01-01T00:00:01.000Z', content: [{ type: 'text', text: 'HER-WEB' }] },
      { sender: 'assistant', created_at: '2026-01-01T00:00:02.000Z', content: [{ type: 'text', text: 'ANSWER-WEB' }] },
    ],
  }]));
  const webFiles = otherWebExports(root);
  const claudeFile = path.join(root, 'claude-home', 'projects', 'project', 'source.jsonl');
  writeClaudeSession(claudeFile, ['HER-CLAUDE', 'ANSWER-CLAUDE']);
  const codexFile = path.join(root, '.codex', 'sessions', '2026', '01', '01', 'rollout-source.jsonl');
  writeCodexSession(codexFile, ['HER-CODEX', 'ANSWER-CODEX']);
  const piFile = path.join(root, 'work-pi', '.mousecrew', 'sessions', 'pi-source', 'source.jsonl');
  writePiSession(piFile, ['HER-PI', 'ANSWER-PI']);

  const { service, requests } = makeService({ root, seats });
  const sources = [
    { source: 'web', marker: 'HER-WEB', args: { filePath: webExport, uuid: 'web-one' }, title: 'Web conversation' },
    { source: 'web', marker: 'HER-GPT', args: { filePath: webFiles.chatGpt, uuid: 'gpt-one' }, title: 'GPT conversation' },
    { source: 'web', marker: 'HER-DEEP', args: { filePath: webFiles.deepSeek, uuid: 'deep-one' }, title: 'Deep conversation' },
    { source: 'web', marker: 'HER-GROK', args: { filePath: webFiles.grok, uuid: 'grok-one' }, title: 'Grok conversation' },
    { source: 'web', marker: 'HER-LINE', args: { filePath: webFiles.jsonl, uuid: `${webFiles.jsonl}#0` }, title: 'chat lines' },
    { source: 'web', marker: 'HER-TEXT', args: { filePath: webFiles.markdown, uuid: `${webFiles.markdown}#0` }, title: 'chat text' },
    { source: 'claude-code', marker: 'HER-CLAUDE', args: { path: claudeFile }, title: 'Claude title' },
    { source: 'codex', marker: 'HER-CODEX', args: { path: codexFile }, title: null },
    { source: 'pi', marker: 'HER-PI', args: { path: piFile }, title: 'Pi title' },
  ];
  for (const { source, marker, args, title } of sources) {
    for (const windowId of ['claude', 'pi']) {
      const posts = requests.filter(({ method }) => method === 'POST').length;
      const result = await service.importConversation({ source, windowId, title, ...args });
      assert.equal(result.ok, true, `${source} → ${windowId}: ${JSON.stringify(result)}`);
      const posted = requests.filter(({ method }) => method === 'POST')[posts];
      assert.equal(posted.body.runner, windowId);
      assert.deepEqual(Object.keys(posted.body).sort(), ['runner', 'sessionId', 'title']);
      assert.equal(posted.body.title, title);
      const written = sessionFileNamed(root, posted.body.sessionId);
      assert.ok(written, `${source} → ${windowId}: no session file was written`);
      const read = windowId === 'claude'
        ? await readClaudeCodeConversation(written)
        : await readPiConversation(written);
      assert.ok(read.messages.some((message) => message.role === 'user' && message.text === marker),
        `${source} → ${windowId} lost ${marker}`);
      assert.ok(read.messages.some((message) => message.role === 'assistant' && message.text === `ANSWER-${marker.slice(4)}`),
        `${source} → ${windowId} lost her answer`);
    }
  }
});

test('several chosen export files list as one newest-first page, each id once, and import from the file each came from', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  const message = (role, text, time) => ({ author: { role }, create_time: time, content: { content_type: 'text', parts: [text] } });
  const conversation = (id, updated, answers) => ({
    id, title: `Title ${id}`, create_time: 1_767_225_600, update_time: updated, current_node: answers.at(-1)[0],
    mapping: Object.fromEntries([
      ['q', { parent: null, message: message('user', `QUESTION-${id}`, 1_767_225_601) }],
      ...answers.map(([node, text]) => [node, { parent: 'q', message: message('assistant', text, 1_767_225_602) }]),
    ]),
  });
  const first = path.join(root, 'conversations-000.json');
  const second = path.join(root, 'conversations-001.json');
  fs.writeFileSync(first, JSON.stringify([
    conversation('old', 1_767_225_700, [['a', 'ANSWER-old']]),
    conversation('shared', 1_767_225_800, [['a', 'STALE COPY']]),
  ]));
  fs.writeFileSync(second, JSON.stringify([
    conversation('new', 1_767_226_000, [['a', 'REGENERATED AWAY'], ['b', 'ANSWER-new']]),
    conversation('shared', 1_767_225_900, [['a', 'ANSWER-shared']]),
  ]));
  const notes = path.join(root, 'notes.md');
  fs.writeFileSync(notes, '用户：QUESTION-notes\n助手：ANSWER-notes\n');
  fs.utimesSync(notes, new Date('2025-06-01T00:00:00Z'), new Date('2025-06-01T00:00:00Z'));
  const { service, requests } = makeService({ root, seats });

  const listed = service.listWebConversations([first, second, notes]);
  assert.deepEqual(listed.items.map((item) => [item.uuid, path.basename(item.filePath), item.messageCount]), [
    ['new', 'conversations-001.json', 2],
    ['shared', 'conversations-001.json', 2],
    ['old', 'conversations-000.json', 2],
    [`${notes}#0`, 'notes.md', 2],
  ]);
  assert.equal(listed.total, 4);
  assert.equal(listed.items[3].title, 'notes');
  for (const item of listed.items) {
    const posts = requests.filter(({ method }) => method === 'POST').length;
    const result = await service.importConversation({ source: 'web', windowId: 'pi', filePath: item.filePath, uuid: item.uuid });
    assert.equal(result.ok, true, JSON.stringify(result));
    const posted = requests.filter(({ method }) => method === 'POST')[posts];
    assert.equal(posted.body.title, item.title);
    const read = await readPiConversation(sessionFileNamed(root, posted.body.sessionId));
    const name = item.uuid === `${notes}#0` ? 'notes' : item.uuid;
    assert.deepEqual(read.messages.map(({ role, text }) => [role, text]), [['user', `QUESTION-${name}`], ['assistant', `ANSWER-${name}`]]);
  }
});

test('one chosen file no reader recognizes lists nothing and names that file, CLI session files included', async (t) => {
  const root = temporaryRoot(t);
  const good = path.join(root, 'conversations.json');
  fs.writeFileSync(good, JSON.stringify([{ uuid: 'web', name: 'Web', chat_messages: [] }]));
  const claudeFile = path.join(root, 'claude', 'session.jsonl');
  writeClaudeSession(claudeFile, ['question', 'answer']);
  const codexFile = path.join(root, 'codex', 'rollout.jsonl');
  writeCodexSession(codexFile, ['question', 'answer']);
  const piFile = path.join(root, 'pi', 'pi-session.jsonl');
  writePiSession(piFile, ['question', 'answer']);
  const garbled = path.join(root, '乱码.txt');
  fs.writeFileSync(garbled, '\u0000\u0001 not a dialogue');
  const { service } = makeService({ root, seats: realSeats(root) });
  for (const file of [claudeFile, codexFile, piFile, garbled]) {
    assert.deepEqual(service.listWebConversations([good, file]), {
      code: 'unsupported', error: `「${path.basename(file)}」这个文件的格式还不支持。`,
    }, file);
  }
  assert.equal(service.listWebConversations([good]).total, 1);
});

test('a Claude Code source is copied into a new session and the original file keeps its bytes', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  const source = path.join(root, 'claude-home', 'projects', 'project', 'source.jsonl');
  writeClaudeSession(source, ['HER-SOURCE', 'ANSWER-SOURCE']);
  const before = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const { service, requests } = makeService({ root, seats });

  const result = await service.importConversation({
    source: 'claude-code', windowId: 'claude', path: source, title: '源会话',
  });
  assert.equal(result.ok, true);
  const adopt = requests.find(({ method }) => method === 'POST').body;
  assert.deepEqual(Object.keys(adopt).sort(), ['runner', 'sessionId', 'title']);
  assert.equal(adopt.title, '源会话');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), before);
  assert.notEqual(sessionFileNamed(root, adopt.sessionId), source);
});

test('a path outside the directories that source lists is refused before the file is opened', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  const outside = path.join(root, 'outside.jsonl');
  writeCodexSession(outside, ['HER-OUTSIDE']);
  const project = path.join(root, 'claude-home', 'projects', 'project');
  const otherFamily = path.join(project, 'mine.jsonl');
  writeClaudeSession(otherFamily, ['HER-OTHER']);
  const inside = path.join(project, 'inside.jsonl');
  writeClaudeSession(inside, ['HER-INSIDE']);
  const notJsonl = path.join(project, 'notes.txt');
  fs.writeFileSync(notJsonl, 'not a session\n');
  const traversal = `${path.join(root, 'claude-home', 'projects')}/project/../../../outside.jsonl`;
  const link = path.join(project, 'link.jsonl');
  fs.symlinkSync(outside, link);
  const { service } = makeService({ root, seats });

  const accepted = await service.importConversation({
    source: 'claude-code', windowId: 'claude', path: inside, title: '装得下的那份',
  });
  assert.equal(accepted.ok, true);

  const opened = [];
  const originals = ['openSync', 'readFileSync', 'createReadStream'].map((name) => {
    const original = fs[name];
    fs[name] = (target, ...rest) => {
      opened.push(target);
      return original.call(fs, target, ...rest);
    };
    return [name, original];
  });
  t.after(() => { for (const [name, original] of originals) fs[name] = original; });

  for (const attempt of [
    { source: 'codex', path: otherFamily },
    { source: 'claude-code', path: traversal },
    { source: 'claude-code', path: link },
    { source: 'claude-code', path: notJsonl },
  ]) {
    await assert.rejects(service.importConversation({ ...attempt, windowId: 'claude' }), TypeError);
    await assert.rejects(service.planImport({ ...attempt, windowId: 'claude' }), TypeError);
  }
  assert.deepEqual(opened, []);
});

test('a pi window without room compresses through its own pi and keeps the tail verbatim', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  seats.pi.contextWindow = 100;
  const sessionsRoot = path.join(root, 'work-pi', '.mousecrew', 'sessions');
  const file = path.join(sessionsRoot, 'pi-source', 'long.jsonl');
  const texts = [
    `HER-OLD-1-${'x'.repeat(400)}`, `ANSWER-OLD-1-${'y'.repeat(400)}`,
    `HER-OLD-2-${'x'.repeat(400)}`, `ANSWER-OLD-2-${'y'.repeat(400)}`, 'HER-TAIL',
  ];
  writePiSession(file, texts);
  const summaries = ['SUMMARY-ONE', 'SUMMARY-TWO', 'SUMMARY-THREE', 'SUMMARY-FOUR'];
  const calls = [];
  const events = [];
  const { service, requests } = makeService({
    root,
    seats,
    piCompressor: new PiCompressor({ buildPrompt: buildCompressPrompt }),
    sendEvent: (event) => events.push(event),
    fetchImpl: async (url, options) => {
      calls.push({ url, options, prompt: JSON.parse(options.body).prompt });
      return new Response([
        { type: 'alive' },
        { type: 'done', summary: summaries[calls.length - 1] },
      ].map((event) => `${JSON.stringify(event)}\n`).join(''));
    },
  });

  const plan = await service.planImport({ source: 'pi', windowId: 'pi', path: file });
  assert.equal(plan.fits, false);
  assert.equal(plan.keepCount, 1);
  assert.deepEqual(plan.skipped, {});
  const needs = await service.importConversation({ source: 'pi', windowId: 'pi', path: file });
  assert.deepEqual(needs, {
    needsCompression: true,
    compressCount: plan.compressCount,
    keepCount: plan.keepCount,
    compressCalls: plan.compressCalls,
    skipped: {},
  });
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);

  const result = await service.importConversation({
    source: 'pi', windowId: 'pi', path: file, compress: true,
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, plan.compressCalls);
  assert.ok(calls.every(({ url, options }) => (
    url === 'http://127.0.0.1:12345/api/agents/pi/import/summarize'
    && options.method === 'POST'
    && options.headers.Authorization === 'Bearer test-token'
  )));
  assert.doesNotMatch(calls[0].prompt, /Previous compact memory/);
  assert.match(calls[1].prompt, /## Previous compact memory\n\nSUMMARY-ONE/);
  assert.match(calls[3].prompt, /## Previous compact memory\n\nSUMMARY-THREE/);

  const windowDir = path.join(sessionsRoot, 'pi-window');
  const written = sessionFileNamed(windowDir, result.sessionId);
  assert.ok(written);
  const context = SessionManager.open(written, path.join(root, 'reopened'))
    .buildSessionContext().messages;
  assert.deepEqual(context.map((message) => message.role), ['compactionSummary', 'user']);
  assert.equal(context[0].summary, 'SUMMARY-FOUR');
  assert.equal(context[1].content, 'HER-TAIL');
  const read = await readPiConversation(written);
  assert.deepEqual(read.messages.map((message) => message.text), ['SUMMARY-FOUR\n\nHER-TAIL']);
  assert.deepEqual(events.map(({ phase, chunk }) => `${phase}-${chunk}`), [
    'started-1', 'completed-1', 'started-2', 'completed-2',
    'started-3', 'completed-3', 'started-4', 'completed-4',
  ]);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
  assert.deepEqual(fs.readdirSync(sessionsRoot).sort(), ['pi-source', 'pi-window']);
  assert.deepEqual(fs.readdirSync(windowDir), [`${result.sessionId}.jsonl`]);
});

test('a window with no readable model size, or no importable runner, refuses and writes nothing', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  seats.pi.contextWindow = null;
  const sessionsRoot = path.join(root, 'work-pi', '.mousecrew', 'sessions');
  const file = path.join(sessionsRoot, 'pi-source', 'unknown.jsonl');
  writePiSession(file, ['HER-UNKNOWN']);
  const { service, requests } = makeService({ root, seats });
  const unknownSize = { code: 'unsupported', error: '读不到这个型号的窗口大小，没法判断装不装得下。' };

  assert.deepEqual(await service.importConversation({ source: 'pi', windowId: 'pi', path: file }), unknownSize);
  assert.deepEqual(await service.planImport({ source: 'pi', windowId: 'pi', path: file }), unknownSize);
  assert.deepEqual(await service.importConversation({ source: 'codex', windowId: 'codex', path: file }), {
    code: 'unsupported', error: '暂不支持向 codex 窗口导入会话。',
  });
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
  assert.deepEqual(fs.readdirSync(sessionsRoot), ['pi-source']);
});

test('skipped rows ride along with both the preflight and the import', async (t) => {
  const root = temporaryRoot(t);
  const seats = realSeats(root);
  const file = path.join(root, '.codex', 'sessions', '2026', '01', '01', 'rollout-skip.jsonl');
  writeCodexSession(file, ['HER-CODEX']);
  fs.appendFileSync(file, `${JSON.stringify({
    timestamp: '2026-01-05T00:00:00.000Z', type: 'event_msg', payload: {},
  })}\n`);
  fs.appendFileSync(file, 'not json\n');
  const { service } = makeService({ root, seats });

  const skipped = { session_meta: 1, event_msg: 1, 'invalid-json': 1 };
  const plan = await service.planImport({ source: 'codex', windowId: 'pi', path: file });
  assert.deepEqual(plan.skipped, skipped);
  const result = await service.importConversation({ source: 'codex', windowId: 'pi', path: file });
  assert.equal(result.ok, true);
  assert.deepEqual(result.skipped, skipped);
});

test('a long conversation is compressed only after the window agrees, then adopted once', async (t) => {
  const { root, file } = exportWith(t, [{
    uuid: 'web-long',
    name: 'Long conversation',
    created_at: '2026-01-01T00:00:00.000Z',
    chat_messages: Array.from({ length: 6 }, (_, index) => ({
      sender: index % 2 === 0 ? 'human' : 'assistant',
      created_at: `2026-01-01T00:00:0${index + 1}.000Z`,
      content: [{ type: 'text', text: `MESSAGE-${index}-${'y'.repeat(120)}` }],
    })),
  }]);
  const seats = realSeats(root);
  seats.claude.contextWindow = 100;
  const compressed = [];
  const { service, requests } = makeService({
    root,
    seats,
    compressor: {
      async compress({ chunks }) {
        compressed.push(chunks.length);
        return 'EARLIER-SUMMARY';
      },
    },
  });

  const plan = await service.planImport({ source: 'web', filePath: file, uuid: 'web-long', windowId: 'claude' });
  assert.equal(plan.fits, false);
  assert.ok(plan.compressCalls > 0);
  const needs = await service.importConversation({
    source: 'web', filePath: file, uuid: 'web-long', windowId: 'claude',
  });
  assert.equal(needs.needsCompression, true);
  assert.equal(compressed.length, 0);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);

  const result = await service.importConversation({
    source: 'web', filePath: file, uuid: 'web-long', windowId: 'claude', compress: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(compressed, [plan.compressCalls]);
  assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
});
test('an explicit adoption rejection removes the session file written by that import', async (t) => {
  const { root, file } = exportFile(t);
  const created = path.join(root, 'new-session.jsonl');
  const kit = {
    readWebExport,
    readWebExportConversation,
    planImport: () => ({ fits: true, estimatedTokens: 1, keepFromIndex: 0, compressCount: 0, keepCount: 1 }),
    toPiSession() {
      fs.writeFileSync(created, 'new session');
      return { sessionId: 'new-session', path: created };
    },
  };
  const { service } = makeService({
    root,
    seats: {
      pi: {
        runner: 'pi', workDir: '/seat/pi', contextWindow: 200_000,
        pi: { sessionDir: '/seat/pi/sessions', provider: 'provider-a', model: 'model-a' },
      },
    },
    kit,
    adopt: async () => {
      const error = new Error('seat became busy');
      error.status = 409;
      throw error;
    },
  });

  await assert.rejects(service.importConversation({
    source: 'web', filePath: file, uuid: 'web-conversation', windowId: 'pi',
  }), /seat became busy/);
  assert.equal(fs.existsSync(created), false);
});

test('a lost adoption response preserves the possibly mounted session file', async (t) => {
  const { root, file } = exportFile(t);
  const created = path.join(root, 'mounted-session.jsonl');
  let mountedSessionId = null;
  const kit = {
    readWebExport,
    readWebExportConversation,
    planImport: () => ({ fits: true, estimatedTokens: 1, keepFromIndex: 0, compressCount: 0, keepCount: 1 }),
    toPiSession() {
      fs.writeFileSync(created, 'mounted session');
      return { sessionId: 'mounted-session', path: created };
    },
  };
  const { service } = makeService({
    root,
    seats: {
      pi: {
        runner: 'pi', workDir: '/seat/pi', contextWindow: 200_000,
        pi: { sessionDir: '/seat/pi/sessions', provider: 'provider-a', model: 'model-a' },
      },
    },
    kit,
    adopt: async (body) => {
      mountedSessionId = body.sessionId;
      throw new Error('response connection closed');
    },
  });

  await assert.rejects(service.importConversation({
    source: 'web', filePath: file, uuid: 'web-conversation', windowId: 'pi',
  }), /response connection closed/);
  assert.equal(mountedSessionId, 'mounted-session');
  assert.equal(fs.readFileSync(created, 'utf8'), 'mounted session');
});

test('project preload returns cloneable paths and failures and uses the project directory IPC', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'preload', 'index.js'), 'utf8');
  const file = {}, calls = [];
  let api, returnedPath = '/fixture/folder';
  vm.runInNewContext(source, { require: () => ({
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, value: '/fixture/picked' }); } },
    webUtils: { getPathForFile(value) { assert.equal(value, file); if (returnedPath === null) throw new Error('invalid'); return returnedPath; } },
  }) });
  assert.equal((await api.getProjectDropPath(file)).value, '/fixture/folder');
  for (const invalid of ['', null]) {
    returnedPath = invalid;
    const result = await api.getProjectDropPath(file);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'path_unavailable');
    assert.doesNotThrow(() => JSON.stringify(result));
  }
  assert.equal((await api.pickProjectDirectory()).value, '/fixture/picked');
  assert.deepEqual(calls, [['project:pick-directory']]);
});

test('preload forwards import commands and one removable event subscription', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'preload', 'index.js'), 'utf8');
  let api;
  const invocations = [];
  const listeners = new Map();
  const removed = [];
  const context = {
    require: (specifier) => {
      assert.equal(specifier, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: {
          invoke: (...args) => { invocations.push(args); return Promise.resolve(args); },
          on: (channel, listener) => listeners.set(channel, listener),
          removeListener: (...args) => removed.push(args),
        },
      };
    },
  };
  vm.runInNewContext(source, context);

  await api.pickImportFiles();
  await api.listWebConversations(['/export.json', '/more.jsonl'], 10);
  await api.listCliSessions('claude-code', 'architect', 20);
  await api.planImport({ source: 'web', windowId: 'architect', filePath: '/export.json', uuid: 'uuid' });
  await api.importConversation({ source: 'codex', windowId: 'architect' });
  await api.cancelImportCompression();
  await api.focusMainWindow();
  assert.deepEqual(invocations, [
    ['import:pick-files'],
    ['import:list-web', ['/export.json', '/more.jsonl'], 10],
    ['import:list-cli', 'claude-code', 'architect', 20],
    ['import:plan', { source: 'web', windowId: 'architect', filePath: '/export.json', uuid: 'uuid' }],
    ['import:conversation', { source: 'codex', windowId: 'architect' }],
    ['import:cancel-compression'],
    ['app:focus-main-window'],
  ]);
  let received;
  const unsubscribe = api.onImportEvent((event) => { received = event; });
  listeners.get('import:event')(null, { type: 'compression_progress', chunk: 1 });
  assert.deepEqual(received, { type: 'compression_progress', chunk: 1 });
  unsubscribe();
  assert.equal(removed[0][0], 'import:event');
});

test('desktop startup binds every import IPC call to one ImportService', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'index.js'), 'utf8');
  const handlers = new Map();
  let ready;
  let serviceOptions;
  let compressorOptions;
  let piCompressorOptions;
  let deviceRegistryOptions;
  let deviceServiceOptions;
  let backendInstallerOptions;
  let deviceLoginLinkOptions;
  let restartCalls = 0;
  let destroyed = false;
  let minimized = true;
  const appFocusOptions = [];
  const focusCalls = [], profileEvents = [];
  let reopenCalls = 0;
  const mainWindow = {
    webContents: { send: (...args) => profileEvents.push(args) },
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore() { minimized = false; focusCalls.push('restore'); },
    show() { focusCalls.push('window.show'); },
    focus() { focusCalls.push('window.focus'); },
  };
  class FakeServer {
    constructor() { this.window = mainWindow; }
    connection() { return { baseUrl: 'http://127.0.0.1:12345', token: 'token' }; }
    async prepare() {}
    launch() {}
    stop() {}
    ensureWindow() { reopenCalls += 1; }
  }
  class FakeImports {
    constructor(options) { serviceOptions = options; }
    pickImportFiles() { return 'pick'; }
    listWebConversations(...args) { return ['web', ...args]; }
    listCliSessions(...args) { return ['cli', ...args]; }
    planImport(...args) { return ['plan', ...args]; }
    importConversation(...args) { return ['import', ...args]; }
    cancelCompression() { return true; }
  }
  class FakeLocator {}
  class FakeCompressor {
    constructor(options) { compressorOptions = options; }
    compress() {}
  }
  class FakePiCompressor {
    constructor(options) { piCompressorOptions = options; }
    compress() {}
  }
  class FakeDeviceRegistry {
    constructor(options) { deviceRegistryOptions = options; }
  }
  class FakeDevices {
    setLinkService() {}
    setMemberKeyStore() {}
    constructor(options) { deviceServiceOptions = options; }
    connection() { return { baseUrl: 'http://127.0.0.1:12345', token: 'token' }; }
    listDevices() { return []; }
    hubDevices() { return []; }
    addDevice() { return {}; }
    renameDevice() { return {}; }
    removeDevice() {}
    setDeviceEnabled() { return {}; }
    retryDevice() {}
    restartBackend(...args) { return ['restart-backend', ...args]; }
    backendTail(...args) { return ['backend-tail', ...args]; }
  }
  class FakeDeviceLoginLink {
    constructor(options) { deviceLoginLinkOptions = options; }
    open(...args) { return ['open-device-login-link', ...args]; }
    openMcpAuthorization(...args) { return ['open-mcp-authorization', ...args]; }
  }
  class FakeKimiCuInstaller {
    install() { return 'install-kimi-cu'; }
  }
  class FakeProfile {
    getProfile() { return { name: 'Home', avatar: null }; }
    setProfileName(name) { return { name, avatar: null }; }
    setProfileAvatar() { return { name: 'Home', avatar: 'data:image/png;base64,AA==' }; }
    clearProfileAvatar() { return { name: 'Home', avatar: null }; }
    getSidebarProfile() { return { ok: true, value: { synced: true, profile: this.getProfile() } }; }
    setSidebarName(name) { return name ? { ok: true } : { ok: false, error: { code: 'fixture_failure' } }; }
    setSidebarAvatar() { return { ok: true }; }
    clearSidebarAvatar() { return { ok: true }; }
    setProfileSync() { return { ok: true }; }
  }
  class FakeBrowser {
    getState() { return {}; }
    show() { return {}; }
    hide() { return {}; }
    setBounds() { return {}; }
    navigate() { return {}; }
    back() { return {}; }
  }
  class FakeTerminals {}
  const electron = {
    app: {
      setName() {}, setPath() {}, setAboutPanelOptions() {},
      getPath: (name) => `/${name}`,
      getVersion: () => assert.fail('source app cannot use the Electron version'),
      on() {},
      show() { focusCalls.push('app.show'); },
      focus(options) { appFocusOptions.push(options); focusCalls.push('app.focus'); },
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: (callback) => { ready = callback; } }),
      dock: { setIcon() {} },
    },
    dialog: { showOpenDialog() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { setApplicationMenu() {} },
    shell: { openExternal() {} },
  };
  const fakeBuildMenu = () => null;
  fakeBuildMenu.requestRestart = async server => {
    restartCalls += 1;
    assert.equal(server instanceof FakeServer, true);
  };
  const context = {
    process: { env: {}, platform: process.platform },
    __dirname: path.join(__dirname, '..', 'desktop', 'main'),
    require: (specifier) => {
      if (specifier === 'electron') return electron;
      if (specifier === 'node:path') return path;
      if (specifier === 'node:fs') return { mkdirSync() {} };
      if (specifier === './AppIdentity') return require('../desktop/main/AppIdentity');
      if (specifier === './AppUpdates') return class {
        constructor() { throw new Error('从源码跑不该建更新器'); }
      };
      if (specifier === './AppLoginItem') return class { sync() {} read() { return { enabled: false }; } set(enabled) { return { enabled }; } };
      if (specifier === './registerAppSettingsHandlers') return require('../desktop/main/registerAppSettingsHandlers');
      if (specifier === './appInstallVersion') return require('../desktop/main/appInstallVersion');
      if (specifier === './AvatarImageConverter') return class { convert(...args) { return { ok: true, value: args }; } };
      if (specifier === './BrowserController') return FakeBrowser;
      if (specifier === './ClaudeExecutable') return FakeLocator;
      if (specifier === './ClaudeCompressor') return FakeCompressor;
      if (specifier === './DeviceRegistry') return FakeDeviceRegistry;
      if (specifier === './DeviceLoginLink') return FakeDeviceLoginLink;
      if (specifier === './DeviceService') return FakeDevices;
      if (specifier === './RemoteBackendInstaller') return class {
        constructor(options) { backendInstallerOptions = options; }
      };
      if (specifier === './registerDeviceHandlers') return require('../desktop/main/registerDeviceHandlers');
      if (specifier === './registerLoginLinkHandlers') return require('../desktop/main/registerLoginLinkHandlers');
      if (specifier === './registerProfileHandlers') return require('../desktop/main/registerProfileHandlers');
      if (specifier === './registerCallHandlers') return require('../desktop/main/registerCallHandlers');
      if (specifier === './openMicrophoneSettings') return require('../desktop/main/openMicrophoneSettings');
      if (specifier === './microphoneAccess') return require('../desktop/main/microphoneAccess');
      if (specifier === './CallWindow') return class { devicesChanged() {} hangUp() {} };
      if (['./CallCapsule', './CallMini', './CallNotch'].includes(specifier)) return class {};
      if (specifier === 'node:fs/promises' || specifier === 'node:child_process') return require(specifier);
      if (specifier === './ConversationExport') return class { export(_event, input) { return { ok: true, input }; } };
      if (specifier === './ImportService') return FakeImports;
      if (specifier === './PiCompressor') return FakePiCompressor;
      if (specifier === './HubService') return class {};
      if (specifier === './DeviceLinkService') return class { setMemberOffer() {} };
      if (specifier === './MemberOfferService') return class {};
      if (specifier === './MemberKeyStore') return class {};
      if (specifier === './MemberDeviceSync') return class {};
      if (specifier === './KimiCuInstaller') return FakeKimiCuInstaller;
      if (specifier === './ProfileService') return FakeProfile;
      if (specifier === './PhoneServe') return class { status() {} enable() {} syncForLaunch() {} };
      if (specifier === './RemotePhoneDoor') return class {
        changed() {} remove() {}
        get(id) { return { state: 'none', url: null, message: id }; }
        open(id) { return { state: 'ready', url: 'https://example:4000', message: id }; }
      };
      if (specifier === './findOpenPort') return () => {};
      if (specifier === './TailscalePeers') return class { list() { return { state: 'ok', peers: [] }; } };
      if (specifier === './ServerProcess') return FakeServer;
      if (specifier === './TerminalService') return FakeTerminals;
      if (specifier === './buildMenu') return fakeBuildMenu;
      if (specifier === './prepareUserDataDirectory') return () => {};
      if (specifier === '../../kit/import/buildCompressPrompt') return () => 'prompt';
      if (specifier === './browserIpc') return (ipc, browser) => {
        for (const channel of ['browser:get-state', 'browser:show', 'browser:hide', 'browser:set-bounds', 'browser:capture-preview', 'browser:navigate', 'browser:back', 'browser:reload', 'browser:stop']) {
          ipc.handle(channel, () => ({ ok: true, state: browser.getState?.() }));
        }
      };
      throw new Error(`unexpected import ${specifier}`);
    },
  };
  vm.runInNewContext(source, context);
  await ready();

  electron.dialog.showOpenDialog = async (window, options) => {
    assert.equal(window, mainWindow);
    assert.equal(options.title, '选择项目文件夹');
    return { canceled: false, filePaths: ['/fixture/project'] };
  };
  assert.equal((await handlers.get('project:pick-directory')()).value, '/fixture/project');
  electron.dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  assert.equal((await handlers.get('project:pick-directory')()).value, null);
  electron.dialog.showOpenDialog = async () => { throw new Error('fixture failure'); };
  const pickFailure = await handlers.get('project:pick-directory')();
  assert.equal(pickFailure.ok, false);
  assert.equal(pickFailure.error.code, 'directory_unavailable');
  assert.equal((await handlers.get('conversation:export')('event', { kind: 'workspace', workspaceId: 'desk' })).input.workspaceId, 'desk');
  assert.equal(serviceOptions.dialog, electron.dialog);
  assert.equal(deviceRegistryOptions.file, path.join('/userData', 'devices.json'));
  assert.equal(deviceServiceOptions.server instanceof FakeServer, true);
  assert.equal(backendInstallerOptions.appVersion, require('../package.json').version);
  const byteProgress = { deviceId: 'remote', step: 'send', bytes: 12, total: 20 };
  const sent = profileEvents.length;
  backendInstallerOptions.onProgress(byteProgress);
  assert.deepEqual(profileEvents.splice(sent), [['devices:install-progress', byteProgress]]);
  assert.equal(deviceLoginLinkOptions.devices instanceof FakeDevices, true);
  assert.equal(deviceLoginLinkOptions.shell, electron.shell);
  await deviceServiceOptions.restartLocal();
  assert.equal(restartCalls, 1);
  assert.equal(serviceOptions.homeDir, '/home');
  assert.equal(compressorOptions.cwd, path.join('/userData', 'compress-cwd'));
  assert.equal(compressorOptions.locator instanceof FakeLocator, true);
  assert.equal(serviceOptions.piCompressor instanceof FakePiCompressor, true);
  assert.equal(typeof piCompressorOptions.buildPrompt, 'function');
  for (const id of [undefined, null, '', ' ']) {
    const result = await handlers.get('connection')(null, id);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'unknown_device');
  }
  assert.equal((await handlers.get('connection')(null, 'local')).ok, true);
  assert.equal((await handlers.get('connection')(null, 'remote')).ok, true);
  assert.deepEqual((await handlers.get('devices:restart-backend')('event', 'remote')).value, [
    'restart-backend', 'event', 'remote',
  ]);
  assert.deepEqual((await handlers.get('devices:backend-tail')('event', 'remote')).value, [
    'backend-tail', 'event', 'remote',
  ]);
  assert.equal((await handlers.get('phone-door:get')('event', 'remote')).message, 'remote');
  assert.equal((await handlers.get('phone-door:open')('event', 'remote')).state, 'ready');
  assert.deepEqual([...handlers.keys()], [
    'app-update:get', 'app-update:check',
    'connection', 'tailscale:peers', 'devices:list', 'devices:add', 'devices:rename', 'devices:remove',
    'devices:set-enabled', 'devices:retry', 'devices:restart-backend', 'devices:backend-tail',
    'devices:install-backend', 'devices:upgrade-backend', 'devices:magpie-available', 'phone-door:get', 'phone-door:open', 'app-login-item:get', 'app-login-item:set', 'hub:get', 'hub:set', 'hub:retry',
    'device-link:create-code', 'device-link:cancel-member',
    'device-link:status', 'device-link:join', 'device-link:retry', 'device-link:leave',
    'conversation:export', 'import:pick-files', 'import:list-web', 'import:list-cli',
    'import:plan', 'import:conversation', 'import:cancel-compression',
    'login:open-device-link', 'mcp:open-authorization', 'app:focus-main-window', 'login:pick-directory', 'project:pick-directory',
    'avatar:convert-image', 'profile:get', 'profile:set-name', 'profile:set-avatar', 'profile:clear-avatar',
    'profile:get-sidebar', 'profile:set-sidebar-name', 'profile:set-sidebar-avatar', 'profile:clear-sidebar-avatar', 'profile:set-sync',
    'call:start', 'call:get', 'call:show', 'call:info', 'call:devices', 'call:connection', 'call:report', 'call:avatar',
    'call:minimize', 'call:end', 'call:pick-background', 'call:microphone', 'call:open-microphone-settings', 'call:open-voice-settings',
    'phone-serve:status', 'phone-serve:enable',
    'kimi-cu:install', 'browser:get-state', 'browser:show', 'browser:hide',
    'browser:set-bounds', 'browser:capture-preview', 'browser:navigate', 'browser:back', 'browser:reload', 'browser:stop',
    'browser:popout-state', 'browser:popout-recall', 'browser:popout-returned', 'browser:popout-focus',
    'terminal:open', 'terminal:write', 'terminal:resize', 'terminal:close',
  ]);
  handlers.get('profile:get')(); handlers.get('profile:get-sidebar')();
  assert.equal(profileEvents.length, 0);
  for (const [channel, value] of [['profile:set-name', 'Name'], ['profile:set-avatar', []], ['profile:clear-avatar'], ['profile:set-sidebar-name', 'Desk'], ['profile:set-sidebar-avatar', []], ['profile:clear-sidebar-avatar'], ['profile:set-sync', false]]) {
    const count = profileEvents.length; handlers.get(channel)(null, value);
    assert.equal(profileEvents.length, count + 1, channel);
    assert.deepEqual(profileEvents.at(-1), ['profile:changed']);
  }
  const eventCount = profileEvents.length;
  assert.equal(handlers.get('profile:set-sidebar-name')(null, '').ok, false);
  assert.equal(profileEvents.length, eventCount, 'failed writes must not emit profile changes');
  assert.deepEqual(handlers.get('app-update:get')(), { supported: false, state: 'idle', version: null, error: null });
  assert.deepEqual(await handlers.get('app-update:check')(), { supported: false, state: 'idle', version: null, error: null });
  assert.deepEqual(handlers.get('import:list-cli')(null, 'claude-code', 'architect', 10), [
    'cli', 'claude-code', 'architect', 10,
  ]);
  assert.deepEqual((await handlers.get('login:open-device-link')('event', 'remote', 'https://x.test')).value, [
    'open-device-login-link', 'event', 'remote', 'https://x.test',
  ]);
  assert.deepEqual((await handlers.get('mcp:open-authorization')('event', 'notion', 'https://x.test')).value, [
    'open-mcp-authorization', 'event', 'notion', 'https://x.test',
  ]);
  assert.equal(handlers.get('app:focus-main-window')('event', 'ignored'), undefined);  assert.deepEqual(focusCalls, process.platform === 'darwin'
    ? ['restore', 'app.show', 'window.show', 'app.focus', 'window.focus']
    : ['restore', 'window.show', 'app.focus', 'window.focus']);
  assert.deepEqual(appFocusOptions, [{ steal: true }]);
  destroyed = true;
  focusCalls.length = 0;
  appFocusOptions.length = 0;
  assert.doesNotThrow(() => handlers.get('app:focus-main-window')());
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(appFocusOptions, []);
  assert.equal(reopenCalls, 1);
  const bytes = new Uint8Array([1, 2]);
  assert.deepEqual(handlers.get('avatar:convert-image')(null, bytes, 2048), { ok: true, value: [bytes, 2048] });
  assert.equal(handlers.get('import:cancel-compression')(), true);
  assert.equal(handlers.get('kimi-cu:install')(), 'install-kimi-cu');
});
