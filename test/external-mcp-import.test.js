'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExternalMcpStore = require('../src/lib/ExternalMcpStore');
const { importClaudeCodeMcp } = require('../src/lib/external-mcp-import');
const { fixture, call, TOKEN } = require('./fixtures/external-mcp-harness.cjs');
const { skipOnWindows } = require('./posix-only');

const KEY_A = ['sk', 'import', 'aaaa0123456789'].join('-');
const KEY_B = ['sk', 'import', 'bbbb0123456789'].join('-');
const NO_KIMI = { matches: () => false };

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function scene(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeHome = path.join(root, 'claude');
  fs.mkdirSync(claudeHome);
  const store = new ExternalMcpStore({ file: path.join(root, 'data', 'external-mcp.json') });
  const window = (id, workspace, extra = {}) => {
    const workDir = path.join(root, 'work', workspace);
    fs.mkdirSync(workDir, { recursive: true });
    return { id, transport: 'local', runner: 'claude', workspace, workDir, claudeHome,
      claudeHomeExplicit: true, kimiCu: false, ...extra };
  };
  const user = servers => writeJson(path.join(claudeHome, '.claude.json'), { mcpServers: servers });
  const project = (workspace, servers) => writeJson(path.join(root, 'work', workspace, '.mcp.json'), { mcpServers: servers });
  const run = (windows, kimiCu = NO_KIMI) => {
    const lines = [];
    const result = importClaudeCodeMcp({ store, windows, kimiCu, say: (level, text) => lines.push({ level, text }) });
    return { result, lines, text: lines.map(line => line.text).join('\n') };
  };
  const byName = () => Object.fromEntries(store.read().entries.map(entry => [entry.name, entry]));
  return { root, claudeHome, store, window, user, project, run, byName };
}

const commandA = { command: '/opt/tools/a-server', args: ['--stdio'], env: { A_KEY: KEY_A } };
const urlB = { type: 'http', url: 'https://mcp.example.test/b', headers: { Authorization: `Bearer ${KEY_B}` } };

test('导入：Claude 窗口（没写 localMcp）带的用户配置 a、.mcp.json b 都进清单只勾它的工作区；localMcp:false 的 pi 窗口不算；key 只在私有文件里', async t => {
  const lines = [];
  const h = await fixture(t, {
    workspaces: ['desk', 'side'],
    logbook: { append: line => lines.push(line) },
    windows: root => {
      const claudeHome = path.join(root, 'claude-w');
      writeJson(path.join(claudeHome, '.claude.json'), { mcpServers: { a: commandA } });
      const w1 = path.join(root, 'w1');
      writeJson(path.join(w1, '.mcp.json'), { mcpServers: { b: urlB } });
      fs.mkdirSync(path.join(root, 'w2'));
      return [
        { id: 'w1', transport: 'local', runner: 'claude', workspace: 'desk', workDir: w1, claudeHome, claudeHomeExplicit: true },
        { id: 'w2', transport: 'local', runner: 'pi', workspace: 'side', workDir: path.join(root, 'w2'), claudeHome,
          claudeHomeExplicit: true, localMcp: false },
      ];
    },
  });
  const entries = Object.fromEntries(h.store.read().entries.map(entry => [entry.name, entry]));
  assert.deepEqual(Object.keys(entries).sort(), ['a', 'b']);
  assert.deepEqual(entries.a.workspaceIds, ['desk']);
  assert.deepEqual(entries.b.workspaceIds, ['desk']);
  assert.deepEqual({ type: entries.a.type, command: entries.a.command, args: entries.a.args, env: entries.a.env },
    { type: 'command', ...commandA });
  assert.deepEqual({ type: entries.b.type, url: entries.b.url, headers: entries.b.headers },
    { type: 'url', url: urlB.url, headers: urlB.headers });
  assert.equal(entries.a.enabled, true);
  assert.deepEqual(h.store.read().claudeCodeImport, { count: 2, seen: false });
  const file = path.join(h.root, 'external-mcp.json');
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.includes(KEY_A) && raw.includes(KEY_B), 'key 落在清单私有文件里');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const listed = await call(h, 'GET', '/api/mcp/external');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.imported, { count: 2 });
  for (const key of [KEY_A, KEY_B]) {
    assert.equal(listed.text.includes(key), false, 'GET 回话不带 key');
    assert.equal(JSON.stringify(lines).includes(key), false, '日志不带 key');
  }
  assert.ok(lines.some(line => line.kind === 'external-mcp' && line.text.includes('导进 2 个')));
});

