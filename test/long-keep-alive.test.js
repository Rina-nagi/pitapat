const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const LongKeepAlive = require('../kit/core/net/LongKeepAlive');

function fakeUndici() {
  const calls = { agent: [], client: [], pool: [] };
  class FakeDispatcher extends EventEmitter {
    constructor(origin, options) {
      super();
      this.origin = origin;
      this.options = options;
    }
  }
  const fake = {
    calls,
    Client: class extends FakeDispatcher {
      constructor(origin, options) { super(origin, options); calls.client.push({ origin, options }); }
    },
    Pool: class extends FakeDispatcher {
      constructor(origin, options) { super(origin, options); calls.pool.push({ origin, options }); }
    },
    EnvHttpProxyAgent: class extends FakeDispatcher {
      constructor(options) { super('(agent)', options); calls.agent.push(options); }
    },
    _global: null,
    getGlobalDispatcher() { return this._global; },
    setGlobalDispatcher(d) { this._global = d; },
  };
  return fake;
}

test('the dispatcher is pi 0.87.0\'s EnvHttpProxyAgent verbatim, plus the two keep-alive knobs', () => {
  const undici = fakeUndici();
  const keeper = new LongKeepAlive(undici);
  const dispatcher = keeper.getOrCreate();
  assert.equal(undici.calls.agent.length, 1);
  const opts = undici.calls.agent[0];
  // Mirrors pi 0.87.0's configureHttpDispatcher() — if pi upgrades, the version
  // pin in the adapter keeps this from silently drifting away from the original.
  assert.equal(opts.allowH2, false);
  assert.equal(opts.proxyTunnel, true);
  assert.equal(opts.bodyTimeout, 300_000);
  assert.equal(opts.headersTimeout, 300_000);
  assert.equal(opts.connect.autoSelectFamilyAttemptTimeout, 2_000);
  assert.equal(typeof opts.clientFactory, 'function');
  assert.equal(typeof opts.factory, 'function');
  // The only additions:
  assert.equal(opts.keepAliveTimeout, 60_000);
  assert.equal(opts.keepAliveMaxTimeout, 600_000);
  // The no-op error listener that keeps a mid-stream kill from crashing the process:
  assert.ok(dispatcher.listenerCount('error') >= 1, 'dispatcher carries the error listener');
  // ...and the factories hand out hushed clients/pools too:
  opts.clientFactory('http://x', { connections: 1 });
  opts.factory('http://y', { connections: 2 });
  assert.ok(undici.calls.client[0] && undici.calls.pool[0]);
  assert.equal(undici.calls.pool[0].options.factory.length >= 0, true);
  // Pool's factory option must mint hushed Clients with the options passed in:
  undici.calls.pool[0].options.factory('http://z', { connections: 1 });
  assert.ok(undici.calls.client.length === 2, 'pool factory delegates to the client factory');
});

test('ensure installs once and then stands still', () => {
  const undici = fakeUndici();
  const keeper = new LongKeepAlive(undici);
  undici.setGlobalDispatcher({ placeholder: 'pi default' });
  assert.equal(keeper.ensure(), true, 'first provider request swaps the dispatcher');
  const installed = undici.getGlobalDispatcher();
  assert.equal(keeper.ensure(), false, 'already ours — do not touch it again');
  assert.equal(undici.getGlobalDispatcher(), installed);
  // pi re-running configureHttpDispatcher later would replace ours; the next
  // provider request must put ours back.
  undici.setGlobalDispatcher({ placeholder: 'pi reconfigured' });
  assert.equal(keeper.ensure(), true, 'a later overwrite is answered');
});

test('a constructor without a real undici shape refuses politely', () => {
  assert.throws(() => new LongKeepAlive(null), /EnvHttpProxyAgent/);
  assert.throws(() => new LongKeepAlive({}), /EnvHttpProxyAgent/);
});

// Regression for the production launch path: pi is started via a PATH symlink
// (/opt/homebrew/bin/pi → ../lib/node_modules/.../dist/bundle/cli.js), so
// process.argv[1] is the LINK — walking up from it finds no package.
test('findPiPackageDir resolves through a PATH symlink to the real entry', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm173-pkg-')));
  const pkgDir = path.join(root, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(path.join(pkgDir, 'dist', 'bundle'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '0.87.0' }));
  const realEntry = path.join(pkgDir, 'dist', 'bundle', 'cli.js');
  fs.writeFileSync(realEntry, '#!/usr/bin/env node\n');
  const link = path.join(binDir, 'pi');
  fs.symlinkSync(realEntry, link);

  assert.equal(LongKeepAlive.findPiPackageDir(link), pkgDir, 'symlink entry resolves to the package dir');
  assert.equal(LongKeepAlive.findPiPackageDir(realEntry), pkgDir, 'real entry resolves directly');
  assert.equal(LongKeepAlive.findPiPackageDir(undefined), null, 'no entry: null, never throws');
  assert.equal(LongKeepAlive.findPiPackageDir('/nonexistent/bin/pi'), null, 'unresolvable path: null');
  // A lookalike package with a different name must NOT be accepted:
  const alien = path.join(root, 'elsewhere');
  fs.mkdirSync(alien, { recursive: true });
  fs.writeFileSync(path.join(alien, 'package.json'), JSON.stringify({ name: 'not-pi', version: '0.0.1' }));
  assert.equal(LongKeepAlive.findPiPackageDir(path.join(alien, 'cli.js')), null, 'foreign package rejected');
});

// Real-connection proof, against the undici this repo actually depends on:
// an EnvHttpProxyAgent with no proxy env set dials direct, and the long
// keep-alive reuses the connection across a 6s gap (built-in default ~4s
// would have opened a new one).
test('real undici: the pooled dispatcher reuses one connection across a 6s gap', async (t) => {
  const saved = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v !== undefined) process.env[k] = v; } });

  const undici = require('undici');
  const server = http.createServer({ keepAliveTimeout: 130_000 }, (req, res) => {
    res.setHeader('Connection', 'keep-alive');
    res.end('ok');
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ports = [];
  server.on('connection', (socket) => ports.push(socket.remotePort));
  const base = `http://127.0.0.1:${server.address().port}/`;

  const keeper = new LongKeepAlive(undici);
  const dispatcher = keeper.getOrCreate();
  await undici.fetch(base, { dispatcher }).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await undici.fetch(base, { dispatcher }).then((r) => r.text());
  assert.equal(ports.length, 1, `expected one reused connection, got ports ${ports.join(',')}`);
  await dispatcher.close();
});
