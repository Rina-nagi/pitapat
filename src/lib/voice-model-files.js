'use strict';

const MODELSCOPE = 'https://modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master';
const HUGGINGFACE = 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main';
const GITHUB_VAD = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';

const FILES = Object.freeze([
  Object.freeze({
    name: 'model.int8.onnx', bytes: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    sources: Object.freeze([
      Object.freeze({ name: 'ModelScope', url: `${MODELSCOPE}/model.int8.onnx` }),
      Object.freeze({ name: 'HuggingFace', url: `${HUGGINGFACE}/model.int8.onnx` }),
    ]),
  }),
  Object.freeze({
    name: 'tokens.txt', bytes: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    sources: Object.freeze([
      Object.freeze({ name: 'ModelScope', url: `${MODELSCOPE}/tokens.txt` }),
      Object.freeze({ name: 'HuggingFace', url: `${HUGGINGFACE}/tokens.txt` }),
    ]),
  }),
  Object.freeze({
    name: 'silero_vad.onnx', bytes: 643854,
    sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
    sources: Object.freeze([
      Object.freeze({ name: 'GitHub', url: GITHUB_VAD }),
    ]),
  }),
]);

const TOTAL_BYTES = FILES.reduce((sum, file) => sum + file.bytes, 0);

module.exports = Object.freeze({ FILES, TOTAL_BYTES });