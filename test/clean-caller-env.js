// 测试不认调用者环境里的 MOUSECREW_*。
// 壳子窗口里干活的小机，进程环境里带着 App 给的 MOUSECREW_CONFIG / MOUSECREW_AGENTS；
// cli.test.js / crew-mcp.test.js 用 ...process.env 起子进程时会原样漏进去，
// CLI 于是读到 App 的真花名册，测试里的假名字不在上面，红 7 条。
// 这里把调用者给的 MOUSECREW_* 全部删掉、一个例外都不留：测试要用的值由测试
// spawn 时显式给（cli.test.js 的 MOUSECREW_TEST_SIGNAL 就是 runCli 的 options.env
// 显式传的，不依赖从调用者继承），所以不需要任何前缀豁免。
// 加载两处：package.json 的 test 脚本（--require，node --test 给每份测试文件的子进程也带上）；
// 直接 node --test 单跑也要隔离的测试文件，顶部 require 一次。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('./mock-timers-reset-positions');

for (const key of Object.keys(process.env)) {
  if (key.startsWith('MOUSECREW_')) {
    delete process.env[key];
  }
}

// 家也不认调用者的：直接 node --test 单跑时 HOME 是她的真家，换到默认号、找本机 pi、跑 gh 的测试
// 会往真家的 ~/.claude、~/.pi/agent、~/.local/state/gh 里写。每个进程钉一个现建的空家（照 test-run 的假家：
// 取真实路径，Mac 另钉 CFFIXED_USER_HOME，Windows 另钉 USERPROFILE / APPDATA / LOCALAPPDATA），
// 指到家外面的配置目录变量一律去掉、落回这个家里的默认位置；退出时删掉。
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-test-home-')));
process.env.HOME = home;
if (process.platform === 'darwin') process.env.CFFIXED_USER_HOME = home;
if (process.platform === 'win32') {
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  fs.mkdirSync(process.env.APPDATA, { recursive: true });
  fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
}
for (const key of ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
  delete process.env[key];
}
process.on('exit', () => {
  // Windows 上还开着的子进程占着里面的文件时删不掉，留下一个临时目录不碍事。
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});

// 本机 magpie 网关也不认：后台默认去 LocalMagpie 的固定端口认身份、拉模型清单，跑测试的这台机器上要是
// 真开着 magpie，用默认依赖起后台的测试就会读到这台机器真的模型清单，回包随机器、随负载（认身份限时 1 秒）变。
// 这个端口在本机上的请求一律当没开（照这台机器没装 magpie 时那样连不上）；要测 magpie 的注入假网关的地址。
const LocalMagpie = require('../src/lib/LocalMagpie');
const magpiePort = new URL(new LocalMagpie().baseUrl).port;
// 只拦认得出是这个地址的字符串、URL、Request；别的输入（能转成网址的对象、写错的地址）原样交给原生 fetch，
// 出错照旧是它返回的被拒 Promise，不在这里先解析、先抛。
const fetchBeforeIsolation = globalThis.fetch;
function localMagpieTarget(input) {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href
    : input instanceof Request ? input.url : null;
  if (href === null || !URL.canParse(href)) return null;
  const url = new URL(href);
  return url.port === magpiePort && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? url : null;
}
globalThis.fetch = function fetchWithoutLocalMagpie(input, init) {
  const url = localMagpieTarget(input);
  if (url) {
    const refused = Object.assign(new Error(`Test isolation: local magpie at ${url.host} treated as not running`),
      { code: 'ECONNREFUSED' });
    return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: refused }));
  }
  return fetchBeforeIsolation.call(this, input, init);
};

const { kimiQuota } = require('../src/lib/kimi-quota');
const { codexQuota } = require('../src/lib/codex-quota');
const { kiroQuota } = require('../src/lib/kiro-quota');
const blockedQuota = new Map([
  [kimiQuota, 'Test isolation: default Kimi quota source used; inject a fake deps.kimiQuota'],
  [codexQuota, 'Test isolation: default Codex quota source used; inject a fake deps.codexQuota'],
  [kiroQuota, 'Test isolation: default Kiro quota source used; inject a fake deps.acpQuotas.kiro'],
]);
const quotaAttempts = new Map();
for (const [source, message] of blockedQuota) {
  for (const method of source === codexQuota ? ['get', 'consumeResetCredit'] : ['get']) {
    source[method] = () => {
      quotaAttempts.set(message, (quotaAttempts.get(message) || 0) + 1);
      throw new Error(message);
    };
  }
}
process.on('exit', () => {
  for (const [message, attempts] of quotaAttempts) {
    console.error(`${message} (${attempts} attempts blocked before credentials, process launch, or HTTP)`);
    process.exitCode = 1;
  }
});