test('导入：pi 窗口没写 localMcp、收着的副窗也算来源；Kiro、远处窗口不算，它们的工作区不勾', t => {
  const s = scene(t);
  s.user({ a: commandA });
  s.project('desk', { b: urlB });
  const windows = [
    s.window('w1', 'desk'),
    s.window('w2', 'side', { runner: 'pi' }),
    s.window('w3', 'zeta', { runner: 'pi', side: { branch: 'b', parentThread: 'p', collected: true } }),
    s.window('k1', 'kiro', { runner: 'acp' }),
    s.window('r1', 'remote', { transport: 'remote' }),
    s.window('p0', 'nohome', { runner: 'pi', claudeHome: '' }),
  ];
  const { result } = s.run(windows);
  assert.deepEqual(result, { count: 2 });
  const entries = s.byName();
  assert.deepEqual(entries.a.workspaceIds, ['desk', 'side', 'zeta']);
  assert.deepEqual(entries.b.workspaceIds, ['desk']);
  assert.equal(entries.a.workspaceIds.includes('nohome'), false, 'claudeHome 空着的窗口不读用户配置');
});

test('导入：一扇窗口里用户配置、.mcp.json、用户配置里这个工作区那项，后者盖前者；写明 type stdio 也是命令型', t => {
  const s = scene(t);
  const w1 = s.window('w1', 'desk');
  writeJson(path.join(s.claudeHome, '.claude.json'), {
    mcpServers: { x: { command: '/opt/user-x' }, y: { command: '/opt/user-y' }, z: { command: '/opt/user-z' } },
    projects: { [fs.realpathSync(w1.workDir)]: { mcpServers: { z: { type: 'stdio', command: '/opt/local-z' } } } },
  });
  s.project('desk', { y: { command: '/opt/project-y' }, z: { command: '/opt/project-z' } });
  assert.deepEqual(s.run([w1]).result, { count: 3 });
  assert.deepEqual(s.store.read().entries.map(({ name, type, command }) => [name, type, command]), [
    ['x', 'command', '/opt/user-x'], ['y', 'command', '/opt/project-y'], ['z', 'command', '/opt/local-z'],
  ]);
});

test('导入：一份配置没权限读，跳过那份、日志只带错误码，别的照导、记号落盘', { skip: skipOnWindows('chmod 000 在 Windows 上挡不住读') }, t => {
  const s = scene(t);
  s.user({ a: commandA });
  s.project('desk', { b: urlB });
  fs.chmodSync(path.join(s.root, 'work', 'desk', '.mcp.json'), 0o000);
  const { result, text } = s.run([s.window('w1', 'desk')]);
  assert.deepEqual(result, { count: 1 });
  assert.deepEqual(Object.keys(s.byName()), ['a']);
  assert.match(text, /\.mcp\.json（EACCES），跳过这一份/);
  assert.equal(text.includes(KEY_B), false);
  assert.deepEqual(s.store.read().claudeCodeImport, { count: 1, seen: false });
});

test('导入：同名同定义并成一项勾两个工作区；同名不同定义第二个起 -2；同一份输入导两次结果一样', t => {
  const outcomes = [];
  for (let round = 0; round < 2; round += 1) {
    const s = scene(t);
    s.project('one', { same: { command: '/opt/same' }, diff: { command: '/opt/diff-one' } });
    s.project('two', { same: { command: '/opt/same' }, diff: { command: '/opt/diff-two' } });
    s.project('three', { diff: { command: '/opt/diff-two' } });
    const { result } = s.run([s.window('z', 'two'), s.window('y', 'three'), s.window('x', 'one')]);
    assert.deepEqual(result, { count: 3 });
    outcomes.push(s.store.read().entries.map(({ name, workspaceIds, command }) => ({ name, workspaceIds, command })));
  }
  assert.deepEqual(outcomes[0], [
    { name: 'same', workspaceIds: ['one', 'two'], command: '/opt/same' },
    { name: 'diff', workspaceIds: ['one'], command: '/opt/diff-one' },
    { name: 'diff-2', workspaceIds: ['three', 'two'], command: '/opt/diff-two' },
  ]);
  assert.deepEqual(outcomes[1], outcomes[0]);
});

