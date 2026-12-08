'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { capabilitiesFor, washProfileFor } = require('./runners');

function forgeWashedSession(config, runtime, options) {
  if (capabilitiesFor(config.runner).sessionFile) return washProfileFor(config).forge(runtime, options);
  const directory = path.join(washDirectories(config.workDir, config.id).handoff, 'opening');
  const openingHandoffFile = path.join(directory, `${crypto.randomUUID()}.txt`);
  const chatTail = options.chatTail && options.chatTail.text ? `\n\n${options.chatTail.text}` : '';
  options.fsImpl.mkdirSync(directory, { recursive: true });
  options.fsImpl.writeFileSync(openingHandoffFile, `${options.summary}${chatTail}`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { openingHandoffFile };
}

module.exports = forgeWashedSession;
