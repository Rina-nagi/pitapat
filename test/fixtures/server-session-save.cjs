const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStandalone } = require('../../src/server');

async function main() {
  const [root, mode] = process.argv.slice(2);
  const ctx = await runStandalone({ dataDir: root });
  const records = [];
  for (const [id, tokens] of [['save-failed', 321], ['save-ok', 654]]) {
    const runtime = ctx.manager.runtime(id);
    assert.ok(runtime.ensureLocalSession());
    records.push({ id, file: runtime.sessionFile, before: fs.readFileSync(runtime.sessionFile, 'utf8') });
    runtime._handleSignal({ type: 'context', tokens, window: 200000, final: true });
  }
  const rename = fs.renameSync;
  let injections = 0;
  if (mode === 'fault') {
    fs.renameSync = (from, to) => {
      if (to === records[0].file) {
        injections++;
        process.stdout.write(`SAVE_FAULT=${injections}\n`);
        throw Object.assign(new Error('isolated ledger publication failure'), { code: 'EIO' });
      }
      return rename(from, to);
    };
  }
  process.stdout.write(`SAVE_SETUP=${JSON.stringify({ records, logFile: path.join(path.dirname(ctx.config.dbPath), 'server-log.jsonl') })}\n`);
  ctx.shutdown();
}

main().catch(error => { console.error(error); process.exitCode = 90; });
