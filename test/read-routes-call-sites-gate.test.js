const { test } = require('node:test');
const {
  GET,
  RESPOND,
  afterRouter,
  assert,
  at,
  check,
  copySource,
  edit,
  legacyFileWithRouter,
  placeOf,
  say,
  scan,
  tableRows,
} = require('./read-routes-gate-fixture.cjs');

test('调用点不全（.call、new、当回调传、放进数组）、参数带默认值、展开传参、对象是三元的都认不出，报红带行号', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    `  (router.stack ? router : null).get('/api/cond', ${RESPOND});`,
    `  function calledLater({ router: target }) { target.get('/api/called', ${RESPOND}); }`,
    '  calledLater({ router: new Map() });',
    '  calledLater.call(null, { router });',
    `  function Made({ router: target }) { target.get('/api/newed', ${RESPOND}); }`,
    '  Made({ router: new Map() });',
    '  new Made({ router });',
    `  const handed = ({ router: target }) => target.get('/api/handed', ${RESPOND});`,
    '  handed({ router: new Map() });',
    '  [{ router }].forEach(handed);',
    `  const relayed = ({ router: target }) => target.get('/api/relayed', ${RESPOND});`,
    '  let relay = relayed;',
    '  relay = () => null;',
    '  relayed({ router: new Map() });',
    '  relay({ router });',
    `  const second = (first, { router: target }) => target.get('/api/second-arg', ${RESPOND});`,
    '  second(...[null], { router });',
    `  const kept = ({ router: target }) => target.get('/api/kept', ${RESPOND});`,
    '  const holders = [kept];',
    '  kept({ router });',
    `  const defaulted = ({ router: target } = {}) => target.get('/api/defaulted', ${RESPOND});`,
    '  defaulted({ router });',
    `  const spreadArgs = ({ router: target }) => target.get('/api/spread-args', ${RESPOND});`,
    '  spreadArgs(...[{ router }]);',
  ].join('\n')));
  const place = placeOf(copy, file);
  assert.deepEqual(check(scan(copy), tableRows(), null).sort(),
    ['/api/cond', '/api/called', '/api/newed', '/api/handed', '/api/relayed', '/api/second-arg', '/api/kept', '/api/defaulted', '/api/spread-args']
      .map(route => say.unplaced(...at(place, route))).sort());
});
test('方法名是变量的、.all、写在常量里的路径都认；方法名认不出、路径有两个值的红', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    `  for (const verb of ['get', 'post']) router[verb]('/api/each-verb', ${RESPOND});`,
    "  const VERB = 'get';",
    `  router[VERB]('/api/verb', ${RESPOND});`,
    `  router.all('/api/everything', ${RESPOND});`,
    "  const PATH_ONE = '/api/const';",
    `  router.get(PATH_ONE, ${RESPOND});`,
    `  for (const verb of ['post', 'delete']) router[verb]('/api/no-get', ${RESPOND});`,
    `  router[process.env.VERB]('/api/vague-verb', ${RESPOND});`,
    "  let grown = 'g';",
    "  grown += 'et';",
    `  router[grown]('/api/grown', ${RESPOND});`,
    "  let twice = '/api/one';",
    "  twice = '/api/two';",
    `  router.get(twice, ${RESPOND});`,
    `  const dynamic = ({ router: target }, where) => target.get(where, ${RESPOND});`,
    '  dynamic({ router }, process.env.WHERE);',
  ].join('\n')));
  const place = placeOf(copy, file);
  assert.deepEqual(check(scan(copy), tableRows(), null).sort(), [
    say.unregistered(...at(place, '/api/each-verb')),
    say.unregistered(...at(place, '/api/verb')),
    say.unregistered(...at(place, '/api/everything')),
    say.unregistered(place('router.get(PATH_ONE'), '/api/const'),
    say.methodUnknown(...at(place, '/api/vague-verb')),
    say.methodUnknown(...at(place, '/api/grown')),
    say.notLiteral(place('router.get(twice')),
    say.notLiteral(place('const dynamic = ')),
  ].sort());
});
test('.route() 后面串着别的方法、路由上接着串、new express.Router()、||= 都认；预先声明的 for…of、单独拿出来的 GET 方法红', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    `  router.route('/api/chain').post(${RESPOND}).get(${RESPOND});`,
    `  router.get('/api/first', ${RESPOND}).get('/api/second', ${RESPOND});`,
    '  const made = new express.Router();',
    `  made.get('/api/new', ${RESPOND});`,
    '  let lazy;',
    '  lazy ||= express.Router();',
    `  lazy.get('/api/lazy', ${RESPOND});`,
    '  let looped;',
    `  for (looped of [router]) looped.get('/api/looped', ${RESPOND});`,
    `  router.get.call(router, '/api/called-get', ${RESPOND});`,
    '  const { get: grab } = router;',
    `  const grabbing = ({ get }) => get.call(null, '/api/grabbed', ${RESPOND});`,
    '  grabbing(router);',
    `  router.route(process.env.ROUTE).get(${RESPOND});`,
    `  const onRoute = (route) => route.get(${RESPOND});`,
    "  onRoute(router.route('/api/routed'));",
    `  someRouter.route('/api/far-route').get(${RESPOND});`,
  ].join('\n')));
  const place = placeOf(copy, file);
  assert.deepEqual(check(scan(copy), tableRows(), null).sort(), [
    say.unregistered(...at(place, '/api/chain')),
    say.unregistered(...at(place, '/api/first')),
    say.unregistered(...at(place, '/api/second')),
    say.unregistered(...at(place, '/api/new')),
    say.unregistered(...at(place, '/api/lazy')),
    say.unplaced(...at(place, '/api/looped')),
    say.detached(place('router.get.call(')),
    say.detached(place('const { get: grab }')),
    say.detached(place('const grabbing = ')),
    say.notLiteral(place('router.route(process.env.ROUTE)')),
    say.notLiteral(place('const onRoute = ')),
    say.unplaced(...at(place, '/api/far-route')),
  ].sort());
});






