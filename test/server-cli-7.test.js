const { assert, fs, http, path, startServer, temporaryRoot, test, writeConfig } = require('./server-cli-helpers.cjs');


test('explicit data directories ignore inherited App paths and keep servers, tokens, and databases separate', async (t) => {
  const { root, home } = temporaryRoot(t);
  const rogue = path.join(root, 'rogue');
  fs.mkdirSync(rogue);
  const rogueConfig = path.join(rogue, 'config.json');
  const rogueAgents = path.join(rogue, 'agents.json');
  fs.writeFileSync(rogueConfig, '{"port":"invalid"}\n');
  fs.writeFileSync(rogueAgents, '{"agents":[{"id":"wrong"}]}\n');
  const inherited = { MOUSECREW_CONFIG: rogueConfig, MOUSECREW_AGENTS: rogueAgents };

  const dataA = path.join(root, 'a');
  const dataB = path.join(root, 'b');
  const tokenA = path.join(dataA, 'auth.json');
  const tokenB = path.join(dataB, 'auth.json');
  const configA = writeConfig(dataA, { host: '127.0.0.1', port: 0, tokenFile: tokenA });
  const configB = writeConfig(dataB, { host: '127.0.0.1', port: 0, tokenFile: tokenB });
  const serverA = await startServer(t, home, dataA, inherited);
  const serverB = await startServer(t, home, dataB, inherited);
  const valueA = JSON.parse(fs.readFileSync(tokenA)).token;
  const valueB = JSON.parse(fs.readFileSync(tokenB)).token;

  assert.equal(fs.readFileSync(path.join(dataA, 'config.json'), 'utf8'), configA);
  assert.equal(fs.readFileSync(path.join(dataB, 'config.json'), 'utf8'), configB);
  assert.notEqual(valueA, valueB);
  assert.ok(fs.existsSync(path.join(dataA, 'agents.json')));
  assert.ok(fs.existsSync(path.join(dataB, 'agents.json')));
  assert.ok(fs.existsSync(path.join(dataA, 'data', 'mousecrew.db')));
  assert.ok(fs.existsSync(path.join(dataB, 'data', 'mousecrew.db')));
  assert.equal(fs.readFileSync(rogueConfig, 'utf8'), '{"port":"invalid"}\n');
  assert.equal(fs.readFileSync(rogueAgents, 'utf8'), '{"agents":[{"id":"wrong"}]}\n');

  const baseB = `http://127.0.0.1:${serverB.runtime.port}`;
  assert.equal((await fetch(`${baseB}/api/orders`, {
    headers: { Authorization: `Bearer ${valueA}` },
  })).status, 401);
  assert.equal((await fetch(`${baseB}/api/orders?open=1`, {
    headers: { Authorization: `Bearer ${valueB}` },
  })).status, 200);
  await serverA.stop();
  await serverB.stop();
});