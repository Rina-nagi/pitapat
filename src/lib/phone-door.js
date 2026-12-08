const crypto = require('node:crypto');
const path = require('node:path');
const PhoneKeyStore = require('./phone-keys');
const PhonePush = require('./phone-push');
const PhoneOffers = require('./phone-offers');

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE';
const ALLOWED_HEADERS = 'authorization, content-type';

// A phone app talks to a second backend from the address of the first one. Only the addresses
// written on a live pairing code, on a phone this backend still lists, or on a phone it has
// revoked may read the answer — the revoked one only so its phone can read the 401 and forget
// that backend; every other address gets no allow header at all, and the backend answers as it
// always did.
function createPhoneCrossOrigin(phoneKeys) {
  if (!phoneKeys) throw new TypeError('phone key store is required');
  return function phoneCrossOrigin(req, res, next) {
    const origin = req.headers.origin;
    if (!origin) return next();
    const allowed = phoneKeys.originAllowed(origin);
    if (!allowed) return next();
    res.set('Access-Control-Allow-Origin', allowed);
    res.set('Vary', 'Origin');
    if (req.method !== 'OPTIONS') return next();
    res.set('Access-Control-Allow-Methods', ALLOWED_METHODS);
    res.set('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    // A page served from a public address asking a tailnet address is a private-network
    // request for the browsers that still enforce that preflight; same allowlist, no one else.
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.set('Access-Control-Allow-Private-Network', 'true');
    }
    return res.status(204).end();
  };
}

function createPhoneDoor({
  config, logbook = null, privateFiles = null, phonePush = null, phoneOffers = null,
  now = () => new Date(), randomBytes = crypto.randomBytes,
} = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('config is required');
  const phoneKeys = new PhoneKeyStore({
    file: config.phonesFile || path.join(path.dirname(path.resolve(config.tokenFile)), 'phones.json'),
    logbook, privateFiles, now, randomBytes,
  });
  const push = phonePush || new PhonePush({ tokenFile: config.tokenFile, phoneKeys, logbook });
  const offers = phoneOffers || new PhoneOffers({ logbook, now, randomBytes });
  return { phoneKeys, phonePush: push, offers, crossOrigin: createPhoneCrossOrigin(phoneKeys) };
}

module.exports = { createPhoneDoor, createPhoneCrossOrigin };