test('导入：派生名超 32 个字截前面，派生名撞了接着往后数', t => {
  const s = scene(t);
  const long = 'x'.repeat(32);
  s.project('one', { [long]: { command: '/opt/one' }, dup: { command: '/opt/one' } });
  s.project('two', { [long]: { command: '/opt/two' }, 'dup-2': { command: '/opt/two' }, dup: { command: '/opt/two' } });
  s.run([s.window('a', 'one'), s.window('b', 'two')]);
  const names = s.store.read().entries.map(entry => entry.name);
  assert.deepEqual(names, [long, 'dup', `${'x'.repeat(30)}-2`, 'dup-2', 'dup-3']);
});

test('导入：撞清单里已有的名字，清单那项一字不变、这个不导、不算个数', t => {
  const s = scene(t);
  s.store.update(() => [{ id: 'kept', name: 'A', enabled: false, workspaceIds: ['other'], type: 'command',
    command: '/opt/kept', args: [], env: {}, url: '', headers: {} }]);
  const before = s.store.read().entries[0];
  s.user({ a: commandA, fresh: { command: '/opt/fresh' } });
  const { result, text } = s.run([s.window('w1', 'desk')]);
  assert.deepEqual(result, { count: 1 });
  assert.deepEqual(s.store.read().entries[0], before);
  assert.deepEqual(s.store.read().entries.map(entry => entry.name), ['A', 'fresh']);
  assert.match(text, /跳过 "a"：清单里已经有同名的一项/);
  assert.equal(text.includes(KEY_A), false);
});

test('导入：kimi-cu（按名字、按命令）、mousecrew 开头、type ws、外网 http、坏名字、没命令、环境变量名或请求头名不合法都跳过，日志一项一行不带值', t => {
  const s = scene(t);
  const secret = ['sk', 'skip', 'cccc0123456789'].join('-');
  s.user({
    'kimi-cu': { command: '/opt/anything', env: { K: secret } },
    desktop: { command: '/Applications/KimiCU.app/kimi-cu', args: ['mcp'], env: { K: secret } },
    mousecrew_x: { command: '/opt/x', env: { K: secret } },
    socket: { type: 'ws', url: `wss://example.test/${secret}` },
    plain: { type: 'http', url: `http://example.com/${secret}`, headers: { H: secret } },
    'bad name': { command: '/opt/bad', env: { K: secret } },
    nocmd: { args: ['--stdio'], env: { K: secret } },
    badenv: { command: '/opt/bad-env', env: { 'BAD NAME': secret } },
    badheader: { type: 'sse', url: 'https://mcp.example.test/h', headers: { 'bad header': secret } },
  });
  const kimiCu = { matches: command => command === '/Applications/KimiCU.app/kimi-cu' };
  const { result, lines, text } = s.run([s.window('w1', 'desk')], kimiCu);
  assert.deepEqual(result, { count: 0 });
  assert.deepEqual(s.store.read().entries, []);
  assert.deepEqual(s.store.read().claudeCodeImport, { count: 0, seen: false });
  for (const name of ['kimi-cu', 'desktop', 'mousecrew_x', 'socket', 'plain', 'bad name', 'nocmd', 'badenv', 'badheader']) {
    assert.equal(lines.filter(line => line.text.includes(`跳过 "${name}"`)).length, 1, name);
  }
  assert.match(text, /跳过 "nocmd"：没有启动命令/);
  assert.match(text, /跳过 "badenv"：环境变量名字不合法/);
  assert.match(text, /跳过 "badheader"：请求头名字不合法/);
  assert.equal(text.includes(secret), false, '跳过的日志不带值');
});

test('导入：命令展开以后是空的（${X:-}、窗口环境里是空串、只剩空格）只跳那一项，别的照导、记号落盘', t => {
  const s = scene(t);
  s.user({
    good: { command: '/opt/good' },
    blank: { command: '${MCP_IMPORT_UNSET:-}' },
    empty: { command: '${MCP_IMPORT_EMPTY}' },
    spaces: { command: '  ${MCP_IMPORT_UNSET:-}  ' },
  });
  const windows = [s.window('w1', 'desk', { env: { MCP_IMPORT_EMPTY: '' } })];
  const { result, lines } = s.run(windows);
  assert.deepEqual(result, { count: 1 });
  assert.deepEqual(s.store.read().entries.map(entry => entry.name), ['good']);
  assert.deepEqual(s.store.read().claudeCodeImport, { count: 1, seen: false });
  for (const name of ['blank', 'empty', 'spaces']) {
    assert.equal(lines.filter(line => line.text === `从 Claude Code 导入 MCP 时跳过 "${name}"：没有启动命令`).length, 1, name);
  }
  assert.equal(s.run(windows).result, null, '记号落了，第二次不再导');
});

