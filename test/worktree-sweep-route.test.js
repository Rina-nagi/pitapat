const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const { execFileInShell, hostPathEntries, shellPath } = require('./agent-shell');
const { python: PYTHON, flags: PYTHON_FLAGS, skip: PYTHON_SKIP } = require('./system-python');
const express = require('express');
const { ScopedTokenRegistry, createRequireToken } = require('../src/lib/require-token');
const { createWorktreeSweepRouter } = require('../src/routes/worktree-sweep');
const { createWindowsSelfRouter } = require('../src/routes/windows-self');
const WorktreeSweep = require('../src/lib/WorktreeSweep');
const WorktreeSweepTriggers = require('../src/lib/WorktreeSweepTriggers');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}
async function rig(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-route-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const logs = [];
  const logbook = { append: entry => logs.push(entry) };
  const manager = new EventEmitter();
  manager.get = id => ({ main: { id: 'main', workspace: 'control' }, worker: { id: 'worker', workspace: 'worker' } }[id]);
  const mainAgent = { resolve: () => ({ workspace: 'control' }) };
  const scopedTokens = new ScopedTokenRegistry();
  const main = scopedTokens.create('main'), worker = scopedTokens.create('worker');
  const guard = createRequireToken({ loadToken: () => 'desktop-fixture', scopedTokens, logbook,
    phoneKeys: { authenticate: token => token === 'phone-fixture' ? { id: 'phone' } : null, trackConnection() {} } });
  const sweep = new WorktreeSweep({ repos: () => [], orders: async () => [], activeDirectories: async () => ['/'], dataDir, logbook });
  const triggers = new WorktreeSweepTriggers({ sweep, manager, sides: { list: () => [] }, dataDir, logbook,
    setTimer: () => ({ unref() {} }), clearTimer() {} });
  t.after(() => triggers.stop());
  const app = express();
  app.use((req, res, next) => { if (guard(req, res)) next(); });
  app.use(createWindowsSelfRouter({ manager }));
  app.use(createWorktreeSweepRouter({ sweep, triggers, mainAgent, manager }));
  const base = await serve(t, app);
  const api = (method, route, token, agent) => fetch(base + route, { method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(agent ? { 'X-Mousecrew-Agent': agent } : {}) } });
  return { base, api, main, worker, sweep, triggers, logs, dataDir };
}

test('sweep endpoints reject missing tokens with 401', async t => {
  const r = await rig(t);
  for (const [method, route] of [['GET', '/api/worktree-sweep'], ['POST', '/api/main-agent/worktree-sweep']]) {
    assert.equal((await r.api(method, route)).status, 401);
  }
});
for (const [method, route] of [['GET', '/api/worktree-sweep'], ['POST', '/api/main-agent/worktree-sweep']]) {
  test(`phone key is forbidden for ${method} sweep`, async t => {
    const r = await rig(t);
    const response = await r.api(method, route, 'phone-fixture');
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden' });
  });
}

test('non-main window can GET read-only but POST is forbidden by mainAgentGate', async t => {
  const r = await rig(t);
  const preview = await r.api('GET', '/api/worktree-sweep', r.worker);
  assert.equal(preview.status, 200); assert.deepEqual((await preview.json()).rows, []);
  assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  assert.equal(fs.existsSync(r.triggers.stateFile), false);
  assert.equal(r.logs.length, 0);
  assert.equal((await r.api('POST', '/api/main-agent/worktree-sweep', r.worker, 'worker')).status, 403);
});

test('POST header identity must match its scoped token', async t => {
  const r = await rig(t);
  assert.equal((await r.api('POST', '/api/main-agent/worktree-sweep', r.main, 'worker')).status, 403);
  assert.equal((await r.api('POST', '/api/main-agent/worktree-sweep', r.main)).status, 403);
});

test('main workspace window and desktop token can POST, manual overlap returns 409', async t => {
  const r = await rig(t);
  for (const [token, agent] of [[r.main, 'main'], ['desktop-fixture', undefined]]) {
    const response = await r.api('POST', '/api/main-agent/worktree-sweep', token, agent);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).removed, 0);
  }
  let finish;
  r.sweep.sweep = () => new Promise(resolve => { finish = resolve; });
  const first = r.triggers.manual(); await new Promise(resolve => setImmediate(resolve));
  const overlap = await r.api('POST', '/api/main-agent/worktree-sweep', r.main, 'main');
  assert.equal(overlap.status, 409); assert.equal((await overlap.json()).code, 'sweep_running');
  const preview = await r.api('GET', '/api/worktree-sweep', r.worker);
  assert.equal(preview.status, 200, 'GET does not wait for the running sweep');
  finish({ removed: 0 }); await first;
});

