const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const VoiceService = require('../src/lib/voice-service');
const VoiceProcess = require('../src/lib/voice-process');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

function readPcm(file) {
  const wav = fs.readFileSync(file);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  let pcm;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const type = wav.toString('ascii', offset, offset + 4), size = wav.readUInt32LE(offset + 4);
    if (type === 'fmt ') {
      assert.equal(wav.readUInt16LE(offset + 8), 1);
      assert.equal(wav.readUInt16LE(offset + 10), 1);
      assert.equal(wav.readUInt32LE(offset + 12), 16000);
      assert.equal(wav.readUInt16LE(offset + 22), 16);
    }
    if (type === 'data') pcm = wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + size % 2;
  }
  assert.ok(pcm?.length);
  return pcm;
}

function rss(pid, directory) {
  if (process.platform !== 'win32') return Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) * 1024;
  const script = path.join(directory, 'rss.ps1');
  fs.writeFileSync(script, 'param([int]$TargetPid)\n(Get-Process -Id $TargetPid).WorkingSet64\n');
  return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, String(pid)], { encoding: 'utf8' }).trim());
}

for (const electron of [false, true]) {
  test(`真SenseVoice ${electron ? 'Electron' : 'Node'}：完整听入口喂zh.wav判停转字`, { timeout: 60000 }, async t => {
    const modelDir = process.env.VOICE_MODEL_DIR;
    if (!modelDir) return t.skip('未给 VOICE_MODEL_DIR，真模型格未跑；提供已下载的三份模型和zh.wav后再验。');
    if (electron && process.platform !== 'darwin') return t.skip('合同的Electron外部内存格在Mac跑。');
    const dir = temporaryRoot(t).root;
    const executable = electron ? path.join(__dirname, '../desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : process.execPath;
    const env = VoiceProcess.childEnvironment();
    if (electron) env.ELECTRON_RUN_AS_NODE = '1';
    const worker = new VoiceProcess({ executable, env, hostProcess: new EventEmitter() });
    const VoiceModels = require('../src/lib/voice-models');
    const models = new VoiceModels({ directory: modelDir });
    const service = new VoiceService({ tokenFile: path.join(dir, 'token'), worker, models });
    service.listener.modelDir = modelDir;
    t.after(async () => { for (const id of service.listener.sessions.keys()) service.listener.close(id); await worker.stop(); });
    const audio = readPcm(path.join(modelDir, 'zh.wav'));
    const result = await new Promise((resolve, reject) => {
      const session = service.open({ onEvent: event => {
        if (event.type === 'error') reject(new Error(event.message));
        if (event.type === 'status' && event.state === 'ready') {
          session.write(audio);
          session.write(Buffer.alloc(16000 * 2 * 2));
        }
        if (event.type === 'sentence') resolve(event);
      } });
    });
    assert.equal(result.text.replace(/[\p{P}\s]/gu, ''), '开饭时间早上9点至下午5点');
    assert.equal(result.engine, 'local');
    assert.ok(result.endMs > result.startMs);
    const memory = rss(worker.child.pid, dir);
    console.log(`VOICE_REAL_PASS runtime=${electron ? 'Electron' : 'Node'} text=${result.text} transcribe_ms=${result.transcribeMs} worker_rss_bytes=${memory}`);
  });
}