test('导入：只有存进清单时才会被拒的项（参数带空字符）跳过那一项、说清原因，不拖垮整批', t => {
  const s = scene(t);
  s.user({ good: { command: '/opt/good' }, nul: { command: '/opt/nul', args: ['a\u0000b'] } });
  const { result, lines } = s.run([s.window('w1', 'desk')]);
  assert.deepEqual(result, { count: 1 });
  assert.deepEqual(s.store.read().entries.map(entry => entry.name), ['good']);
  assert.deepEqual(s.store.read().claudeCodeImport, { count: 1, seen: false });
  assert.equal(lines.filter(line => line.text === '从 Claude Code 导入 MCP 时跳过 "nul"：参数不是字符串列表，或带空字符').length, 1);
});

test('导入：Claude Code 里关掉的不导——工作区停用的三种来源都算，拒用的 .mcp.json 项四份名单都认（单个字符串也认），被工作区那一项盖掉的不算拒用；pi 窗口一样', t => {
  const s = scene(t);
  const window = s.window('w1', 'desk', { runner: 'pi' });
  writeJson(path.join(s.claudeHome, '.claude.json'), {
    mcpServers: { offuser: { command: '/opt/offuser' }, keepuser: { command: '/opt/keepuser' } },
    projects: { [fs.realpathSync(window.workDir)]: {
      mcpServers: { offlocal: { command: '/opt/offlocal' }, overridden: { command: '/opt/local-wins' } },
      disabledMcpServers: ['offuser', 'offlocal', 'offproj'],
      disabledMcpjsonServers: ['legacy', 'overridden'],
    } },
  });
  s.project('desk', {
    offproj: { command: '/opt/offproj' },
    legacy: { command: '/opt/legacy' },
    inlocal: { command: '/opt/inlocal' },
    inshared: { command: '/opt/inshared' },
    inhome: { command: '/opt/inhome' },
    overridden: { command: '/opt/project' },
    fine: { command: '/opt/fine' },
  });
  writeJson(path.join(window.workDir, '.claude', 'settings.local.json'), { disabledMcpjsonServers: ['inlocal'] });
  writeJson(path.join(window.workDir, '.claude', 'settings.json'), { disabledMcpjsonServers: 'inshared' });
  writeJson(path.join(s.claudeHome, 'settings.json'), { disabledMcpjsonServers: ['inhome', 'keepuser'] });
  const { result, lines } = s.run([window]);
  assert.deepEqual(result, { count: 3 });
  assert.deepEqual(s.store.read().entries.map(entry => [entry.name, entry.command]),
    [['keepuser', '/opt/keepuser'], ['overridden', '/opt/local-wins'], ['fine', '/opt/fine']]);
  for (const name of ['offuser', 'offlocal', 'offproj']) {
    assert.equal(lines.filter(line => line.text === `从 Claude Code 导入 MCP 时跳过 "${name}"：Claude Code 里这个工作区停用了它`).length, 1, name);
  }
  for (const name of ['legacy', 'inlocal', 'inshared', 'inhome']) {
    assert.equal(lines.filter(line => line.text === `从 Claude Code 导入 MCP 时跳过 "${name}"：Claude Code 里拒用了工作区 .mcp.json 里的它`).length, 1, name);
  }
});

test('导入：导进来的项、勾选、个数和记号同一次写进清单文件', t => {
  const s = scene(t);
  s.user({ a: commandA, b: { command: '/opt/b' } });
  const writes = [];
  const write = s.store.write.bind(s.store);
  s.store.write = (entries, claudeCodeImport) => {
    writes.push({ names: entries.map(entry => entry.name), workspaceIds: entries.map(entry => entry.workspaceIds), claudeCodeImport });
    return write(entries, claudeCodeImport);
  };
  s.run([s.window('w1', 'desk')]);
  assert.deepEqual(writes, [{ names: ['a', 'b'], workspaceIds: [['desk'], ['desk']], claudeCodeImport: { count: 2, seen: false } }]);
});

