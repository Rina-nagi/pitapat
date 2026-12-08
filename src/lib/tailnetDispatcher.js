const { Agent } = require('undici');
const addressLookup = require('../../kit/core/tailnet/addressLookup');

// Fetch and dispatcher have to come from the same undici copy, so this lives
// next to the caller that uses the process's own fetch rather than in kit.
function tailnetDispatcher(address, family) {
  return new Agent({ connect: { lookup: addressLookup(address, family) } });
}

module.exports = tailnetDispatcher;