const fs = require('node:fs');

const CAPABILITIES = Object.freeze([
  Object.freeze({ name: 'agent-commands', description: 'List one local window\'s available slash commands (GET /api/agent/:id/commands → { known, commands: [{ name, description?, execution }] }) and enqueue one verbatim (POST /api/agent/:id/command); shell-instant results land as command-output history rows and SSE events.' }),
  Object.freeze({ name: 'agent-live-feed', description: 'One SSE stream for every window on this backend (GET /api/agents/events): each event carries its window id (windowId) and one machine-wide sequence; hello names the server and the current sequence and, on a new or reset connection, is followed by one `turn` snapshot for each window that is mid-turn; a reconnect with server+since gets back exactly the gap (or one stale record for a window whose events fell out of the buffer), and text that keeps coming for the same turn goes out as one event every 50 ms; a `user` row another entry point just wrote into a window goes out as one `message:stored` event carrying that row.' }),
  Object.freeze({ name: 'agent-restart-wake', description: 'Restart one persistent local agent (the wedged ones included, resuming its session) or wake one up without sending a message.' }),
  Object.freeze({ name: 'agent-shell', description: 'Run one non-interactive shell command in a local Claude or Pi window\'s workspace (POST /api/agent/:id/shell), stream bounded output and completion over the agent SSE stream, abort it, persist raw bounded output, and deliver the formatted result with the next ordinary direct message.' }),
  Object.freeze({ name: 'agent-status-detail', description: 'Local agent status reports the in-turn step with its timing, retry counts, and why a process is away.' }),
  Object.freeze({ name: 'attachment-files', description: 'Read window and group attachment files through the existing bounded file APIs via the unlisted on-demand locations "upload:<window id>" and "upload:group" — absolute paths inside the attachment root accepted, everything outside refused as before.' }),
  Object.freeze({ name: 'device-keys', description: 'Issue, list, and revoke independently scoped device bearer keys for home bridges; desktop token only.' }),
  Object.freeze({ name: 'device-prerequisites', description: 'Report whether this backend host has the Git Bash (Windows only) and Python 3.9+ its factory tools need — one probe per backend process, no paths or command text.' }),
  Object.freeze({ name: 'device-resources', description: 'Read this backend device\'s current disk and memory capacity, with low-resource decisions made by the backend.' }),
  Object.freeze({ name: 'file-preview', description: 'Issue a ten-minute tokenless /preview/<id> URL for one .html/.htm file (every open re-checks and re-reads the bytes, 20 MB limit) served under its own sandboxed CSP that blocks network, framing, forms, and navigation.' }),
  Object.freeze({ name: 'files', description: 'Browse workspace and project files through read-only bounded APIs.' }),
  Object.freeze({ name: 'files-anywhere', description: 'Read files beyond the listed locations: "disk" (rooted at /) and "home" (this server\'s home directory) work on the existing bounded read APIs — unlisted, on-demand, with the server\'s own credential and data files still protected.' }),
  Object.freeze({ name: 'files-image', description: 'Serve one image file\'s original bytes (png/jpeg/gif/webp by magic bytes, up to 20 MB) with nosniff and sandbox headers.' }),
  Object.freeze({ name: 'login', description: 'List login providers and models, run one Pi or Claude login, and reconnect to its state and events.' }),
  Object.freeze({ name: 'login-custom-providers', description: 'Add, update, delete, and probe device-local Pi API providers without restarting the backend.' }),
  Object.freeze({ name: 'login-key-only', description: 'Replace one provider API key through POST /api/login with keyOnly:true, without creating or changing windows; GET /api/login/providers reports credential kind (key, oauth, environment, null, or claude), never credential values.' }),
  Object.freeze({ name: 'logs', description: 'Read the persisted server logbook: agent process lifecycles and the server lifecycle, one JSON line per event.' }),
  Object.freeze({ name: 'phone', description: 'Issue one-time phone pairing codes, exchange them for independently revocable phone bearer keys, list and revoke phone keys, and serve the built mobile page under /m/.' }),
  Object.freeze({ name: 'resident-services', description: 'Inspect registered supervisor services (launchd on macOS, the current user\'s scheduled tasks on Windows), read their configured log tails, and ask that supervisor to restart one service.' }),
  Object.freeze({ name: 'standalone-tools', description: 'Standalone servers provide reply attachments, the crew board, and todo tools.' }),
  Object.freeze({ name: 'thread-asks', description: 'Pending-her-decision board on threads, one row per ask — windows ask and close, she replies. With a home bridge the board forwards through it; without one the backend keeps the board in its own library.' }),
  Object.freeze({ name: 'usage', description: 'One persisted row per model call — each marked subscription/metered/unknown and who woke the turn — summed on demand by agent, model, day, or billing, and listed per call at /api/usage/rows (the list-price figure is the price-list number, not money actually charged).' }),
]);

function capabilityNames() {
  const names = CAPABILITIES.map(({ name, description }) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw new Error(`invalid server capability name: ${String(name)}`);
    }
    if (typeof description !== 'string' || !description.trim()) {
      throw new Error(`server capability ${name} needs a description`);
    }
    return name;
  });
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate) throw new Error(`duplicate server capability: ${duplicate}`);
  return Object.freeze(names.sort());
}

const CAPABILITY_NAMES = capabilityNames();

// The protocol this backend speaks. Bump it only when an existing API changes in a
// way old Apps cannot keep using; adding a capability is not a protocol change.
const PROTOCOL_VERSION = 1;

// thread-asks reports in both modes (bridged forwards, generic serves locally).
function loadServerManifest(packageFile) {
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read server version from ${packageFile}: ${error.message}`);
  }
  if (!metadata || typeof metadata.version !== 'string' || !metadata.version) {
    throw new Error(`server version in ${packageFile} must be a non-empty string`);
  }
  return Object.freeze({ version: metadata.version, protocol: PROTOCOL_VERSION, capabilities: CAPABILITY_NAMES });
}

module.exports = { CAPABILITIES, PROTOCOL_VERSION, loadServerManifest };
