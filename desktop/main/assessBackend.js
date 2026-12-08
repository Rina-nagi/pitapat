// assessBackend.js — one shared assessment of "how that backend compares to this App".
// Both the local device and ssh connections run this same function; the renderer only
// repeats what the main process hands it, never recomputes.
// Constants ride on the function: desktop/main files export exactly one matching name.

// The protocol this App speaks. A backend reporting a higher number means this App is old.
const APP_PROTOCOL_VERSION = 1;

// Capabilities this App cannot work without. Order matters: `missing` lists follow it.
const REQUIRED_CAPABILITIES = Object.freeze([
  'files', 'standalone-tools', 'logs', 'agent-status-detail', 'agent-restart-wake',
]);

// Optional capabilities this App actually uses somewhere.
const KNOWN_OPTIONAL_CAPABILITIES = Object.freeze([
  'agent-commands', 'agent-live-feed', 'agent-shell', 'attachment-files', 'device-keys', 'device-prerequisites', 'device-resources', 'file-preview', 'files-anywhere', 'files-image', 'login', 'login-custom-providers', 'login-key-only', 'resident-services', 'usage',]);

const KNOWN_NON_DESKTOP_CAPABILITIES = Object.freeze(['phone', 'thread-asks']);

// Everything this App recognizes. A root test pins this equal to the backend's
// whole capability table, so a backend capability added without telling the App
// turns that test red.
const KNOWN_CAPABILITIES = Object.freeze([...REQUIRED_CAPABILITIES, ...KNOWN_OPTIONAL_CAPABILITIES, ...KNOWN_NON_DESKTOP_CAPABILITIES]);

function cleanProtocol(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function assessBackend(health, required = REQUIRED_CAPABILITIES) {
  const capabilities = Array.isArray(health?.capabilities)
    ? health.capabilities.filter(item => typeof item === 'string')
    : [];
  const missing = required.filter(item => !capabilities.includes(item));
  const protocol = cleanProtocol(health?.protocol);
  // A backend that predates the protocol field (null) is simply "old": only `missing`
  // drives that wording, as before. An explicit smaller number marks the backend old;
  // a higher number marks this App old.
  const protocolGap = protocol !== null && protocol > APP_PROTOCOL_VERSION ? 'app_old'
    : protocol !== null && protocol < APP_PROTOCOL_VERSION ? 'backend_old' : null;
  const unknownCapabilities = capabilities.filter(item => !KNOWN_CAPABILITIES.includes(item));
  return { missing, protocol, protocolGap, unknownCapabilities };
}

assessBackend.APP_PROTOCOL_VERSION = APP_PROTOCOL_VERSION;
assessBackend.REQUIRED_CAPABILITIES = REQUIRED_CAPABILITIES;
assessBackend.KNOWN_OPTIONAL_CAPABILITIES = KNOWN_OPTIONAL_CAPABILITIES;
assessBackend.KNOWN_CAPABILITIES = KNOWN_CAPABILITIES;

module.exports = assessBackend;
