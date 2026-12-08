// 只干一件事：把被测进程里的「绑默认端口 8787」换成别的端口，默认换成 0；
// 设了 DEFAULT_PORT_STANDIN 就换成那个端口。
//
// 8787 是整台机器共用的：同时跑的几份测试、本机正在用的后台都可能拿着它，测试谁去占它都会撞上谁。
// 没有配置时 CLI 先试 8787、被占才挑空口，所以要测这条路的测试只能在被测进程里把 8787 换掉：
// - test/windows-server-token.test.js 第一条要从「目录不存在」起，不能先放配置；不设变量，绑 0。
// - test/server-cli-3.test.js「8787 被占」那条自己先占一个空口，把它设成 DEFAULT_PORT_STANDIN，
//   被测进程试「8787」时撞的就是测试手里那个口。
//
// 换的是 Node 自己的 net.Server.prototype.listen，产品一个字不改：不设变量时 config.json 照旧写 8787。
// 哪天产品换了监听的写法、这个钩子不再生效，两份测试里「server.json 的 port 是正数且 ≠ 8787」
// 的断言会当场红，不会悄悄绑回 8787。
const net = require('node:net');

const DEFAULT_PORT = 8787;
const STAND_IN = Number(process.env.DEFAULT_PORT_STANDIN || 0);
const listen = net.Server.prototype.listen;

net.Server.prototype.listen = function listenOnStandInPort(...args) {
  const first = args[0];
  if (first === DEFAULT_PORT) {
    args[0] = STAND_IN;
  } else if (Array.isArray(first) && first[0] === DEFAULT_PORT) {
    args[0] = [STAND_IN, ...first.slice(1)];
  } else if (first && typeof first === 'object' && first.port === DEFAULT_PORT) {
    args[0] = { ...first, port: STAND_IN };
  }
  return listen.apply(this, args);
};
