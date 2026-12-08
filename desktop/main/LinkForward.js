const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const getTailnetResolver = require('../../kit/core/tailnet/getTailnetResolver');
const addressLookup = require('../../kit/core/tailnet/addressLookup');

class LinkForward {
  constructor(address, { tailnet = getTailnetResolver() } = {}) {
    this.target = new URL(address);
    this.tailnet = tailnet;
    this.server = null;
    this.sockets = new Set();
    this.requests = new Set();
  }

  start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => { void this.forward(req, res); });
      this.server = server;
      server.on('connection', socket => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
      });
      server.on('connect', (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
      server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    });
  }

  async forward(req, res) {
    if (!req.url || !req.url.startsWith('/')) {
      res.writeHead(400).end();
      return;
    }
    const hostname = this.target.hostname.replace(/^\[|\]$/g, '');
    // 主设备是 tailnet 名字时先问本机 Tailscale 要它的 100.x；名字本身照旧
    // 留在 servername 和 Host 里，问不到就把码带回给这一头，不按名字连。
    const resolved = await this.tailnet.resolve(hostname);
    if (!this.server || res.destroyed) return;
    if (resolved.code) {
      res.writeHead(502, { 'x-mousecrew-link-error': resolved.code }).end();
      return;
    }
    const transport = this.target.protocol === 'https:' ? https : http;
    const upstream = transport.request({
      protocol: this.target.protocol,
      hostname,
      ...(resolved.address ? { lookup: addressLookup(resolved.address, resolved.family) } : {}),
      ...(this.target.protocol === 'https:' ? { servername: net.isIP(hostname) ? '' : hostname } : {}),
      port: this.target.port || undefined,
      method: req.method,
      path: req.url,
      headers: req.headers,
    }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
      response.on('error', () => res.destroy());
    });
    this.requests.add(upstream);
    upstream.on('close', () => this.requests.delete(upstream));
    upstream.on('error', () => {
      this.tailnet.forget(hostname);
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }

  stop() {
    const server = this.server;
    if (!server) return Promise.resolve();
    this.server = null;
    for (const request of this.requests) request.destroy();
    for (const socket of this.sockets) socket.destroy();
    return new Promise(resolve => server.close(() => resolve()));
  }
}

module.exports = LinkForward;