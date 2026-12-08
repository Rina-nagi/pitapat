const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMobileRouter } = require('../src/routes/mobile');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function start(app) {
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('a backend without a built phone page answers with the commands that build it', async t => {
  const dir = tempDir('mousecrew-mobile-missing-');
  const app = express();
  app.use(createMobileRouter({ mobileDir: path.join(dir, 'dist-mobile') }));
  const { server, base } = await start(app);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  for (const route of ['/m/', '/m/push-worker.js']) {
    const response = await fetch(new URL(route, base));
    assert.equal(response.status, 404, route);
    assert.match(response.headers.get('content-type'), /text\/plain/);
    const body = await response.text();
    assert.match(body, /npm ci --prefix desktop --ignore-scripts/, route);
    assert.match(body, /npm run build:mobile/, route);
  }
});

test('the page directory is read on each request, so a rebuild is served without a restart', async t => {
  const dir = tempDir('mousecrew-mobile-rebuild-');
  const mobileDir = path.join(dir, 'dist-mobile');
  fs.mkdirSync(mobileDir);
  fs.writeFileSync(path.join(mobileDir, 'index.html'), 'page-of-the-old-version');
  const app = express();
  app.use(createMobileRouter({ mobileDir }));
  const { server, base } = await start(app);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const before = await fetch(new URL('/m/', base));
  assert.equal(before.status, 200);
  assert.equal(await before.text(), 'page-of-the-old-version');

  fs.writeFileSync(path.join(mobileDir, 'index.html'), 'page-of-the-new-version');
  const after = await fetch(new URL('/m/', base));
  assert.equal(after.status, 200);
  assert.equal(await after.text(), 'page-of-the-new-version');
});

test('the documented build command builds the phone config', () => {
  const root = path.join(__dirname, '..');
  const script = require(path.join(root, 'package.json')).scripts['build:mobile'];
  assert.equal(typeof script, 'string');
  assert.match(script, /--config desktop\/renderer\/vite\.mobile\.config\.mjs/);
  assert.ok(fs.existsSync(path.join(root, 'desktop/renderer/vite.mobile.config.mjs')));
});