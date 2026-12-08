const crypto = require('node:crypto');

function cloneSubscription(subscription) {
  if (!subscription) return null;
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
    contact: subscription.contact,
  };
}

const P256_SPKI_PREFIX = Buffer.from(
  '3059301306072a8648ce3d020106082a8648ce3d030107034200',
  'hex',
);

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    return bytes.toString('base64url') === value ? bytes : null;
  } catch {
    return null;
  }
}

function isP256PublicKey(value) {
  const bytes = decodeBase64Url(value);
  if (!bytes || bytes.length !== 65 || bytes[0] !== 0x04) return false;
  try {
    crypto.createPublicKey({
      key: Buffer.concat([P256_SPKI_PREFIX, bytes]),
      format: 'der',
      type: 'spki',
    });
    return true;
  } catch {
    return false;
  }
}

function isAuthSecret(value) {
  const bytes = decodeBase64Url(value);
  return Boolean(bytes && bytes.length >= 16);
}

function validateSubscription(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !isHttpsUrl(value.endpoint)
      || !isHttpsUrl(value.contact)
      || !value.keys || typeof value.keys !== 'object' || Array.isArray(value.keys)
      || !isP256PublicKey(value.keys.p256dh)
      || !isAuthSecret(value.keys.auth)) {
    throw new Error('invalid phone push subscription');
  }
  return cloneSubscription(value);
}

function sameSubscription(current, expected) {
  return Boolean(current && expected
    && current.endpoint === expected.endpoint
    && current.keys?.p256dh === expected.keys?.p256dh
    && current.keys?.auth === expected.keys?.auth
    && (expected.contact === undefined || current.contact === expected.contact));
}

module.exports = { cloneSubscription, sameSubscription, validateSubscription };