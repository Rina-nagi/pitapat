const { test, assert, fs, path, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember } = require('./mouse-bodies-fixture.cjs');

for (const status of [409]) {
  test(`device commands: a real home ${status} response collects the member receipt without rerunning or resending`, async t => {
    const h = await commandHome(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let calls = 0;
    let finish;
    const m = await commandMember(t, h, { probe: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
    const id = h.issue(m.device, { timeoutMs: 10000 });
    let posts = 0;
    const post = m.ctx.homeBridge.connection.post.bind(m.ctx.homeBridge.connection);
    m.ctx.homeBridge.connection.post = (...args) => { if (args[1].endsWith('/result')) posts++; return post(...args); };
    m.ctx.homeBridge.start();
    await untilDone(() => calls === 1, 'handler did not start');
    if (status === 409) assert.equal((await h.result(m.key, id, { status: 'failed', reason: 'prior-result' })).status, 200);
    else { now += 8 * 86400000; assert.equal(h.ctx.deviceCommands.read(id), null); }
    finish('late-result');
    const file = path.join(m.dir, 'home-commands.json');
    await untilDone(() => JSON.parse(fs.readFileSync(file, 'utf8')).find(row => row.id === id)?.state === 'settled',
      `home ${status} did not collect the receipt`);
    assert.equal(posts, 1);
    await m.ctx.homeBridge._poll(m.ctx.homeBridge.controller);
    await m.ctx.homeBridge.commands.poll(m.ctx.homeBridge.controller);
    assert.equal(posts, 1);
    assert.equal(calls, 1);
    assert.ok(m.ctx.logbook.query({}).entries.some(row => row.text.includes(`result_http_${status} id=${id}`)));
    if (status === 409) assert.equal(h.ctx.deviceCommands.read(id).reason, 'prior-result');
  });
}
