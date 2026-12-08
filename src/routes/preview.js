// routes/preview.js — HTML 预览的门口。
// 要地址：POST /api/preview 带令牌（桌面令牌、手机钥匙都过同一个 gate），先核能不能读才发。
// 打开：GET /preview/<id> 不带令牌——地址本身就是钥匙；每次打开都重新核一遍再读整份。
// 保留原文字节、加预览导航脚本；带自己的 CSP：脚本行内能跑，连网/嵌套/表单/跳转全堵死。

const express = require('express');
const { withPreviewNavigation } = require('../lib/preview-html');

const PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

function notFound(res) {
  // 过期、不认识的 id、文件没了或变成受保护的：一律这一句，不带路径。
  return res.status(404).type('text/plain').send('preview not found');
}

function createPreviewRouter({ files, previews, requireToken }) {
  const router = express.Router();

  router.post('/api/preview', requireToken, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      files.checkHtml(body.location, body.path);
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    }
    const link = previews.create({ location: body.location, path: body.path });
    return res.json({ url: link.url, expiresAt: link.expiresAt });
  });

  router.get('/preview/:id', (req, res) => {
    const entry = previews.get(req.params.id);
    if (!entry) return notFound(res);
    let bytes;
    try {
      ({ bytes } = files.readWholeHtml(entry.location, entry.path));
    } catch {
      return notFound(res);
    }
    res.set({
      'Content-Security-Policy': PREVIEW_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    });
    return res.type('html').send(withPreviewNavigation(bytes));
  });

  return router;
}

module.exports = { createPreviewRouter, PREVIEW_CSP };
