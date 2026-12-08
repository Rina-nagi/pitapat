// longKeepAlive.ts — pi adapter: give this window's provider HTTP calls a
// long-lived connection pool, on top of pi's own proxied dispatcher.
//
// Mechanics live in kit/core/net/LongKeepAlive.js. This file only:
//   1. pins the pi version — the dispatcher is a re-creation of pi 0.87.0's
//      internal EnvHttpProxyAgent setup, so an unknown pi means we do nothing
//      and just say so on stderr;
//   2. resolves undici from the RUNNING pi's own package directory (not this
//      repo's copy) — fetch and dispatcher must be one undici;
//   3. installs ours at before_provider_request time, not load time — pi's
//      main() runs configureHttpDispatcher() once more AFTER extensions load
//      (main.js:691), which would silently overwrite a load-time dispatcher.

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import LongKeepAlive from '../core/net/LongKeepAlive.js';

const KNOWN_PI_VERSION = '0.87.0';

export default function longKeepAlive(pi: ExtensionAPI) {
  let keeper: LongKeepAlive;
  try {
    // The entry can be a PATH symlink (production: /opt/homebrew/bin/pi) —
    // findPiPackageDir resolves the real entry before walking up.
    const pkgDir = LongKeepAlive.findPiPackageDir(process.argv[1]);
    if (!pkgDir) throw new Error('cannot locate the running pi package');
    const version = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version;
    if (version !== KNOWN_PI_VERSION) {
      console.error(`[longKeepAlive] unrecognized pi version (${version}), leaving connections as they are`);
      return;
    }
    // Resolve undici the way the running pi would: from its own package dir.
    const undici = createRequire(path.join(pkgDir, 'dist', 'index.js'))('undici');
    keeper = new LongKeepAlive(undici);
  } catch (error) {
    console.error(`[longKeepAlive] not touching connections: ${(error as Error).message}`);
    return;
  }
  pi.on('before_provider_request', () => {
    try {
      if (keeper.ensure()) console.error('[longKeepAlive] pooled dispatcher installed (keep-alive 60s)');
    } catch { /* leave whatever pi has in place */ }
  });
}
