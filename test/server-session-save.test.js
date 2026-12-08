const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { temporaryRoot, writeConfig, runToExit } = require('./server-cli-fixture.cjs');

for (const mode of ['control', 'fault']) {
  test(`standalone shutdown explicitly handles ledger save results and finishes other windows / ${mode}`, async t => {
    const { root, home } = temporaryRoot(t);
    const state = path.join(root, 'state');
    writeConfig(state, { host: '127.0.0.1', port: 0, dbPath: path.join(state, 'save.db'), tokenFile: path.join(state, 'auth.json') });
    fs.writeFileSync(path.join(state, 'agents.json'), JSON.stringify({
      workspaces: [{ id: 'save-test', displayName: 'save-test', workDir: home }],
      agents: ['save-failed', 'save-ok'].map(id => ({
        id, workspace: 'save-test', transport: 'local', runner: 'claude', workDir: home,
      })),
    }));
    const result = await runToExit(home, [state, mode], {}, 20_000,
      { entry: path.join(__dirname, 'fixtures/server-session-save.cjs') });
    assert.equal(result.signal, null);
    assert.equal(result.code, mode === 'fault' ? 1 : 0, result.stderr);
    const line = result.stdout.split('\n').find(row => row.startsWith('SAVE_SETUP='));
    assert.ok(line, 'both live windows reached the production shutdown entry');
    const { records, logFile } = JSON.parse(line.slice('SAVE_SETUP='.length));
    const logs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(row => JSON.parse(row));
    assert.equal(JSON.parse(fs.readFileSync(records[1].file, 'utf8')).contextTokens, 654,
      'the other window is durable even if the first save fails');
    if (mode === 'fault') {
      assert.equal(result.stdout.split('\n').filter(row => row.startsWith('SAVE_FAULT=')).length, 1, 'shutdown does not retry');
      assert.deepEqual(fs.readFileSync(records[0].file, 'utf8'), records[0].before);
      assert.equal(logs.filter(row => row.level === 'error' && row.kind === 'server'
        && /shutdown failed:.*save-failed \(EIO\)/.test(row.text)).length, 1);
    } else {
      assert.equal(JSON.parse(fs.readFileSync(records[0].file, 'utf8')).contextTokens, 321);
      assert.ok(logs.some(row => row.kind === 'server-stop'), 'the logbook control records the real stop');
      assert.equal(logs.some(row => row.level === 'error'), false);
    }
    assert.doesNotMatch(result.stderr, /unhandledrejection|uncaughtexception/i);
    assert.equal(logs.some(row => row.kind === 'fatal'), false);
  });
}
