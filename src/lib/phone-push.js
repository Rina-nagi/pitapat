const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const webPush = require('web-push');
const { createSay } = require('./logbook');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');

const FILE_VERSION = 1;
const VAPID_FILE = 'vapid.json';
const { BODIES, pushPayload } = require('./phone-push-payload');
const PhoneWebhookDelivery = require('./phone-webhook-delivery');

function isKeys(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.publicKey === 'string' && value.publicKey
    && typeof value.privateKey === 'string' && value.privateKey;
}

class PhonePush {
  constructor({ tokenFile, phoneKeys, logbook = null, push = webPush, fetch } = {}) {
    if (typeof tokenFile !== 'string' || !tokenFile) throw new TypeError('token file is required');
    if (!phoneKeys) throw new TypeError('phone key store is required');
    if (!push || typeof push.generateVAPIDKeys !== 'function'
        || typeof push.sendNotification !== 'function') {
      throw new TypeError('web push client is required');
    }
    this.tokenFile = tokenFile;
    this.keyFile = path.join(path.dirname(path.resolve(tokenFile)), VAPID_FILE);
    this.phoneKeys = phoneKeys;
    this.push = push;
    this.say = createSay({ logbook, kind: 'phone-push' });
    this.webhooks = new PhoneWebhookDelivery({ phoneKeys, fetch, say: this.say });
    this.keys = null;
  }

  readKeys() {
    let stat;
    try {
      stat = fs.statSync(this.keyFile);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
    if (process.platform === 'win32') getWindowsPrivateFiles().assert(this.keyFile);
    else if ((stat.mode & 0o077) !== 0) throw new Error('vapid file permissions must be 0600');
    const parsed = JSON.parse(fs.readFileSync(this.keyFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || (parsed.version !== undefined && parsed.version !== FILE_VERSION)
        || !isKeys(parsed)) throw new Error('invalid vapid file shape');
    return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
  }

  writeKeys(keys) {
    const directory = path.dirname(this.keyFile);
    if (process.platform === 'win32') getWindowsPrivateFiles().ensureDirectory(directory);
    else fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(
      directory, `.${path.basename(this.keyFile)}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: FILE_VERSION, ...keys }) + '\n', {
        mode: 0o600,
      });
      fs.chmodSync(temporary, 0o600);
      syncFile(temporary);
      fs.renameSync(temporary, this.keyFile);
      if (process.platform === 'win32') getWindowsPrivateFiles().assert(this.keyFile);
      syncDirectory(directory, process.platform);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* the failed write may have removed it */ }
      throw error;
    }
  }

  vapidKeys() {
    if (this.keys) return this.keys;
    const existing = this.readKeys();
    if (existing) {
      this.keys = existing;
      return existing;
    }
    const generated = this.push.generateVAPIDKeys();
    this.writeKeys(generated);
    this.keys = generated;
    return this.keys;
  }

  publicKey() {
    return this.vapidKeys().publicKey;
  }

  topic(windowId) {
    const value = String(windowId);
    if (/^[A-Za-z0-9_-]{1,32}$/.test(value)) return value;
    return crypto.createHash('sha256').update(value).digest('base64url').slice(0, 32);
  }

  async sendTarget(target, kind, windowId, displayName, keys, text, attachments, notificationId) {
    const payload = JSON.stringify(pushPayload(kind, windowId, displayName, text, attachments, notificationId));
    const expectedSubscription = { ...target.subscription, contact: target.contact };
    const retireIfGone = () => {
      try { this.phoneKeys.clearPushSubscription(target.id, expectedSubscription); }
      catch { /* report the push result below */ }
    };
    let status = 0;
    try {
      const result = await this.push.sendNotification(target.subscription, payload, {
        TTL: 86400,
        urgency: kind === 'approval' ? 'high' : 'normal',
        topic: this.topic(notificationId || windowId),
        vapidDetails: {
          subject: target.contact,
          publicKey: keys.publicKey,
          privateKey: keys.privateKey,
        },
      });
      status = Number.isInteger(result?.statusCode) ? result.statusCode : 201;
      if (status === 404 || status === 410) retireIfGone();
    } catch (error) {
      status = Number.isInteger(error?.statusCode) ? error.statusCode : 0;
      if (status === 404 || status === 410) retireIfGone();
    }
    this.say('info', `phone=${target.id} name=${target.name} kind=${kind} window=${windowId} status=${status}`);
    return status >= 200 && status < 300;
  }

  notifyWebhooks(payload, options) {
    try {
      for (const target of this.phoneKeys.webhookTargets(options)) this.webhooks.enqueue(target, payload);
    } catch {
      this.say('error', `webhook target lookup failed kind=${payload.kind}`);
    }
  }

  notify(kind, windowId, displayName, text, attachments, notificationId = null) {
    return Promise.resolve().then(() => {
      if (!BODIES[kind]) return { targets: 0 };
      if (typeof displayName !== 'string' || !displayName.trim()) {
        this.say('error', `push target missing display name kind=${kind} window=${windowId}`);
        return { targets: 0 };
      }
      if (kind === 'report' && (typeof notificationId !== 'string' || !notificationId || typeof text !== 'string')) {
        this.say('error', 'report push is missing notification text or id');
        return { targets: 0 };
      }
      this.notifyWebhooks(pushPayload(kind, windowId, displayName, text, attachments, notificationId), {
        includeConnected: kind === 'report',
      });
      let targets;
      try {
        targets = this.phoneKeys.pushTargets({ includeConnected: kind === 'report' });
      } catch (error) {
        this.say('error', `push target lookup failed kind=${kind} window=${windowId}`);
        return { targets: 0 };
      }
      if (!targets.length) return { targets: 0 };
      let keys;
      try {
        keys = this.vapidKeys();
      } catch (error) {
        this.say('error', `vapid key unavailable kind=${kind} window=${windowId}`);
        return { targets: 0 };
      }
      return Promise.all(targets.map(target => (
        this.sendTarget(target, kind, windowId, displayName, keys, text, attachments, notificationId)
      ))).then(results => ({ targets: results.filter(Boolean).length }));
    });
  }
}

module.exports = PhonePush;
