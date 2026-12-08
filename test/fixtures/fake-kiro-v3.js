#!/usr/bin/env node
'use strict';

// A v3 engine that only knows the four messages the Kiro quota question sends. It answers
// from KIRO_QUOTA_USAGE (the getUsage result body), and the failure switches keep every
// row of the question table reachable: KIRO_QUOTA_SESSION_ERROR (the session/new error
// code), KIRO_QUOTA_USAGE=hang (never answers), KIRO_QUOTA_DELETE_ERROR (delete fails).

const fs = require('node:fs');

const log = process.env.KIRO_QUOTA_LOG;
const record = row => { if (log) fs.appendFileSync(log, `${JSON.stringify(row)}\n`, { mode: 0o600 }); };
record({ args: process.argv.slice(2), pid: process.platform === 'win32' ? process.ppid : process.pid, cwd: process.cwd() });

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    record({ message });
    if (message.method === undefined) continue;
    const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
    if (message.id === 1) {
      write({ jsonrpc: '2.0', method: '_kiro.dev/progress', params: { step: 1 } });
      write({ jsonrpc: '2.0', id: 99, method: 'fs/read_text_file', params: { path: '/tmp/elsewhere' } });
      write({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } });
    }
    if (message.id === 2) {
      if (process.env.KIRO_QUOTA_SESSION_ERROR) {
        write({ jsonrpc: '2.0', id: 2,
          error: { code: Number(process.env.KIRO_QUOTA_SESSION_ERROR), message: 'no' } });
      } else write({ jsonrpc: '2.0', id: 2, result: { sessionId: 's-1' } });
    }
    if (message.id === 3) {
      if (process.env.KIRO_QUOTA_USAGE === 'hang') return;
      write({ jsonrpc: '2.0', id: 3, result: JSON.parse(process.env.KIRO_QUOTA_USAGE || '{}') });
    }
    if (message.id === 4) {
      if (process.env.KIRO_QUOTA_DELETE_ERROR) {
        write({ jsonrpc: '2.0', id: 4, error: { code: -32001, message: 'no' } });
      } else write({ jsonrpc: '2.0', id: 4, result: {} });
    }
  }
});