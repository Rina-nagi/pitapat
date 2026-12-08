const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRoutes } = require('../src/lib/api-v1');
const { phonePathForbidden } = require('../src/lib/require-token');
const { bootV1 } = require('./api-v1-fixture.cjs');
const { MODES, routesOf } = require('./api-v1-routes-gate-fixture.cjs');
const { loadReaders } = require('./renderer-import-graph.cjs');
const { scanMobile, readDesk, checkRoutes } = require('./renderer-api-v1-gate-scan.cjs');

const repoRoot = path.join(__dirname, '..');
const DESK = 'test/fixtures/api-v1-desktop-only.tsv';
const MINI = 'test/fixtures/renderer-api-v1-gate';
const MINI_DESK = `${MINI}/desk.tsv`;

let readersOnce, routesOnce;
const readers = () => (readersOnce ??= loadReaders(repoRoot));
const backendRoutes = t => (routesOnce ??= (async () => {
  const found = new Set();
  for (const [, config] of MODES) routesOf((await bootV1(t, undefined, config)).ctx.app._router.stack, found);
  return found;
})());

async function check(t, root, deskFile, deskLabel = deskFile) {
  const scan = await scanMobile(root, await readers());
  const desk = readDesk(path.join(repoRoot, deskFile), deskLabel);
  return { scan, ...checkRoutes(scan, { routes: await backendRoutes(t), rows: readRoutes(), desk, deskLabel, forbidden: phonePathForbidden }) };
}

const at = (file, line) => `desktop/renderer/src/${file}:${line}`;

test('renderer-api-v1-gate：手机够得到的代码里写出来的每个后台口子，都在 v1 名单、只桌面表或手机钥匙挡着里（按路径对，同一路径后台每个方法都要归；认得出字面地址和同一份文件里箭头函数拼出来的前缀，跨文件传进来、运行时拼的看不见，由手机界面测试的假后台守）', async t => {
  const { scan, errors, candidates } = await check(t, repoRoot, DESK);
  assert.ok(scan.files.includes('mobile/main.jsx') && scan.files.includes('mobile/push-worker.js'), '没从手机入口走起来');
  assert.deepEqual(errors, [], errors.join('\n'));
  assert.ok(['list', 'desk', 'blocked'].every(kind => candidates.some(item => item.kind === kind)), '名单、只桌面表、手机钥匙挡着三样里有一样一个都没归到，多半是哪样没读到');
});

test('小树：每种地址写法认成哪个口子、报在文字所在那一行；认不出的红在那一行', async () => {
  const scan = await scanMobile(path.join(repoRoot, MINI), await readers());
  assert.deepEqual(scan.files, ['mobile/main.jsx', 'src/Panel.jsx', 'src/conditional.js', 'src/constPath.js', 'src/deepConst.js', 'src/fake.js', 'src/helperPath.js', 'src/host.js',
    'src/lazy.js', 'src/letPath.js', 'src/multiline.js', 'src/plain.js', 'src/prefix.js', 'src/segments.js', 'src/unlisted.js', 'src/unreadable.js']);
  const found = [...new Set(scan.addresses.map(item => `${item.file}:${item.line} ${item.text}`))].sort();
  assert.deepEqual(found, [
    `${at('Panel.jsx', 5)} /api/agents/{id}/avatar`,
    `${at('Panel.jsx', 6)} /api/profile/avatar`,
    `${at('conditional.js', 1)} /api/agent/{id}/attachment`,
    `${at('conditional.js', 1)} /api/group/attachment`,
    `${at('conditional.js', 2)} /api/meetings`,
    `${at('constPath.js', 2)} /api/orders/{id}`,
    `${at('constPath.js', 3)} /api/orders/{id}/accept`,
    `${at('deepConst.js', 35)} /api/agents/status`,
    `${at('fake.js', 1)} /api/no-such-thing/x`,
    `${at('helperPath.js', 1)} /api/orders/{id}`,
    `${at('helperPath.js', 2)} /api/orders/{id}/accept`,
    `${at('host.js', 1)} /api/phone/pair`,
    `${at('lazy.js', 1)} /api/agent/{id}/shell/abort`,
    `${at('letPath.js', 2)} /api/orders/{id}`,
    `${at('multiline.js', 2)} /api/group/attachment`,
    `${at('multiline.js', 3)} /api/agent/{id}/attachment`,
    `${at('plain.js', 1)} /api/agents/status`,
    `${at('segments.js', 1)} /api/agents/{id}/avatar`,
    `${at('segments.js', 2)} /api/agent/{id}/{…}`,
    `${at('unlisted.js', 1)} /api/agents/presence`,
  ]);
  assert.deepEqual(scan.problems, [
    `${at('deepConst.js', 11)} 认不出的地址写法：\`\${c1}\` 一层套一层超过 8 层，认不到底`,
    `${at('deepConst.js', 22)} 认不出的地址写法：\`\${t1}\` 一层套一层超过 8 层，认不到底`,
    `${at('deepConst.js', 23)} 认不出的地址写法：\`\${t1}\` 一层套一层超过 8 层，认不到底`,
    `${at('deepConst.js', 36)} 认不出的地址写法：\`\${loopB}\` 绕回了自己，认不到底`,
    `${at('deepConst.js', 37)} 认不出的地址写法：\`\${loopA}\` 绕回了自己，认不到底`,
    `${at('deepConst.js', 51)} 认不出的地址写法：一条地址拼了 1024 截以上`,
    `${at('letPath.js', 3)} 认不出的地址写法：\`\${path}\` 认到的是 let，不是 const，认不出它拼出来的地址`,
    `${at('unreadable.js', 1)} 一段里半截写死半截表达式（/api/agents/x-{…}），认不出是哪个口子`,
    `${at('unreadable.js', 2)} 用 + 拼的地址认不出：改成一条模板串`,
    `${at('unreadable.js', 3)} 写死了 v1 地址（/api/v1/agents/status）：调用方照旧写内部地址 /api/…，前缀在出口换`,
    `${at('unreadable.js', 4)} 用 + 拼的地址认不出：改成一条模板串`,
    `${at('unreadable.js', 5)} 用 + 拼的地址认不出：改成一条模板串`,
    `${at('unreadable.js', 7)} 认不出的地址写法：一条地址拼出了 64 种以上写法`,
  ]);
});