test('导入：${变量} 用窗口子进程环境展开（命令、参数、环境变量、网址、请求头；sse 当网址型），有默认用默认，展开不了原样存、日志只带变量名', t => {
  const s = scene(t);
  const token = ['tok', 'expanded', '0123456789'].join('-');
  s.user({
    e: {
      command: '${MCP_IMPORT_BIN:-/opt/default-bin}',
      args: ['--token=${MCP_IMPORT_TOKEN}'],
      env: { AUTH: 'Bearer ${MCP_IMPORT_TOKEN}', LEFT: '${MCP_IMPORT_MISSING}' },
    },
    s: { type: 'sse', url: 'https://${MCP_IMPORT_HOST:-mcp.example.test}/s', headers: { Authorization: 'Bearer ${MCP_IMPORT_TOKEN}' } },
  });
  const { text } = s.run([s.window('w1', 'desk', { env: { MCP_IMPORT_TOKEN: token } })]);
  const entry = s.byName().e;
  assert.equal(entry.command, '/opt/default-bin');
  assert.deepEqual(entry.args, [`--token=${token}`]);
  assert.deepEqual(entry.env, { AUTH: `Bearer ${token}`, LEFT: '${MCP_IMPORT_MISSING}' });
  const sse = s.byName().s;
  assert.deepEqual({ type: sse.type, url: sse.url, headers: sse.headers },
    { type: 'url', url: 'https://mcp.example.test/s', headers: { Authorization: `Bearer ${token}` } });
  assert.match(text, /"e" 里 \$\{MCP_IMPORT_MISSING\} 没有值，照原样存/);
  assert.equal(text.includes(token), false);
});

test('导入：有记号就不读 Claude Code 配置——配置读不了也不报，清单不变', { skip: skipOnWindows('chmod 000 在 Windows 上挡不住读') }, t => {
  const s = scene(t);
  s.user({ a: commandA });
  assert.deepEqual(s.run([s.window('w1', 'desk')]).result, { count: 1 });
  const before = fs.readFileSync(s.store.file, 'utf8');
  const config = path.join(s.claudeHome, '.claude.json');
  fs.writeFileSync(config, '{broken');
  fs.chmodSync(config, 0o000);
  const { result, lines } = s.run([s.window('w1', 'desk'), s.window('w2', 'other')]);
  assert.equal(result, null);
  assert.deepEqual(lines, []);
  assert.equal(fs.readFileSync(s.store.file, 'utf8'), before);
});

test('导入：清单文件权限松了不导、不写记号，修好再起就导', { skip: skipOnWindows('Windows 的私有文件看 ACL，不看 mode') }, t => {
  const s = scene(t);
  s.store.write([]);
  fs.chmodSync(s.store.file, 0o644);
  s.user({ a: commandA });
  const first = s.run([s.window('w1', 'desk')]);
  assert.equal(first.result, null);
  assert.match(first.text, /清单文件读不了：这次不从 Claude Code 导入/);
  fs.chmodSync(s.store.file, 0o600);
  assert.equal(s.store.read().claudeCodeImport, null);
  assert.deepEqual(s.run([s.window('w1', 'desk')]).result, { count: 1 });
});

test('导入：一份配置坏 JSON 跳过那份、别的照导、记号落盘，日志不带原文', t => {
  const s = scene(t);
  const secret = ['sk', 'broken', 'dddd0123456789'].join('-');
  fs.writeFileSync(path.join(s.claudeHome, '.claude.json'), `{"mcpServers": {"x": {"env": {"K": "${secret}"`);
  s.project('desk', { b: urlB });
  const { result, text } = s.run([s.window('w1', 'desk')]);
  assert.deepEqual(result, { count: 1 });
  assert.deepEqual(Object.keys(s.byName()), ['b']);
  assert.deepEqual(s.store.read().claudeCodeImport, { count: 1, seen: false });
  assert.match(text, /\.claude\.json（JSON 格式不对），跳过这一份/);
  assert.equal(text.includes(secret), false);
});

test('导入：原子写之前抛，下次起后台重导一次、不重复', t => {
  const s = scene(t);
  s.user({ a: commandA });
  s.project('desk', { b: urlB });
  const write = s.store.write;
  s.store.write = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  const failed = s.run([s.window('w1', 'desk')]);
  assert.equal(failed.result, null);
  assert.match(failed.text, /没成（ENOSPC）/);
  s.store.write = write;
  assert.deepEqual(s.store.read(), { entries: [], claudeCodeImport: null, error: null });
  assert.deepEqual(s.run([s.window('w1', 'desk')]).result, { count: 2 });
  assert.equal(s.run([s.window('w1', 'desk')]).result, null);
  assert.deepEqual(s.store.read().entries.map(entry => entry.name), ['a', 'b']);
});

