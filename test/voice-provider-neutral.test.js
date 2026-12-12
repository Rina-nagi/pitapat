'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const NAMED = /elevenlabs|eleven\s*labs|11\s*labs?|minimax|xi-api-key|(?<![a-z])scribe/i;
const REGISTRY = 'src/lib/voice-providers.js';
const UI = ['desktop/renderer/src', 'desktop/renderer/mobile'];
const CODE = /\.(?:js|jsx|mjs|cjs)$/;
const providers = require('../src/lib/voice-providers')();
const GENERIC = /^src\/lib\/(?:voice-[^/]+|workspace-voice|calls?|call-[^/]+|speech-text)\.js$|^src\/routes\/(?:voice|calls?)\.js$|^desktop\/renderer\/src\/call\//;

function filesUnder(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = `${directory}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(relative) : [relative];
  });
}

function genericVoiceFiles() {
  return [...filesUnder('src/lib'), ...filesUnder('src/routes'), ...filesUnder('desktop/renderer/src/call')]
    .filter(file => GENERIC.test(file) && file !== REGISTRY && CODE.test(file));
}

function modelIds() {
  return providers.flatMap(provider => Object.values(provider.catalog).flatMap(kind => kind.options.map(option => option.id)));
}

function modelHits(file, text, ids) {
  return text.split('\n').flatMap((line, index) => ids.filter(id => line.includes(id)).map(id => `${file}:${index + 1}: ${id}`));
}

test('认得出每一种点名写法，也放过 transcribe / describe', () => {
  for (const named of ['ElevenLabs', 'elevenlabs', 'Eleven Labs', '11lab', '11 labs', 'MiniMax', 'xi-api-key', "mode === 'scribe'", 'Scribe 转字']) {
    assert.match(named, NAMED, named);
  }
  for (const plain of ['transcribe', 'transcribeMs', 'describe', 'onlineQueue']) assert.doesNotMatch(plain, NAMED, plain);
});

test('语音的通用文件只读服务商描述，一行都不点某一家的名字', () => {
  const files = genericVoiceFiles();
  for (const expected of ['src/lib/voice-service.js', 'src/lib/voice-settings.js', 'src/lib/voice-listener.js',
    'src/lib/voice-engine.js', 'src/lib/workspace-voice.js', 'src/lib/call-session.js', 'src/routes/voice.js',
    'desktop/renderer/src/call/callSource.js', 'desktop/renderer/src/call/CallProblem.jsx']) {
    assert.ok(files.includes(expected), `扫的名单里要有 ${expected}`);
  }
  const hits = files.flatMap(file => fs.readFileSync(path.join(root, file), 'utf8').split('\n')
    .flatMap((line, index) => (NAMED.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])));
  assert.deepEqual(hits, []);
});

test('每家描述里会哪一样就有那一样的型号表，默认在表里，型号 id 两家不撞', () => {
  for (const provider of providers) {
    const kinds = [...(provider.canTranscribe ? ['stt'] : []), ...(provider.canSpeak ? ['tts'] : [])];
    assert.deepEqual(Object.keys(provider.catalog).sort(), kinds.sort(), provider.id);
    for (const kind of kinds) {
      const { default: fallback, options } = provider.catalog[kind];
      assert.ok(options.length > 0 && options.every(option => option.id && option.name), `${provider.id} ${kind}`);
      assert.ok(options.some(option => option.id === fallback), `${provider.id} ${kind} 的默认不在表里`);
    }
  }
  const ids = modelIds();
  assert.equal(new Set(ids).size, ids.length);
});

test('型号只写在那一家的描述里：语音通用文件和整个界面一处都不出现型号 id', () => {
  const ids = modelIds();
  const [sample] = ids;
  assert.deepEqual(modelHits('x.js', `form.set('model', '${sample}');`, ids), [`x.js:1: ${sample}`]);
  const files = [...new Set([...genericVoiceFiles(), ...UI.flatMap(filesUnder).filter(file => CODE.test(file))])];
  assert.ok(files.includes('desktop/renderer/src/call/CallScreen.jsx') && files.includes('src/lib/voice-settings.js'));
  const hits = files.flatMap(file => modelHits(file, fs.readFileSync(path.join(root, file), 'utf8'), ids));
  assert.deepEqual(hits, []);
});
