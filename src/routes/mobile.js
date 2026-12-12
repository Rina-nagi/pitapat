const express = require('express');
const fs = require('node:fs');
const path = require('node:path');

const MOBILE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' https://*.ts.net:* wss://*.ts.net:*; manifest-src 'self'; worker-src 'self'; frame-src 'self' https://*.ts.net:*; frame-ancestors 'none'";
const CONTENT_TYPES = Object.freeze({
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
});

function mobileHeaders(res) {
  res.set({
    'Content-Security-Policy': MOBILE_CSP,
    'X-Content-Type-Options': 'nosniff',
  });
}

function createMobileRouter({ mobileDir }) {
  if (typeof mobileDir !== 'string' || !mobileDir) throw new TypeError('mobile directory is required');
  const router = express.Router();

  const missing = (res) => {
    mobileHeaders(res);
    return res.status(404).type('text/plain').send(
      '手机页还没建。在这台机器的仓库目录里跑 `npm ci --prefix desktop --ignore-scripts` 装构建依赖，'
      + '再跑 `npm run build:mobile` 建一次（约半分钟），然后刷新这一页。\n',
    );
  };

  const serve = (req, res) => {
    mobileHeaders(res);
    const pathname = String(req.originalUrl || req.url || '').split(/[?#]/, 1)[0];
    const prefix = '/m/';
    if (!pathname.startsWith(prefix)) return missing(res);
    let relative;
    try {
      relative = decodeURIComponent(pathname.slice(prefix.length));
    } catch {
      return missing(res);
    }
    if (!relative) relative = 'index.html';
    else if (relative.startsWith('/') || relative.includes('\0') || relative.includes('\\')) return missing(res);
    const segments = relative.split('/');
    if (segments.includes('..') || segments.includes('.')) return missing(res);
    let root;
    try {
      root = fs.realpathSync(mobileDir);
    } catch {
      return missing(res);
    }
    const target = path.resolve(root, relative);
    const fromRoot = path.relative(root, target);
    if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
      return missing(res);
    }
    let realTarget;
    let stat;
    try {
      realTarget = fs.realpathSync(target);
      stat = fs.statSync(realTarget);
    } catch {
      return missing(res);
    }
    const realRelative = path.relative(root, realTarget);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)
        || !stat.isFile()) {
      return missing(res);
    }
    let body;
    try { body = fs.readFileSync(realTarget); } catch { return missing(res); }
    const type = CONTENT_TYPES[path.extname(realTarget).toLowerCase()] || 'application/octet-stream';
    res.set('Content-Type', type);
    if (path.basename(realTarget) === 'index.html') res.set('Cache-Control', 'no-store');
    return res.send(body);
  };

  router.get('/m', (req, res) => {
    const pathname = String(req.originalUrl || req.url || '').split(/[?#]/, 1)[0];
    if (pathname !== '/m') return serve(req, res);
    mobileHeaders(res);
    return res.redirect(302, '/m/');
  });
  router.get('/m/', serve);
  router.get('/m/*', serve);
  return router;
}

module.exports = { createMobileRouter };
