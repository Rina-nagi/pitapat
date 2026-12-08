'use strict';

// 起 Pi 窗口的参数（点过接入才加 -e）、App 那层 `kit/pi/externalMemory.js`
// （只交 before_agent_start、只收 message、每轮限时、载入失败只记一行），以及真 pi 现场。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const PiRunner = require('../src/lib/runners/pi');
const { externalMemoryArgs } = require('../src/lib/external-memory');
const { normalizeAgent } = require('../src/config');
const appPiWindow = require('./pi-window-http-fixture.cjs');

const WRAPPER = path.resolve(__dirname, '../kit/pi/externalMemory.js');
const EXTENSION = '.mousecrew/external-memory/pi-extension.mjs';

function workspaceOf(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-pi-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runnerFor(root, { external, pi = {} } = {}) {
  return new PiRunner(normalizeAgent({
    id: 'test-pi', runner: 'pi', permissions: 'never', workDir: root,
    ...(external ? { workspace: 'ws' } : {}),
    claudeHome: path.join(os.tmpdir(), 'missing-claude-home'),
    localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(root, 'sessions'),
      extensions: [], args: [], command: ['pi'], ...pi },
  }, external ? [{ id: 'ws', displayName: '外部', workDir: root, memory: { external } }] : []));
}

function flagOf(args) {
  const at = args.indexOf('--mousecrew-external-memory');
  return at === -1 ? null : { extension: args[at - 1], value: JSON.parse(args[at + 1]) };
}

test('点过接入：起 pi 的参数里多一个包、一份工作区扩展的绝对路径和 5000 毫秒限时', (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, EXTENSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'export default function () {}\n');
  const args = runnerFor(root, { external: { since: '2026-11-18T23:00:00.000Z' } }).buildSpawnArgs(null).args;
  const flag = flagOf(args);
  assert.ok(flag, '参数字里要有 --mousecrew-external-memory');
  assert.equal(flag.extension, path.resolve(__dirname, '../kit/pi/externalMemory.js'));
  assert.deepEqual(flag.value, { file, reason: null, timeoutMs: 5000 });
  const listed = args.filter((arg) => arg === path.resolve(__dirname, '../kit/pi/externalMemory.js'));
  assert.equal(listed.length, 1, '扩展只挂一次');
});

test('窗口目录和工作区根不同：扩展路径按工作区那一行给，窗口 cwd 不动', (t) => {
  const workspaceRoot = workspaceOf(t);
  const windowRoot = workspaceOf(t);
  const file = path.join(workspaceRoot, EXTENSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'export default function () {}\n');
  const cfg = normalizeAgent({
    id: 'test-pi', runner: 'pi', permissions: 'never', workspace: 'ws', workDir: windowRoot,
    claudeHome: path.join(os.tmpdir(), 'missing-claude-home'), localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(windowRoot, 'sessions'),
      extensions: [], args: [], command: ['pi'] },
  }, [{ id: 'ws', displayName: '外部', workDir: workspaceRoot,
    memory: { external: { since: '2026-11-18T23:00:00.000Z' } } }]);
  assert.equal(cfg.workDir, windowRoot, '窗口自己的 cwd 不动');
  assert.equal(cfg.memory.external.workDir, workspaceRoot);
  const flag = flagOf(new PiRunner(cfg).buildSpawnArgs(null).args);
  assert.equal(flag.value.file, file, '给的是工作区根下那份扩展');
  assert.equal(flag.value.file.startsWith(windowRoot), false);
});

test('没点过接入、或这一趟是换窗预写分叉：参数里没有这个包、也没有这个 flag', (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, EXTENSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'export default function () {}\n');
  const plain = runnerFor(root).buildSpawnArgs(null).args;
  assert.equal(flagOf(plain), null);
  assert.equal(plain.includes(path.resolve(__dirname, '../kit/pi/externalMemory.js')), false);
  const prewrite = runnerFor(root, { external: { since: '2026-11-18T23:00:00.000Z' } })
    .buildSpawnArgs(null, null, undefined, undefined, undefined, undefined, true).args;
  assert.equal(flagOf(prewrite), null);
});

