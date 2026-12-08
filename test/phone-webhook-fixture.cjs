const crypto = require('node:crypto');
const path = require('node:path');
const { setImmediate: immediate } = require('node:timers/promises');
const PhoneKeyStore = require('../src/lib/phone-keys');
const PhonePush = require('../src/lib/phone-push');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

function rig(t, fetch) {
  const { root: dir } = temporaryRoot(t);
  const file = path.join(dir, 'phones.json');
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const store = new PhoneKeyStore({ file, privateFiles });
  const logs = [], web = [];
  const push = new PhonePush({ tokenFile: path.join(dir, 'auth.json'), phoneKeys: store, fetch,
    logbook: { append(entry) { logs.push(entry); } },
    push: { generateVAPIDKeys: () => ({ publicKey: 'public', privateKey: 'private' }),
      async sendNotification(subscription, body) { web.push({ subscription, body: JSON.parse(body) }); return { statusCode: 201 }; } },
  });
  const pair = name => store.pair(store.createCode().code, name);
  return { dir, file, store, push, logs, web, pair, privateFiles };
}

function subscription() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: 'https://webpush.example/endpoint', contact: 'https://app.example',
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

async function until(check, label) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`waiting for ${label}`);
    await immediate();
  }
}

function response(status) {
  return new Response(null, { status });
}

module.exports = { rig, subscription, until, response };
