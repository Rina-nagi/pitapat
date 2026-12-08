'use strict';

const sessions = Object.freeze({
  claude: require('./retract-claude'),
  exec: null,
  pi: require('./retract-pi'),
  acp: null,
});

module.exports = sessions;
