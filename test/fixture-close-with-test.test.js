'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { cleanEnv, temporaryRoot, closeWithTest } = require('./server-cli-fixture.cjs');

test('这一格还在跑：只登记收尾，格结束时收一次', async t => {
  let closes = 0;
  await t.test('起后台的那一格', async inner => {
    await closeWithTest(inner, () => { closes++; });
    assert.equal(closes, 0, '还在跑就不当场收');
  });
  assert.equal(closes, 1, '那一格结束时登记的收尾跑了一次');
});

test('这一格已经结束：当场收一次，再抛出', async t => {
  let ended;
  await t.test('已经结束的那一格', inner => { ended = inner; });
  assert.equal(ended.signal.aborted, true);
  let closes = 0;
  await assert.rejects(closeWithTest(ended, async () => { closes++; }),
    error => error.cause === ended.signal.reason && /已经结束/.test(error.message));
  assert.equal(closes, 1);
});

// 子进程里一格先超时、函数体接着起一个真的同进程后台：收尾登记作废的话，监听着的 server 和后台计时器让子进程一直不退。
// 「还没退」从后起的后台返回那一刻才开始算，子进程起得多慢都不占这段余量；Node 22 的 --test-timeout 管整份文件，余量要远小于它。
const LATE_START = path.join(__dirname, 'linked-archive-move-fixture.cjs');
const SETTLED = '后起的后台已经返回';
const LATE_TEST = `const test = require('node:test');
const { backend } = require(${JSON.stringify(LATE_START)});
test('起后台之前这一格就超时了', { timeout: 200 }, async t => {
  await new Promise(resolve => setTimeout(resolve, 600));
  try { await backend(t, {}); } finally { console.log(${JSON.stringify(SETTLED)}); }
});
`;

test('一格超时以后才起好的后台当场关掉，测试进程自己退', { timeout: 60_000 }, async t => {
  const { root, home } = temporaryRoot(t);
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const file = path.join(root, 'late-start.test.js');
  fs.writeFileSync(file, LATE_TEST);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'clean-caller-env.js'), file],
    { cwd: path.join(__dirname, '..'), env: cleanEnv(home, { TMPDIR: tmp }), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  let timer;
  const closed = new Promise(resolve => child.once('close', code => resolve(code)));
  const stuck = new Promise(resolve => {
    const read = text => {
      output += text;
      if (!timer && output.includes(SETTLED)) timer = setTimeout(() => resolve('stuck'), 10_000);
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
  });
  const outcome = await Promise.race([closed, stuck]);
  clearTimeout(timer);
  if (outcome === 'stuck') {
    child.kill('SIGKILL');
    await closed;
  }
  assert.notEqual(outcome, 'stuck', `后起的后台返回 10 秒了子进程还没退，最后的输出：\n${output.slice(-2000)}`);
  assert.match(output, /test timed out after 200ms/, '那一格确实是先超时、后起的后台');
  assert.ok(output.includes(SETTLED), '后起的后台真的走到了返回那一步');
  assert.equal(outcome, 1);
});