// Windows 上没有 /usr/bin:/bin：小机那边 PATH 上要有 Python 和 git，就是宿主 PATH（照
// test/workflow-tools.test.js:41-58）；工具本身是 `#!` 脚本，经 Git Bash 起。
function toolPath() {
  if (process.platform !== 'win32') return '/usr/bin:/bin';
  return shellPath(...hostPathEntries());
}

function tool(base, token, args = []) {
  return new Promise(resolve => execFileInShell(path.resolve(__dirname, '../bin/mousecrew-tool'), ['wt-sweep', ...args], {
    encoding: 'utf8', timeout: 35000,
    env: { PATH: toolPath(), LANG: 'en_US.UTF-8', MOUSECREW_URL: base, MOUSECREW_TOKEN: token },
  }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })));
}

test('wt-sweep defaults to GET only; --yes gets self then POSTs with its window identity', async t => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const requests = [];
  const base = await serve(t, (req, res) => {
    requests.push({ method: req.method, path: req.url, agent: req.headers['x-mousecrew-agent'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/windows/self') return res.end(JSON.stringify({ id: 'control-window' }));
    return res.end(JSON.stringify({ rows: [{ path: '/tmp/app1', action: req.method === 'GET' ? 'remove' : 'removed', why: '满足清理条件' }],
      removed: 1, recoveryFile: '/tmp/recovery.jsonl' }));
  });
  const token = 'tool-fixture-token';
  const preview = await tool(base, token);
  assert.equal(preview.status, 0); assert.match(preview.stdout, /会删/);
  assert.deepEqual(requests, [{ method: 'GET', path: '/api/worktree-sweep', agent: undefined }]);
  requests.length = 0;
  const result = await tool(base, token, ['--yes']);
  assert.equal(result.status, 0); assert.match(result.stdout, /删了 1 棵；恢复清单/);
  assert.deepEqual(requests, [{ method: 'GET', path: '/api/windows/self', agent: undefined },
    { method: 'POST', path: '/api/main-agent/worktree-sweep', agent: 'control-window' }]);
  assert.equal((preview.stdout + preview.stderr + result.stdout + result.stderr).includes(token), false);
});

test('wt-sweep waits for a slow POST beyond the GET timeout', { timeout: 35000 }, async t => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  let timer;
  t.after(() => clearTimeout(timer));
  const base = await serve(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/windows/self') return res.end('{"id":"main"}');
    timer = setTimeout(() => res.end('{"rows":[],"removed":2,"recoveryFile":"/tmp/recovery.jsonl"}'), 20000);
    timer.unref();
  });
  const result = await tool(base, 'slow-post-fixture', ['--yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /删了 2 棵；恢复清单：\/tmp\/recovery\.jsonl/);
});

for (const code of [403, 409, 500]) {
  test(`wt-sweep explains ${code} without printing response bodies or tokens`, async t => {
    if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
    const token = 'do-not-print-this-fixture-token';
    const base = await serve(t, (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/windows/self') return res.end('{"id":"main"}');
      res.statusCode = code; res.end(JSON.stringify({ error: token }));
    });
    const result = await tool(base, token, ['--yes']);
    assert.notEqual(result.status, 0);
    if (code === 500) assert.doesNotMatch(result.stderr, /主 agent|正在清理/);
    else assert.match(result.stderr, code === 403 ? /主 agent/ : /正在清理/);
    assert.equal((result.stdout + result.stderr).includes(token), false);
  });
}

test('wt-sweep gives the sweep and both previews 600 seconds, keeps the self lookup at 15, and reports the real timeout', async (t) => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const code = String.raw`
import contextlib, importlib.util, io, json, os, sys, urllib.error
sys.path.insert(0, os.path.dirname(sys.argv[1]))
from lib import appapi
spec = importlib.util.spec_from_file_location('sweep', sys.argv[1])
sweep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sweep)
calls = []
class Response:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def getcode(self): return 200
    def read(self): return b'{"id":"main"}'
class Opener:
    def open(self, request, timeout):
        calls.append([request.get_method(), timeout])
        if request.full_url.endswith('/api/windows/self'): return Response()
        raise failure
appapi.urllib.request.build_opener = lambda *args: Opener()
for failure in [TimeoutError('private detail'), urllib.error.URLError(TimeoutError('private detail'))]:
    for args, expected, seconds in [(['--yes'], [['GET', 15], ['POST', 600]], 600), ([], [['GET', 600]], 600),
                                    (['--kept'], [['GET', 600]], 600)]:
        calls.clear()
        sys.argv = ['wt-sweep'] + args
        output = io.StringIO()
        with contextlib.redirect_stderr(output):
            assert sweep.main() == 1
        assert calls == expected, calls
        assert ('App 后台 %s 秒没有回' % seconds) in output.getvalue(), output.getvalue()
        assert 'private detail' not in output.getvalue()
        assert os.environ['MOUSECREW_TOKEN'] not in output.getvalue()
print('PASS: sweep and previews 600 seconds; self lookup 15 seconds; both timeout exception shapes report the actual wait')
`;
  const result = await new Promise(resolve => execFile(process.platform === 'win32' ? PYTHON : 'python3',
    [...(process.platform === 'win32' ? PYTHON_FLAGS : []), '-c', code, path.resolve(__dirname, '../kit/tools/wt-sweep.py')], {
    encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MOUSECREW_URL: 'http://127.0.0.1:1', MOUSECREW_TOKEN: 'timeout-fixture' },
  }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
  assert.equal(result.error, null, result.stderr); assert.match(result.stdout, /PASS: sweep and previews 600 seconds/);
});

test('the real wt-sweep tool crosses scoped auth as main but cannot write as worker', async t => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const r = await rig(t);
  assert.equal((await tool(r.base, r.worker)).status, 0);
  assert.notEqual((await tool(r.base, r.worker, ['--yes'])).status, 0);
  assert.equal((await tool(r.base, r.main, ['--yes'])).status, 0);
});

test('preview answers only the rows to remove plus keptCount; kept=1 pages the kept rows', async t => {
  const r = await rig(t);
  const rows = [
    { path: '/tmp/a-remove', repo: '/tmp/repo', action: 'remove', reason: 'eligible', why: '满足清理条件' },
    { path: '/tmp/b-prune', repo: '/tmp/repo', action: 'prune', reason: 'missing', why: '只剩登记' },
    { path: '/tmp/c-keep1', repo: '/tmp/repo', action: 'keep', reason: 'in_use', why: '在用' },
    { path: '/tmp/d-keep2', repo: '/tmp/repo', action: 'keep', reason: 'dirty', why: '有改动' },
    { path: '/tmp/e-keep3', repo: '/tmp/repo', action: 'keep', reason: 'too_recent', why: '没满一天' },
    { path: '/tmp/f-keep4', repo: '/tmp/repo', action: 'keep', reason: 'not_pushed', why: '没推' },
  ];
  r.sweep.preview = async () => ({ repos: 1, rows, errors: [], recoveryFile: '/tmp/recovery.jsonl' });
  const first = await r.api('GET', '/api/worktree-sweep', r.worker);
  assert.equal(first.status, 200);
  const whole = await first.json();
  assert.deepEqual(whole.rows.map(row => row.path), ['/tmp/a-remove', '/tmp/b-prune']);
  assert.equal(whole.keptCount, 4);

  const collect = [];
  let cursor = null;
  for (let guard = 0; guard < 10; guard += 1) {
    const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await r.api('GET', `/api/worktree-sweep?kept=1&limit=3${query}`, r.worker);
    assert.equal(page.status, 200);
    const body = await page.json();
    collect.push(...body.rows.map(row => row.path));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(collect, ['/tmp/c-keep1', '/tmp/d-keep2', '/tmp/e-keep3', '/tmp/f-keep4']);
  assert.equal(new Set(collect).size, 4, '一页页翻完，一行不重不缺');
});

test('wt-sweep prints the delete rows and the kept count; --kept pages out the kept rows', async t => {
  if (process.platform === 'win32' && PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const requests = [];
  const base = await serve(t, (req, res) => {
    requests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/worktree-sweep') {
      return res.end(JSON.stringify({
        rows: [{ path: '/tmp/a-remove', action: 'remove', why: '满足清理条件' }],
        keptCount: 4, errors: [],
      }));
    }
    if (req.url === '/api/worktree-sweep?kept=1') {
      return res.end(JSON.stringify({
        rows: [{ path: '/tmp/c-keep1', action: 'keep', why: '在用' }, { path: '/tmp/d-keep2', action: 'keep', why: '有改动' }],
        nextCursor: 'page-2', errors: [],
      }));
    }
    if (req.url === '/api/worktree-sweep?kept=1&cursor=page-2') {
      return res.end(JSON.stringify({
        rows: [{ path: '/tmp/e-keep3', action: 'keep', why: '没满一天' }, { path: '/tmp/f-keep4', action: 'keep', why: '没推' }],
        nextCursor: null, errors: [],
      }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'unknown' }));
  });
  const token = 'tool-fixture-token';
  const preview = await tool(base, token);
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /会删：\/tmp\/a-remove/);
  assert.match(preview.stdout, /留着 4 棵（--kept 看为什么）/);
  assert.doesNotMatch(preview.stdout, /c-keep1/);
  requests.length = 0;
  const kept = await tool(base, token, ['--kept']);
  assert.equal(kept.status, 0);
  for (const name of ['c-keep1', 'd-keep2', 'e-keep3', 'f-keep4']) assert.match(kept.stdout, new RegExp(name));
  assert.deepEqual(requests, ['/api/worktree-sweep?kept=1', '/api/worktree-sweep?kept=1&cursor=page-2']);
});
