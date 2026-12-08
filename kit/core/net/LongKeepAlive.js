// LongKeepAlive.js — a dispatcher that keeps pi's provider connections alive
// across turns.
//
// Why: pi's bundled undici idles connections out after ~4s, so a conversation
// whose turns are spaced further apart opens a fresh TCP+TLS CONNECT tunnel per
// request — and on an uplink where new connections intermittently stall, every
// turn rolls the dice. A longer keep-alive lets requests ride a reused tunnel.
//
// How: pi 0.87.0 installs an EnvHttpProxyAgent as its global dispatcher
// (dist/core/http-dispatcher.js) — that is what makes the window's HTTPS_PROXY
// work. This class rebuilds THAT SAME dispatcher with only the two keep-alive
// knobs added, and ensures it is the global one at provider-request time (pi
// re-runs configureHttpDispatcher after extensions load, which would otherwise
// overwrite us). The undici instance must be pi's own, passed in by the caller:
// fetch and dispatcher have to come from the same undici copy, or compressed
// responses fail to decompress.
//
// keepAliveTimeout stays below common peer idle cut-offs (nginx defaults to
// 65s) so a reuse rarely lands on a tunnel the peer just closed; past that
// window we open a new one — never worse than the status quo.

const { EventEmitter } = require('node:events');

const IGNORE = () => {};

class LongKeepAlive {
  // undici = the running pi's own undici module. The two timeouts default to
  // 60s/600s; everything else mirrors pi 0.87.0's configureHttpDispatcher().
  constructor(undici, { keepAliveTimeout = 60_000, keepAliveMaxTimeout = 600_000 } = {}) {
    if (!undici || typeof undici.EnvHttpProxyAgent !== 'function'
      || typeof undici.getGlobalDispatcher !== 'function' || typeof undici.setGlobalDispatcher !== 'function') {
      throw new Error('LongKeepAlive needs an undici with EnvHttpProxyAgent + global dispatcher accessors');
    }
    this.undici = undici;
    this.keepAliveTimeout = keepAliveTimeout;
    this.keepAliveMaxTimeout = keepAliveMaxTimeout;
    this.dispatcher = null;
  }

  // Undici can emit an internal Client "error" while terminating a mid-stream
  // fetch body; without a listener that unhandled "error" crashes the process
  // (pi's own dispatcher carries the same no-op listener for this reason).
  _hush(dispatcher) {
    if (dispatcher instanceof EventEmitter) EventEmitter.prototype.on.call(dispatcher, 'error', IGNORE);
    return dispatcher;
  }

  _clientFactory(origin, options) {
    return this._hush(new this.undici.Client(origin, options));
  }

  _originFactory(origin, options) {
    if (options && options.connections === 1) return this._clientFactory(origin, options);
    return this._hush(new this.undici.Pool(origin, {
      ...options,
      factory: (o, opts) => this._clientFactory(o, opts),
    }));
  }

  getOrCreate() {
    if (!this.dispatcher) {
      this.dispatcher = this._hush(new this.undici.EnvHttpProxyAgent({
        allowH2: false,
        proxyTunnel: true,
        bodyTimeout: 300_000,
        headersTimeout: 300_000,
        keepAliveTimeout: this.keepAliveTimeout,
        keepAliveMaxTimeout: this.keepAliveMaxTimeout,
        connect: { autoSelectFamilyAttemptTimeout: 2_000 },
        clientFactory: (origin, options) => this._clientFactory(origin, options),
        factory: (origin, options) => this._originFactory(origin, options),
      }));
    }
    return this.dispatcher;
  }

  // Make ours the global dispatcher if it currently is not. Returns true when
  // this call actually swapped. Idempotent: later provider requests see the
  // dispatcher already in place and do nothing.
  ensure() {
    const mine = this.getOrCreate();
    if (this.undici.getGlobalDispatcher() === mine) return false;
    this.undici.setGlobalDispatcher(mine);
    return true;
  }

  // Locate the RUNNING pi's package directory from the process entry path.
  // The production entry is a PATH symlink (/opt/homebrew/bin/pi →
  // ../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js),
  // and walking up from the symlink itself finds nothing — the link must be
  // resolved first. Returns null (never throws) when the package is not
  // recognizable: the caller then leaves every connection as it is.
  static findPiPackageDir(entryPath, fsImpl) {
    try {
      const fsx = fsImpl || require('node:fs');
      const path = require('node:path');
      if (!entryPath) return null;
      let dir;
      try {
        dir = path.dirname(fsx.realpathSync(entryPath));
      } catch {
        dir = path.dirname(entryPath); // unresolved entry: still try walking up
      }
      for (let i = 0; i < 8; i++) {
        try {
          const parsed = JSON.parse(fsx.readFileSync(path.join(dir, 'package.json'), 'utf8'));
          if (parsed && parsed.name === '@earendil-works/pi-coding-agent') return dir;
        } catch { /* keep walking up */ }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
      return null;
    } catch {
      return null;
    }
  }
}

module.exports = LongKeepAlive;
