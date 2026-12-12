const path = require('node:path');

async function verifyVoiceRuntime({ root, executable = process.execPath, electron = false }) {
  const VoiceProcess = require(path.join(root, 'src/lib/voice-process.js'));
  const host = new (require('node:events').EventEmitter)();
  const env = VoiceProcess.childEnvironment();
  if (electron) env.ELECTRON_RUN_AS_NODE = '1';
  const worker = new VoiceProcess({ executable, env, hostProcess: host });
  try {
    await worker.ensure();
    if (!Number.isInteger(worker.child?.pid)) throw new Error('语音子进程没有报到。');
    console.log(`VOICE_RUNTIME_PASS native=true pid=${worker.child.pid} models=false`);
    return { native: true, models: false };
  } finally { await worker.stop(); }
}

module.exports = verifyVoiceRuntime;

if (require.main === module) {
  verifyVoiceRuntime({ root: path.resolve(__dirname, '../..') }).catch(() => {
    console.error('VOICE_RUNTIME_FAIL 语音子进程起不来，或 sherpa 原生库载不进来。');
    process.exitCode = 1;
  });
}