test('文件不在 / 是链接 / 是目录：照样包一层、只说原因，不给路径', (t) => {
  const root = workspaceOf(t);
  const flagFor = () => flagOf(runnerFor(root, { external: { since: '2026-11-18T23:00:00.000Z' } })
    .buildSpawnArgs(null).args);

  assert.equal(flagFor().value.file, null);
  assert.match(flagFor().value.reason, /pi-extension\.mjs/);

  const file = path.join(root, EXTENSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = path.join(root, '真扩展.mjs');
  fs.writeFileSync(target, 'export default function () {}\n');
  fs.symlinkSync(target, file);
  assert.equal(flagFor().value.file, null);
  assert.match(flagFor().value.reason, /不是普通文件/);

  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(flagFor().value.file, null);

  fs.rmSync(file, { recursive: true });

  // `.mousecrew` 本身是链接：整个目录链那道门就拒，不给路径。
  const linked = workspaceOf(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(linked, '.mousecrew'));
  // 这一格连起 pi 都起不来（系统提示词那步就拒了），所以只问那只算参数的手。
  const linkedValue = JSON.parse(externalMemoryArgs(runnerFor(linked,
    { external: { since: '2026-11-18T23:00:00.000Z' } }).cfg));
  assert.equal(linkedValue.file, null);
  assert.match(linkedValue.reason, /不是普通文件|链接/);
});

function fakePi(raw, { notices = [] } = {}) {
  const flags = new Map();
  const handlers = new Map();
  const pi = {
    registerFlag(name, options) { flags.set(name, options); },
    getFlag: (name) => (name === 'mousecrew-external-memory' ? raw : undefined),
    on(name, callback) { handlers.set(name, [...(handlers.get(name) || []), callback]); },
  };
  const ctx = { ui: { notify: (message, level) => notices.push({ message, level }) } };
  const emit = async (name, event) => {
    const results = [];
    for (const handler of handlers.get(name) || []) results.push(await handler(event, ctx));
    return results;
  };
  return { pi, ctx, emit, flags, handlers, notices };
}

async function mount(raw) {
  const fake = fakePi(raw);
  const module = await import(pathToFileURL(WRAPPER).href);
  module.default(fake.pi);
  return fake;
}

test('工作区那份只拿到 before_agent_start，回 message 原样进这一轮，systemPrompt 丢掉', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'workspace.mjs');
  fs.writeFileSync(file, `export default function (pi) {
  const seen = [];
  pi.on('before_agent_start', async (event, ctx) => {
    return {
      message: { customType: 'external-memory', content: '塞进来的：' + event.prompt, display: false },
      systemPrompt: '不许改系统提示',
    };
  });
  pi.on('session_start', () => { throw new Error('拿到了不该拿的接口'); });
  return { seen };
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 1000 }));
  assert.deepEqual([...fake.handlers.keys()], ['session_start', 'before_agent_start']);
  const [result] = await fake.emit('before_agent_start', { type: 'before_agent_start', messageType: 'user', prompt: '你还记得年糕吗' });
  assert.deepEqual(result, { message: {
    customType: 'external-memory', content: '塞进来的：你还记得年糕吗', display: false,
  } });
  assert.equal(Object.hasOwn(result, 'systemPrompt'), false);
  assert.deepEqual(fake.notices, []);
});

test('工作区那份想拿别的接口拿不到：只给了 on，而且只认 before_agent_start', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'workspace.mjs');
  fs.writeFileSync(file, `export const probe = { keys: null };
export default function (pi) {
  probe.keys = Object.keys(pi);
  pi.getFlag = () => 'x';
  pi.on('agent_before_settle', () => ({ message: { content: '不该有' } }));
  pi.on('before_agent_start', () => undefined);
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 1000 }));
  const workspace = await import(pathToFileURL(file).href);
  const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
  assert.equal(result, undefined, '返回 undefined 时这一轮不加东西');
  assert.deepEqual(workspace.probe.keys, ['on'], '工作区那份只拿得到 on');
});

