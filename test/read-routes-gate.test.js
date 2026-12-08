const { test } = require('node:test');
const {
  GET,
  ROOT,
  afterRouter,
  assert,
  at,
  check,
  copySource,
  edit,
  forkRows,
  legacyFileWithRouter,
  placeOf,
  say,
  scan,
  tableRows,
} = require('./read-routes-gate-fixture.cjs');

test('后台每条 GET 路由都登在 read-routes.tsv 里，legacy 每行带上限、不比分叉那版多欠', () => {
  const errors = check(scan(ROOT), tableRows(), forkRows());
  assert.equal(errors.length, 0, errors.join('\n'));
});
test('路由文件里新加一条平常写法的 GET 不登记就红，报那一行', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter("  router.get('/api/x', (req, res) => res.json([]));"));
  assert.deepEqual(check(scan(copy), tableRows(), null), [say.unregistered(...at(placeOf(copy, file), '/api/x'))]);
});
test('Map#get、this.get、参数遮蔽成普通对象的 router.get 不算路由', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    "  new Map().get('/api/x');",
    "  (function probe() { return this.get('/api/x'); }).call(new Map());",
    "  const shadowed = (router) => router.get('/api/x');",
    '  shadowed(new Map());',
    '  router.get(process.env.SETTING);',
    '  const settingOf = (app) => app.get(process.env.SETTING);',
    '  settingOf(router);',
  ].join('\n')));
  assert.deepEqual(check(scan(copy), tableRows(), null), []);
});
test('路由对象当参数传进来的往回一层认调用点，.route() 串着的也认；认不出、路径不是字面量都红并报行号', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    "  const mount = ({ router: target }) => target.get('/api/passed', (req, res) => res.json({}));",
    '  mount({ router });',
    "  const lost = (target) => target.get('/api/lost', (req, res) => res.json({}));",
    "  require('../lib/list-page').get('/api/module', (req, res) => res.json({}));",
    "  router.route('/api/chained').get((req, res) => res.json({}));",
    "  router.get(`/api/${'built'}`, (req, res) => res.json({}));",
  ].join('\n')));
  const place = placeOf(copy, file);
  assert.deepEqual(check(scan(copy), tableRows(), null).sort(), [
    say.unplaced(...at(place, '/api/lost')),
    say.unplaced(...at(place, '/api/module')),
    say.unregistered(...at(place, '/api/passed')),
    say.unregistered(...at(place, '/api/chained')),
    say.notLiteral(place("'built'")),
  ].sort());
});
test('先声明后赋值、从参数解构或取属性的路由对象照样认；来历认不出的红并报行号', (t) => {
  const copy = copySource(t);
  const file = legacyFileWithRouter(copy);
  edit(copy, file, afterRouter([
    '  let late;',
    '  late = express.Router();',
    "  late.get('/api/late', (req, res) => res.json({}));",
    "  const viaDeps = (deps) => { const { router: target } = deps; target.get('/api/deps', (req, res) => res.json({})); };",
    '  viaDeps({ router });',
    "  const viaMember = (deps) => deps.router.get('/api/member', (req, res) => res.json({}));",
    '  viaMember({ router });',
    '  const holder = {};',
    '  const { inner } = holder;',
    "  inner.get('/api/inner', (req, res) => res.json({}));",
    '  let vague = null;',
    '  vague = holder.router;',
    "  vague.get('/api/vague', (req, res) => res.json({}));",
    "  for (const each of [router]) each.get('/api/each', (req, res) => res.json({}));",
    "  const viaCall = (require) => { const made = require('express'); return made.get('/api/made'); };",
    '  viaCall(() => new Map());',
  ].join('\n')));
  const place = placeOf(copy, file);
  assert.deepEqual(check(scan(copy), tableRows(), null).sort(), [
    say.unregistered(...at(place, '/api/late')),
    say.unregistered(...at(place, '/api/deps')),
    say.unregistered(...at(place, '/api/member')),
    say.unplaced(...at(place, '/api/inner')),
    say.unplaced(...at(place, '/api/vague')),
    say.unplaced(...at(place, '/api/each')),
    say.unplaced(...at(place, '/api/made')),
  ].sort());
});






