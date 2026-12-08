const { test, assert, fs, untilDone } = require('./routes-helpers.cjs');
const { commandHome, commandMember, commandState, commandKey, commandProxy } = require('./mouse-bodies-fixture.cjs');

for (const state of ['ready']) {
  test(`device commands: changing home collects the old ${state} command on the new home 404 and then runs new work`, async t => {
    const oldHome = await commandHome(t);
    const nextHome = await commandHome(t);
    let cut = true;
    let cuts = 0;
    const proxy = await commandProxy(t, oldHome, (req, res) => {
      if (!cut || req.method !== 'POST' || !req.url.endsWith('/result')) return false;
      cuts++;
      req.resume();
      res.destroy();
      return true;
    });
    const runs = [];
    let finish;
    const m = await commandMember(t, { ...oldHome, base: proxy }, { probe: value => {
      runs.push(value);
      return state === 'running' && value === 'old' ? new Promise(resolve => { finish = resolve; }) : value;
    } });
    let resultsToOldHome = 0;
    const connection = m.ctx.homeBridge.connection;
    const post = connection.post.bind(connection);
    connection.post = (base, endpoint, ...rest) => {
      if (base !== proxy || !endpoint.endsWith('/result')) return post(base, endpoint, ...rest);
      resultsToOldHome++;
      return post(base, endpoint, ...rest).finally(() => { resultsToOldHome--; });
    };
    const old = oldHome.issue(m.device, { params: 'old', timeoutMs: 10000 });
    m.ctx.homeBridge.start();
    await untilDone(() => state === 'ready' ? cuts > 0 : !!finish, 'old command did not reach the required member state');
    const key = await commandKey(nextHome);
    assert.equal((await nextHome.push(m.device, [], key.key)).status, 200);
    const next = nextHome.issue(m.device, { params: 'new' });
    const config = m.ctx.config.homeBridge;
    assert.equal(JSON.parse(fs.readFileSync(config.tokenFile, 'utf8')).token, m.key);
    fs.writeFileSync(config.tokenFile, JSON.stringify({ token: key.key }), { mode: 0o600 });
    Object.assign(config, { privateUrl: nextHome.base, publicUrl: nextHome.base });
    await untilDone(() => resultsToOldHome === 0, 'results sent to the old home before the switch did not settle');
    cut = false;
    m.ctx.homeBridge.retry();
    if (state === 'running') finish('old-result');
    assert.equal((await commandState(nextHome, next, 'done')).result, 'new');
    assert.equal(oldHome.ctx.deviceCommands.read(old).status, 'pulled', 'the member ledger must not settle the old home authority');
    assert.deepEqual(runs, ['old', 'new']);
    assert.ok(m.ctx.logbook.query({}).entries.some(row => row.text.includes(`result_http_404 id=${old}`)));
  });
}
