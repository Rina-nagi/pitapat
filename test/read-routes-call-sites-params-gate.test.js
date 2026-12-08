const { test } = require('node:test');
const {
  FACTORY,
  FACTORY_CALL,
  FACTORY_HEAD,
  GET,
  PLAIN_CALL,
  TABLE,
  assert,
  at,
  check,
  copySource,
  edit,
  fs,
  path,
  placeOf,
  say,
  scan,
  tableRows,
} = require('./read-routes-gate-fixture.cjs');

test('调用点的参数对象按实际属性认，后写的盖前写的；认不出的报红带行号，不叫删现有登记', (t) => {
  const copy = copySource(t);
  const caller = path.join(copy, 'src/routes/agents.js');
  const owner = path.join(copy, FACTORY);
  edit(copy, FACTORY, code => code.replace("  router.get('/api/agent/:id/background-tasks',", "  router.get('/api/factory-added', (req, res) => res.json([]));\n$&"));
  const callerCode = fs.readFileSync(caller, 'utf8');
  const ownerCode = fs.readFileSync(owner, 'utf8');
  assert.ok(callerCode.includes(FACTORY_CALL) && ownerCode.includes(FACTORY_HEAD), `要有 ${FACTORY_CALL} 和 ${FACTORY_HEAD}`);
  const errorsWith = (call, change = code => code) => {
    fs.writeFileSync(caller, callerCode.replace(FACTORY_CALL, call));
    fs.writeFileSync(owner, change(ownerCode));
    return check(scan(copy), tableRows(), null).sort();
  };
  const owned = tableRows().filter(row => row.file === FACTORY);
  assert.equal(owned.length, 2);
  const added = () => [say.unregistered(...at(placeOf(copy, FACTORY), '/api/factory-added'))];
  assert.deepEqual(errorsWith(FACTORY_CALL), added());
  assert.deepEqual(errorsWith("require('./background-tasks')({ router: new Map(), ...{ router }, manager, agentBroadcast, insertDirectMessage });"), added());
  const named = exported => code => code.replace(FACTORY_HEAD, `${exported}\n${FACTORY_HEAD.replace('module.exports = function', 'function')}`);
  assert.deepEqual(errorsWith(FACTORY_CALL, named('module.exports = backgroundTasks;')), added());
  assert.deepEqual(errorsWith("require('./background-tasks').backgroundTasks({ router, manager, agentBroadcast, insertDirectMessage });",
    named('module.exports = { backgroundTasks };')), added());
  const [first] = owned;
  assert.deepEqual(errorsWith(FACTORY_CALL, code => code.replace(`router.get('${first.path}',`, `router[process.env.VERB]('${first.path}',`)),
    [...added(), say.methodUnknown(...at(placeOf(copy, FACTORY), first.path))].sort());
  assert.deepEqual(errorsWith("require('./background-tasks')({ router, ...{ router: new Map() }, manager, agentBroadcast, insertDirectMessage });"),
    owned.map(row => `${TABLE} 第 ${row.line} 行：${FACTORY} 的 GET ${row.path} 源码里没有了，删掉这行`).sort());
  const unsure = () => ['/api/factory-added', ...owned.map(row => row.path)].map(route => say.unplaced(...at(placeOf(copy, FACTORY), route))).sort();
  for (const call of [
    "require('./background-tasks')({ router: new Map(), ...deps, manager, agentBroadcast, insertDirectMessage });",
    "require('./background-tasks')({ get router() { return router; }, manager, agentBroadcast, insertDirectMessage });",
    "require('./background-tasks')({ ['rou' + 'ter']: router, manager, agentBroadcast, insertDirectMessage });",
    "require('./background-tasks')({ __proto__: { router }, manager, agentBroadcast, insertDirectMessage });",
    "require('./background-tasks')(...[{ router, manager, agentBroadcast, insertDirectMessage }]);",
    `${PLAIN_CALL}require('./background-tasks').call(null, { router, manager, agentBroadcast, insertDirectMessage });`,
    `${PLAIN_CALL}new (require('./background-tasks'))({ router, manager, agentBroadcast, insertDirectMessage });`,
    `${PLAIN_CALL}[{ router, manager, agentBroadcast, insertDirectMessage }].forEach(require('./background-tasks'));`,
    "require('./background-tasks')({ router: (() => router)(), manager, agentBroadcast, insertDirectMessage });",
    "require('./background-tasks')({ router: manager ? router : null, manager, agentBroadcast, insertDirectMessage });",
  ]) assert.deepEqual(errorsWith(call), unsure(), call);
});






