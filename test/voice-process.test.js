const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const readline = require('node:readline');
const VoiceProcess = require('../src/lib/voice-process');
const ResidentProcess = require('../kit/core/background/ResidentProcess');
const verifyVoiceRuntime = require('../desktop/scripts/verify-voice-runtime.cjs');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const root = path.resolve(__dirname, '..');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function until(check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('condition did not arrive before deadline');
}

test('真语音子进程不用模型能载sherpa，起停不经Git Bash', async () => {
  const result = await verifyVoiceRuntime({ root });
  assert.equal(result.native, true);
});

test('启动失败、非预期退出分得清，下一路可重起', async t => {
  const host = new EventEmitter();
  const bad = new VoiceProcess({ executable: path.join(temporaryRoot(t).root, 'missing'), hostProcess: host });
  await assert.rejects(bad.ensure(), error => error.code === 'ENOENT');
  bad.executable = process.execPath;
  await bad.ensure();
  const old = bad.child.pid;
  const failed = once(bad, 'worker-error');
  process.kill(old, 'SIGKILL');
  await failed;
  await bad.ensure();
  assert.notEqual(bad.child.pid, old);
  await bad.stop();
});

test('flush 从后台经语音子进程送到 engine，收尾那句照常吐回来', async t => {
  const dir = temporaryRoot(t).root;
  const script = path.join(dir, 'flush-worker.js');
  fs.writeFileSync(script, `
const VoiceEngine = require(${JSON.stringify(path.join(root, 'src/lib/voice-engine.js'))});
VoiceEngine.prototype.open = async function (id) { this.emit({ type: 'opened', id }); };
VoiceEngine.prototype.flush = function (id) { this.emit({ type: 'segment', id, utterance: 1, startMs: 0, endMs: 9 }); };
require(${JSON.stringify(path.join(root, 'src/lib/voice-worker.js'))})();
`);
  const voice = new VoiceProcess({ executable: process.execPath, script, hostProcess: new EventEmitter() });
  t.after(() => voice.stop());
  await voice.ensure();
  await voice.open('one', { mode: 'vad' });
  const segment = once(voice, 'segment');
  await voice.flush('one');
  const [message] = await segment;
  assert.equal(message.id, 'one');
  assert.equal(message.endMs, 9);
});

test('真后台被SIGKILL后语音子进程自己退出，命令行与实际环境没有key或App令牌', async t => {
  const dir = temporaryRoot(t).root;
  const probe = path.join(dir, 'child.cjs'), parent = path.join(dir, 'parent.cjs');
  fs.writeFileSync(probe, `setInterval(()=>{},1000);process.stdout.write(JSON.stringify({type:'probe', clean:!process.env.ELEVENLABS_API_KEY && !process.env.MOUSECREW_TOKEN && !process.argv.some(x=>x.includes('secret-marker'))})+'\\n'); require(${JSON.stringify(path.join(root, 'src/lib/voice-worker'))})();`);
  fs.writeFileSync(parent, `const VoiceProcess=require(${JSON.stringify(path.join(root, 'src/lib/voice-process'))});const w=new VoiceProcess({script:${JSON.stringify(probe)}});w.on('probe',m=>process.stdout.write(JSON.stringify(m)+'\\n'));w.ensure().then(()=>process.stdout.write(JSON.stringify({type:'pid',pid:w.child.pid})+'\\n'));`);
  const proc = spawn(process.execPath, [parent], { env: { ...VoiceProcess.childEnvironment(), ELEVENLABS_API_KEY: 'secret-marker-key', MOUSECREW_TOKEN: 'secret-marker-token' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], errors = [];
  const lines = readline.createInterface({ input: proc.stdout });
  lines.on('line', line => messages.push(JSON.parse(line)));
  proc.stderr.on('data', bytes => errors.push(bytes.toString()));
  let child;
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); if (child && alive(child)) process.kill(child, 'SIGKILL'); });
  await until(() => messages.some(item => item.type === 'pid'));
  child = messages.find(item => item.type === 'pid').pid;
  assert.equal(messages.find(item => item.type === 'probe').clean, true);
  assert.equal(alive(child), true);
  proc.kill('SIGKILL');
  await once(proc, 'exit');
  await until(() => !alive(child));
  assert.deepEqual(errors, []);
});

test('常驻原语接住EPIPE和Windows EOF，不会冒出无人接的stdin错误', async () => {
  for (const code of ['EPIPE', 'EOF']) {
    const child = new EventEmitter(); child.stdin = new EventEmitter(); child.stdin.writable = false;
    const resident = new ResidentProcess(child);
    const seen = once(resident, 'stdin-error');
    child.stdin.emit('error', Object.assign(new Error('closed'), { code }));
    assert.equal((await seen)[0].code, code);
    await assert.rejects(resident.write('x'), error => error.code === code);
  }
});

test('出包原生件核对：独立包目录里装上绿、拿掉红', async t => {
  const dir = temporaryRoot(t).root;
  const staged = path.join(dir, 'packaged');
  const platform = `sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
  for (const part of ['src/lib', 'kit/core/background', `node_modules/${platform}`, 'node_modules/sherpa-onnx-node']) {
    const source = path.join(root, part);
    if (part === 'src/lib') {
      fs.mkdirSync(path.join(staged, part), { recursive: true });
      for (const file of ['voice-process.js', 'voice-worker.js', 'voice-engine.js', 'voice-tuning.js']) fs.copyFileSync(path.join(source, file), path.join(staged, part, file));
    } else fs.cpSync(source, path.join(staged, part), { recursive: true });
  }
  const executable = process.platform === 'darwin' ? path.join(root, 'desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : process.execPath;
  const options = { root: staged, executable, electron: process.platform === 'darwin' };
  await verifyVoiceRuntime(options);
  const native = path.join(staged, `node_modules/${platform}`);
  fs.renameSync(native, native + '.removed');
  await assert.rejects(verifyVoiceRuntime(options));
});
