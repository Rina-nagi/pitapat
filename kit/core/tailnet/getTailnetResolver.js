const TailnetResolver = require('./TailnetResolver');

let shared;

// One resolver per process: the backend bridges every home request through
// HomeConnection and joins through DeviceLink, and both should read the same
// cached address instead of running `tailscale status` twice.
function getTailnetResolver() {
  if (!shared) shared = new TailnetResolver();
  return shared;
}

module.exports = getTailnetResolver;