test('小树：后台没有的口子红；不在名单和只桌面表、手机钥匙又不挡的红；只桌面表盖住的、名单盖住的不红；只桌面表过期、和名单重了红在表的那一行', async t => {
  const { errors } = await check(t, path.join(repoRoot, MINI), MINI_DESK);
  const about = name => errors.filter(line => line.includes(name));
  assert.deepEqual(about('src/fake.js'), [`${at('fake.js', 1)} /api/no-such-thing/x → 三种家的后台都没有这个口子：写错了，或者不是口子`]);
  assert.deepEqual(about('src/unlisted.js'), [`${at('unlisted.js', 1)} /api/agents/presence → POST /api/agents/presence：不在 v1 名单、只桌面表里，手机钥匙也不挡 ⇒ 手机真用就进 src/lib/api-v1-routes.tsv（v1 只加不改）；只有桌面点得到、或动态段展开出来手机不发的，进只桌面表写原因`]);
  assert.deepEqual(about('src/lazy.js'), []);
  assert.deepEqual(about('src/plain.js'), []);
  assert.deepEqual(about('src/host.js'), []);
  assert.deepEqual(about('src/helperPath.js'), []);
  assert.ok(!errors.some(line => line.includes('POST /api/agents/presence') && line.includes('segments.js')), '`${encodeURIComponent(id)}` 那段只对后台的参数段');
  assert.deepEqual(about('desk.tsv'), [
    `${MINI_DESK}:4 GET /api/agents/status 已经在 v1 名单里，只桌面表别再登`,
    `${MINI_DESK}:3 PUT /api/agents/:id/stale-row 过期：手机够得到的代码里已经没有地址会打到它，从只桌面表划掉`,
  ]);
});

test('只桌面表写坏了红在表的那一行，⛔ 当空表放行', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-api-v1-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['method\tpath\n', ['坏表:1 表头不是「method<Tab>path<Tab>reason」，只桌面表读不出']],
    ['method\tpath\treason\nPOST\t/api/agent/:id/shell/abort\n', ['坏表:2 不是三列']],
    ['method\tpath\treason\nFETCH\t/api/agent/:id/shell/abort\t原因\n', ['坏表:2 方法或路径认不出：FETCH /api/agent/:id/shell/abort']],
    ['method\tpath\treason\nPOST\t/api/agent/:id/shell/abort\t \n', ['坏表:2 POST /api/agent/:id/shell/abort 没写原因']],
  ];
  for (const [text, expected] of cases) {
    const file = path.join(dir, 'desk.tsv');
    fs.writeFileSync(file, text);
    const { errors } = await check(t, path.join(repoRoot, MINI), path.relative(repoRoot, file), '坏表');
    assert.deepEqual(errors, expected, text);
  }
});
