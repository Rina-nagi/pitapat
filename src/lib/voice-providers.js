'use strict';

const ElevenLabs = require('./elevenlabs');
const MiniMax = require('./minimax');

function defaultVoiceProviders() {
  return [new ElevenLabs(), new MiniMax()];
}

module.exports = defaultVoiceProviders;
