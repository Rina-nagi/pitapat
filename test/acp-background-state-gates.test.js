'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Fixture = require('./acp-background-fixture.cjs');

for (const unreadable of ['invalid JSON', 'unreadable ledger', 'unknown session state']) {
  test(`App后台生死门：${unreadable}拒起并回人话，不泄露账本正文`, { timeout: 30000 }, async t => {
    const r = await Fixture.setup(t);
    const marker = path.join(r.root, 'must-not-run');
    const command = r.command('state-gate-marker', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');`);
    r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
    await Fixture.until(() => r.runtime.backgroundTaskCount() === 0 && fs.existsSync(marker)
      && fs.readFileSync(marker, 'utf8') === 'ran', 'positive command actually finished');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
    fs.unlinkSync(marker);
    const ledger = r.paths().ledgerPath;
    const original = fs.readFileSync(ledger, 'utf8');
    try {
      if (unreadable === 'invalid JSON') fs.writeFileSync(ledger, 'not-json-private-plaintext');
      if (unreadable === 'unreadable ledger') { fs.unlinkSync(ledger); fs.mkdirSync(ledger); }
      if (unreadable === 'unknown session state') {
        Object.defineProperty(r.runtime, 'sessionChangeActive', { configurable: true, get: () => undefined });
      }
      const rejected = await r.call('background_run', { command, waitSeconds: 0 });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, unreadable === 'unknown session state' ? /看不了.*换会话.*未起/ : /账本读不了.*不能起/);
      assert.equal(rejected.content[0].text.includes('not-json-p'), false);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      if (unreadable === 'unreadable ledger') fs.rmdirSync(ledger);
      fs.writeFileSync(ledger, original);
      if (unreadable === 'unknown session state') delete r.runtime.sessionChangeActive;
    }
    assert.deepEqual(r.ledger(), []);
  });
}

test('App后台生死门：四笔实际并发占满，第五笔拒；读写列停可用，释放后可再起', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  const client = await r.client();
  t.after(() => client.close());
  const marker = path.join(r.root, 'actual-starts.jsonl');
  const command = r.command('four-concurrent', `require('node:fs').appendFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid})+'\\n');console.log('ready');process.stdin.on('data',text=>process.stdout.write(text));`);
  const tasks = (await Promise.all(Array.from({ length: 4 }, () => client.callTool({
    name: 'background_run', arguments: { command, waitSeconds: 0 },
  })))).map(result => r.decode(result));
  await Fixture.until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim().split('\n').length === 4, 'four actual native processes');
  assert.deepEqual(new Set(r.ledger().map(task => task.id)), new Set(tasks.map(task => task.id)));
  const rejected = await client.callTool({ name: 'background_run', arguments: { command, waitSeconds: 0 } });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /limit \(4\)/);
  assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 4);
  const listed = r.decode(await client.callTool({ name: 'background_list', arguments: {} }));
  assert.equal(listed.filter(task => task.status === 'running').length, 4);
  const taskId = tasks[0].id;
  r.decode(await client.callTool({ name: 'background_input', arguments: { taskId, text: 'actual stdin at limit\n' } }));
  await Fixture.until(() => fs.readFileSync(tasks[0].logPath, 'utf8').includes('actual stdin at limit'), 'stdin consumed at limit');
  const output = r.decode(await client.callTool({ name: 'background_output', arguments: { taskId } }));
  assert.match(output.output, /actual stdin at limit/);
  r.decode(await client.callTool({ name: 'background_stop', arguments: { taskId } }));
  await Fixture.until(() => r.ledger().length === 3, 'task slot actually freed');
  const replacement = r.decode(await client.callTool({ name: 'background_run', arguments: { command, waitSeconds: 0 } }));
  assert.equal(r.ledger().some(task => task.id === replacement.id), true);
  await Promise.all([...tasks.slice(1), replacement].map(task => client.callTool({ name: 'background_stop', arguments: { taskId: task.id } })));
  await Fixture.until(() => r.ledger().length === 0, 'all concurrent tasks stopped');
});
