const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { boot, normalizeAgent } = require('./routes-helpers.cjs');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const { ROUTES_FILE } = require('../src/lib/api-v1');

async function bootV1(t, crew, config = {}, rawRoster = crew, deps = {}) {
  return boot(t, crew, config, rawRoster, {
    ...(process.platform === 'win32' ? { privateFiles: createFakeWindowsPrivateFiles().files } : {}),
    ...deps,
  });
}

async function pair(h, prefix = '/api/v1', options = {}) {
  const code = await h.call('POST', '/api/phone/codes', options);
  assert.equal(code.status, 200);
  const result = await h.call('POST', `${prefix}/phone/pair`, { code: code.body.code, name: 'v1 fixture' }, { token: null });
  assert.equal(result.status, 200);
  return result.body;
}

function manifest(t, transform) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-list-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'routes.tsv');
  fs.writeFileSync(file, transform(fs.readFileSync(ROUTES_FILE, 'utf8')), 'utf8');
  return file;
}

function rawRequest(base, target, token, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = http.request(base + '/', {
      method, path: target, headers: token ? { Authorization: `Bearer ${token}` } : {},
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.end();
  });
}

function openFeed(t, base, route, token) {
  return new Promise((resolve, reject) => {
    const request = http.get(base + route, { headers: { Authorization: `Bearer ${token}` } }, response => {
      const frames = [], waiting = [];
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        buffer += chunk;
        for (;;) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary === -1) break;
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (!data) continue;
          const event = JSON.parse(data.slice(6));
          if (waiting.length) waiting.shift()(event); else frames.push(event);
        }
      });
      response.on('error', () => {});
      const cancel = () => request.destroy();
      resolve({ status: response.statusCode, cancel,
        next: () => frames.length ? Promise.resolve(frames.shift()) : new Promise(done => waiting.push(done)),
        closed: new Promise(done => response.once('close', done)),
      });
    });
    request.on('error', reject);
    t.after(() => request.destroy());
  });
}

// 装假的命令行进程：pi 的 `pi auth check` 探针自己答完就退，窗口进程留着等脚本喂事件。
// 返回的数组按起的顺序收窗口进程（send 里同步 spawn，所以 send 完最后一个就是它）。
function installSpawn(h) {
  const spawned = [];
  h.ctx.manager.deps.spawn = (command, args) => {
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      const probe = createFakeProcess();
      setImmediate(() => {
        probe.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        probe.emit('close', 0, null);
      });
      return probe;
    }
    const proc = createFakeProcess({ input: 'json' });
    spawned.push(proc);
    return proc;
  };
  return spawned;
}

// id 以 claude 开头的是 Claude 窗口，别的是 pi 窗口。
function windows(t, ids) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-v1-windows-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return ids.map(id => {
    const workDir = path.join(dir, id);
    fs.mkdirSync(workDir, { recursive: true });
    const runner = id.startsWith('claude') ? 'claude' : 'pi';
    return normalizeAgent({
      id, transport: 'local', runner, workDir,
      ...(runner === 'pi' ? {
        pi: { provider: 'provider-a', model: 'model-a', sessionDir: path.join(dir, `${id}-sessions`), extensions: [], args: [] },
      } : {}),
    });
  });
}

// 命令行的原始事件照被真 runner 翻译，再交给真 runtime 的收信号口——形状全由产品代码决定。
function feed(rt, raw) {
  const signals = rt.runner.translate(raw);
  for (const signal of signals) rt._handleSignal(signal);
  return signals;
}

module.exports = { bootV1, pair, manifest, rawRequest, openFeed, installSpawn, windows, feed };
