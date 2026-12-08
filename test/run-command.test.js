const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const runCommand = require('../src/lib/run-command');

const node = (code, options = {}) => runCommand(process.execPath, ['-e', code], { timeout: 5000, ...options });

test('一次性命令：读完整 stdin，分别回 stdout、stderr，传入 cwd 与 env', async () => {
  const cwd = __dirname;
  const env = { ...process.env, MOU_COMMAND_TEST: 'fixture' };
  const code = `process.stdin.pipe(process.stdout);
    process.stderr.write(JSON.stringify([process.cwd(), process.env.MOU_COMMAND_TEST]));`;
  const { stdout, stderr } = await node(code, { input: 'hello 世界', cwd, env });
  assert.equal(stdout, 'hello 世界');
  assert.deepEqual(JSON.parse(stderr), [cwd, 'fixture']);
});

test('非 0 退出保留退出码与 stderr，不当成成功', async () => {
  await assert.rejects(node("process.stderr.write('no'); process.exitCode = 7"), {
    code: 7, exitCode: 7, stderr: 'no',
  });
});

test('子进程不读完就退出，stdin 的 EPIPE 或 EOF 不盖掉成功退出', async () => {
  assert.deepEqual(await node("process.stdout.write('done')", { input: Buffer.alloc(8 * 1024 * 1024) }),
    { stdout: 'done', stderr: '' });
});

test('到点杀掉单个子进程，拒绝时从系统回读进程已经没了', async () => {
  const code = `process.on('SIGTERM', () => {});
    process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);`;
  await assert.rejects(node(code, { timeout: 2000 }), error => {
    assert.equal(error.code, 'ETIMEDOUT');
    const pid = Number(error.stdout);
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    return true;
  });
});

test('找不到命令保留 ENOENT，预先取消则不启动命令', async () => {
  const missing = path.join(__dirname, 'run-command-fixture-does-not-exist');
  await assert.rejects(runCommand(missing, [], { timeout: 5000 }), { code: 'ENOENT' });
  await assert.rejects(runCommand(missing, [], { timeout: 5000, signal: AbortSignal.abort() }), { code: 'ABORT_ERR' });
});

test('限时没有默认值，输出超上限也拒绝', async () => {
  await assert.rejects(runCommand(process.execPath, ['-e', ''], {}), { code: 'INVALID_TIMEOUT' });
  await assert.rejects(node("process.stdout.write('abc')", { maxBuffer: 2 }), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
});

test('省略输出上限时保留 Node 默认值，显式上限仍可覆盖', async () => {
  const code = "process.stdout.write('a'.repeat(1_100_000))";
  await assert.rejects(node(code), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  assert.equal((await node(code, { maxBuffer: 2 * 1024 * 1024 })).stdout.length, 1_100_000);
});
