const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { readPid } = require('./read-pid');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('readPid：文件先没有、再空着，写进真 pid 以后交出那个数', async (t) => {
  const file = path.join(tmpdir(t), 'child.pid');
  const timers = [
    setTimeout(() => fs.writeFileSync(file, ''), 60),
    setTimeout(() => fs.writeFileSync(file, `${process.pid}\n`), 240),
  ];
  t.after(() => timers.forEach(clearTimeout));
  assert.equal(await readPid(file, 'child pid never became readable'), process.pid);
});

test('readPid：一直空、一直不是正整数、一直没写到换行 ⇒ 这条测试判失败，⛔ 交出 0', { timeout: 15_000 }, async (t) => {
  const dir = tmpdir(t);
  await Promise.all(['', 'not-a-pid\n', '0\n', '-1\n', `${process.pid}`].map(async (content, index) => {
    const file = path.join(dir, `stuck-${index}.pid`);
    fs.writeFileSync(file, content);
    await assert.rejects(readPid(file, `stuck pid ${index} never became readable`),
      error => error instanceof assert.AssertionError && error.message === `stuck pid ${index} never became readable`);
  }));
});

test('readPid：等 pid 完整写完（数字加换行）才交出，只有数字时接着等', async (t) => {
  const file = path.join(tmpdir(t), 'pid');
  fs.writeFileSync(file, '');
  let reported = false;
  const pending = readPid(file, 'pid never became readable').then(pid => { reported = true; return pid; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reported, false);
  fs.writeFileSync(file, String(process.pid));
  await delay(40);
  assert.equal(reported, false);
  fs.appendFileSync(file, '\n');
  assert.equal(await pending, process.pid);
});

test('readPid：测试开着假计时器（setTimeout）也按真时间等', { timeout: 10_000 }, async (t) => {
  const file = path.join(tmpdir(t), 'child.pid');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const written = delay(100).then(() => fs.writeFileSync(file, `${process.pid}\n`));
  assert.equal(await readPid(file, 'pid never became readable under mocked setTimeout'), process.pid);
  await written;
});
