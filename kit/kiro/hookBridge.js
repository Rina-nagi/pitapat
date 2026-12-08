'use strict';

const KiroHookBridge = require('./KiroHookBridge');

const controller = new AbortController();
const abort = () => controller.abort();
process.on('SIGTERM', abort);
process.on('SIGINT', abort);
process.stdout.on('error', abort);
process.stderr.on('error', abort);

async function main() {
  let bridge;
  try {
    const argument = process.argv[2];
    if (!/^[A-Za-z0-9_-]+$/.test(argument ?? '')) throw new Error('workspace hooks: invalid bridge options');
    bridge = new KiroHookBridge(JSON.parse(Buffer.from(argument, 'base64url').toString('utf8')));
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
    let native;
    try { native = JSON.parse(text); } catch { throw new Error('workspace hooks: invalid Kiro hook input'); }
    return await bridge.run(native, { signal: controller.signal });
  } catch (error) {
    if (bridge) await bridge.recordFailure({ hook_event_name: 'unknown' }, error, controller.signal);
    return 0;
  }
}

void main().then(code => { process.exitCode = code; });
