'use strict';

const path = require('node:path');
const readline = require('node:readline');
const VoiceEngine = require('./voice-engine');
const { SAMPLE_RATE, VAD_WINDOW_SAMPLES, MAX_SENTENCE_MS } = require('./voice-tuning');

function loadNative() {
  const sherpa = require('sherpa-onnx-node');
  return {
    createVad(model) {
      return new sherpa.Vad({
        sileroVad: {
          model, threshold: 0.5, minSpeechDuration: 0.1,
          minSilenceDuration: 0.1, windowSize: VAD_WINDOW_SAMPLES,
          maxSpeechDuration: MAX_SENTENCE_MS / 1000,
        },
        sampleRate: SAMPLE_RATE, numThreads: 1, provider: 'cpu', debug: 0,
      }, 60);
    },
    async createRecognizer(config) {
      return sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          senseVoice: {
            model: path.join(config.modelDir, 'model.int8.onnx'),
            language: '', useInverseTextNormalization: 1,
          },
          tokens: path.join(config.modelDir, 'tokens.txt'),
          numThreads: 2, provider: 'cpu', debug: 0,
        },
      });
    },
  };
}

function runVoiceWorker() {
  const send = (message) => {
    const body = message.pcm ? { ...message, pcm: message.pcm.toString('base64') } : message;
    process.stdout.write(`${JSON.stringify(body)}\n`);
  };
  const engine = new VoiceEngine({ native: loadNative(), emit: send });
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === 'open') void engine.open(message.id, message);
    else if (message.type === 'audio') {
      try { engine.write(message.id, Buffer.from(message.pcm, 'base64')); }
      catch {
        send({ type: 'error', id: message.id, code: 'bad_audio', message: '送进来的声音格式不对。' });
      }
    } else if (message.type === 'flush') engine.flush(message.id);
    else if (message.type === 'close') engine.close(message.id);
  });
  const leave = () => process.exit(0);
  process.stdin.once('end', leave);
  process.stdin.once('close', leave);
  process.stdout.once('error', leave);
  process.on('uncaughtException', (error) => {
    send({ type: 'fatal', code: 'worker_crashed', message: error?.message || '语音子进程出错了。' });
    process.exit(1);
  });
  send({ type: 'ready', pid: process.pid });
}

module.exports = runVoiceWorker;

if (require.main === module) runVoiceWorker();