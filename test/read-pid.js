const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

// pid 文件是「开好文件 → 写 → 关」三步，机器忙的时候能看见开好还没写进去的那一瞬；
// 那时内容是空串，Number('') 是 0，而 kill(0, …) 打的是自己整个进程组，kill(0, 0) 永远「活着」。
// 写的一方一律写「pid + 换行」，读到换行才算写完：只读到前半截数字也接着等，⛔ 拿去发信号。
// 限时内读不出就让这条测试失败，⛔ 交出 0 或 NaN。
// delay 在加载时就拿到手：测试打开假计时器以后换掉的是全局 setTimeout，这里照样按真时间等。
async function readPid(file, message) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (/^[1-9]\d*\n$/.test(text)) return Number(text);
    await delay(20);
  }
  assert.fail(message);
}

module.exports = { readPid };