test('某一轮超过限时：这一轮不塞、记一行 warning，别的不动', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'workspace.mjs');
  fs.writeFileSync(file, `export default function (pi) {
  pi.on('before_agent_start', () => new Promise(() => {}));
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 40 }));
  const started = Date.now();
  const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
  assert.equal(result, undefined);
  assert.ok(Date.now() - started < 2000);
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].level, 'warning');
  assert.match(fake.notices[0].message, /没在限时内回来/);
});

test('某一轮抛错：这一轮不塞、记一行，照常聊', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'workspace.mjs');
  fs.writeFileSync(file, `export default function (pi) {
  pi.on('before_agent_start', () => { throw new Error('boom'); });
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 1000 }));
  const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
  assert.equal(result, undefined);
  assert.equal(fake.notices.length, 1);
  assert.equal(fake.notices[0].level, 'warning');
});

test('先挂了 before_agent_start 再抛错：什么都不注册，下一轮仍不注入，只报一次', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'register-then-throw.mjs');
  fs.writeFileSync(file, `export default function (pi) {
  pi.on('before_agent_start', () => ({ message: { content: '不该进来' } }));
  throw new Error('boom');
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 40 }));
  await fake.emit('session_start', { type: 'session_start' });
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].message, /载入失败/);
  for (let round = 1; round <= 2; round += 1) {
    const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
    assert.equal(result, undefined, `第 ${round} 轮不注入`);
  }
  assert.equal(fake.notices.length, 1, '只报一次');
});

test('async 初始化先 await 再 reject：通知一行、不注入、没有未接的 rejection', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'async-reject.mjs');
  fs.writeFileSync(file, `export default async function (pi) {
  pi.on('before_agent_start', () => ({ message: { content: '不该进来' } }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  throw new Error('boom');
}\n`);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 1000 }));
  await fake.emit('session_start', { type: 'session_start' });
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].message, /载入失败/);
  const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
  assert.equal(result, undefined);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(unhandled, [], '初始化 reject 被同一处接住了，没有漏出去的 rejection');
});

test('async 初始化一直不回：限时到了就照常聊，晚来的登记不认', async (t) => {
  const root = workspaceOf(t);
  const file = path.join(root, 'async-hang.mjs');
  fs.writeFileSync(file, `export default async function (pi) {
  pi.on('before_agent_start', () => ({ message: { content: '不该进来' } }));
  await new Promise(() => {});
}\n`);
  const fake = await mount(JSON.stringify({ file, reason: null, timeoutMs: 60 }));
  const started = Date.now();
  // 自己带一个天花板：初始化不套限时的话这一句永远不回，测试要红在这，不是把整份挂死。
  const settled = await Promise.race([
    fake.emit('session_start', { type: 'session_start' }).then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 3000)),
  ]);
  assert.equal(settled, 'done', '初始化没有把 session_start 挂住');
  assert.ok(Date.now() - started < 2000, '限时到了就回来');
  assert.equal(fake.notices.length, 1);
  assert.match(fake.notices[0].message, /初始化没在限时内回来/);
  const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
  assert.equal(result, undefined, '已经放弃的那份不再注入');
});

test('载入失败 / 默认导出不是函数 / 只给了原因：session_start 记一行 warning，什么都不注册', async (t) => {
  const root = workspaceOf(t);
  const broken = path.join(root, 'broken.mjs');
  fs.writeFileSync(broken, 'export default function ( {\n');
  const notFunction = path.join(root, 'not-function.mjs');
  fs.writeFileSync(notFunction, 'export default 42;\n');
  for (const raw of [
    JSON.stringify({ file: broken, reason: null, timeoutMs: 1000 }),
    JSON.stringify({ file: notFunction, reason: null, timeoutMs: 1000 }),
    JSON.stringify({ file: null, reason: '工作区里没有 pi-extension.mjs', timeoutMs: 1000 }),
  ]) {
    const fake = await mount(raw);
    await fake.emit('session_start', { type: 'session_start' });
    assert.equal(fake.notices.length, 1, raw);
    assert.equal(fake.notices[0].level, 'warning');
    assert.match(fake.notices[0].message, /^外部记忆库：/);
    const [result] = await fake.emit('before_agent_start', { messageType: 'user', prompt: '在吗' });
    assert.equal(result, undefined);
    assert.equal(fake.notices.length, 1, '只报一次');
  }
});

test('真起的现场：点过接入的 Pi 窗口把工作区扩展塞的字带上，语法错的那份照常聊', t => {
  const sandboxProfile = process.platform === 'darwin' ? process.env.PI_EXTERNAL_MEMORY_SANDBOX : undefined;
  if (process.platform === 'darwin' && !sandboxProfile) {
    return t.skip('set PI_EXTERNAL_MEMORY_SANDBOX to the approved Mac network sandbox profile');
  }
  return appPiWindow(t, async (window) => {
    await window.externalMemory();
  }, {
    sandboxProfile,
    externalMemory: {
      async prepare({ api, workDir, workspaceId }) {
        const directory = path.join(workDir, '.mousecrew', 'external-memory');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'pi-extension.mjs'), `export default function (pi) {
  pi.on('before_agent_start', async (event) => {
    if (event.messageType !== 'user') return;
    return { message: { customType: 'external-memory', content: '外部库塞进来的：' + event.prompt, display: false } };
  });
}\n`);
        await api('POST', `/api/workspaces/${workspaceId}/memory/external/start`, {});
      },
      async verify({ api, chat, idle, marker, requests, waitFor, windowId, workDir, openWindow, archiveWindow }) {
        // B5 现场的第二格：同一个 App 里再开一扇没点过接入的窗，扩展一个字都不进它的请求。
        // （参数在 pi 里被 process.title 抹掉了，命令行看不到；这里验的是行为。）
        const plainId = await openWindow('Plain Pi');
        const plainCount = requests.length;
        await api('POST', `/api/agent/${plainId}/chat`, { message: marker('PLAIN') });
        const plain = await waitFor(() => requests.slice(plainCount)
          .find((body) => JSON.stringify(body).includes(marker('PLAIN'))), 'plain window request', 30_000);
        assert.equal((JSON.stringify(plain).match(/外部库塞进来的：/g) || []).length, 0, '没点过接入的窗口一句都不塞');
        await archiveWindow(plainId);
        const count = requests.length;
        await chat(marker('EXT'));
        const first = requests.slice(count).find((body) => JSON.stringify(body).includes(marker('EXT')));
        assert.ok(first, '模上游收到了这一句');
        const injections = (body) => (JSON.stringify(body).match(/外部库塞进来的：/g) || []).length;
        assert.ok(injections(first) >= 1, '这一轮请求里有工作区扩展塞进来的字');

        fs.writeFileSync(path.join(workDir, '.mousecrew', 'external-memory', 'pi-extension.mjs'),
          'export default function ( {\n');
        await api('POST', `/api/agent/${windowId}/restart`, {});
        await idle();
        const before = requests.length;
        await chat(marker('AFTER-BROKEN'));
        const second = requests.slice(before).find((body) => JSON.stringify(body).includes(marker('AFTER-BROKEN')));
        assert.ok(second, '语法错的那份起来以后照常聊');
        // 塞进去的消息留在会话历史里，之后每轮重发（合同【不做】那一格）；所以比「没有多出一份」而不是「一次都没有」。
        assert.equal(injections(second), injections(first), '载入失败那份一句都不再塞');
        const params = new URLSearchParams({ agent: windowId, q: '外部记忆库' });
        const entries = await waitFor(async () => {
          const found = (await api('GET', `/api/logs?${params}`)).entries;
          return found.length ? found : null;
        }, 'pi extension log line', 20_000);
        assert.ok(entries.some((entry) => String(entry.text).includes('pi 扩展：')), '日志里有一行 pi 扩展：…');
      },
    },
  });
});