test('导入：清单装满后剩下的跳过、不算个数', t => {
  const s = scene(t);
  s.store.update(() => Array.from({ length: ExternalMcpStore.MAX_ENTRIES - 1 }, (_, index) => ({
    id: `e${index}`, name: `e${index}`, enabled: true, workspaceIds: [], type: 'command',
    command: '/opt/e', args: [], env: {}, url: '', headers: {},
  })));
  s.user({ a: commandA, b: { command: '/opt/b' } });
  const { result, text } = s.run([s.window('w1', 'desk')]);
  assert.deepEqual(result, { count: 1 });
  assert.equal(s.store.read().entries.length, ExternalMcpStore.MAX_ENTRIES);
  assert.match(text, /跳过 "b"：清单满了/);
});

async function importedHarness(t) {
  return fixture(t, {
    windows: root => {
      const claudeHome = path.join(root, 'claude-w');
      writeJson(path.join(claudeHome, '.claude.json'), { mcpServers: { a: commandA } });
      fs.mkdirSync(path.join(root, 'w1'));
      return [{ id: 'w1', transport: 'local', runner: 'claude', workspace: 'desk', workDir: path.join(root, 'w1'),
        claudeHome, claudeHomeExplicit: true }];
    },
  });
}

test('导入提示：导进来 N>0 时 GET 带 imported，标看过以后没有，再标照回 ok', async t => {
  const h = await importedHarness(t);
  assert.deepEqual((await call(h, 'GET', '/api/mcp/external')).json.imported, { count: 1 });
  const seen = await call(h, 'POST', '/api/mcp/external/import-notice/seen');
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.json, { ok: true });
  assert.equal((await call(h, 'GET', '/api/mcp/external')).json.imported, undefined);
  assert.deepEqual(h.store.read().claudeCodeImport, { count: 1, seen: true });
  const again = await call(h, 'POST', '/api/mcp/external/import-notice/seen');
  assert.deepEqual([again.status, again.json], [200, { ok: true }]);
});

test('导入提示：导了 0 个 GET 不带 imported，标看过照回 ok', async t => {
  const h = await fixture(t);
  assert.deepEqual(h.store.read().claudeCodeImport, { count: 0, seen: false });
  assert.equal((await call(h, 'GET', '/api/mcp/external')).json.imported, undefined);
  const seen = await call(h, 'POST', '/api/mcp/external/import-notice/seen');
  assert.deepEqual([seen.status, seen.json], [200, { ok: true }]);
});

test('导入提示：小机令牌、设备钥匙、看看钥匙、手机钥匙、连机钥匙都标不了看过', async t => {
  const h = await importedHarness(t);
  for (const token of [h.token, 'device-key', 'view-key', 'phone-key', 'linked-key']) {
    const refused = await call(h, 'POST', '/api/mcp/external/import-notice/seen', undefined, token);
    assert.equal(refused.status, 403, token);
  }
  assert.deepEqual(h.store.read().claudeCodeImport, { count: 1, seen: false });
  assert.equal((await call(h, 'POST', '/api/mcp/external/import-notice/seen', undefined, TOKEN)).status, 200);
});

test('导入提示：清单文件读不过时标看过回 409', { skip: skipOnWindows('Windows 的私有文件看 ACL，不看 mode') }, async t => {
  const h = await importedHarness(t);
  fs.chmodSync(h.store.file, 0o644);
  const refused = await call(h, 'POST', '/api/mcp/external/import-notice/seen');
  assert.deepEqual([refused.status, refused.json], [409, { error: 'external_mcp_file_unsafe' }]);
});

test('导入以后在设置里加、改、删，记号都留着，再起后台不会重导', async t => {
  const h = await importedHarness(t);
  const added = await call(h, 'POST', '/api/mcp/external', { name: 'later', type: 'command', command: '/opt/later', workspaceId: 'desk' });
  assert.equal(added.status, 200, added.text);
  const imported = h.store.read().entries.find(entry => entry.name === 'a');
  assert.equal((await call(h, 'PUT', `/api/mcp/external/${imported.id}/enabled`, { enabled: false })).status, 200);
  assert.equal((await call(h, 'DELETE', `/api/mcp/external/${imported.id}`)).status, 200);
  assert.deepEqual(h.store.read().claudeCodeImport, { count: 1, seen: false });
  const again = importClaudeCodeMcp({ store: h.store, windows: [{ ...h.cfg, id: 'w9', localMcp: true }], kimiCu: NO_KIMI });
  assert.equal(again, null);
  assert.deepEqual(h.store.read().entries.map(entry => entry.name), ['later']);
});
