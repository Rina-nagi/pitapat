const { cloneSubscription, sameSubscription, validateSubscription } = require('./phone-subscription');
const { webhookUrl, validateWebhook } = require('./phone-webhook-settings');

function validatePushSettings(phone) {
  return { subscription: validateSubscription(phone.subscription), webhook: validateWebhook(phone.webhook) };
}

function pushSettings(phone) {
  return { subscription: cloneSubscription(phone.subscription), webhook: validateWebhook(phone.webhook) };
}

class PhonePushRecords {
  constructor({ read, update, randomBytes }) {
    this.read = read;
    this.update = update;
    this.randomBytes = randomBytes;
  }

  pushSubscription(id) {
    return this.read().find(phone => phone.id === id)?.subscription || null;
  }

  savePushSubscription(id, subscription) {
    const next = validateSubscription(subscription);
    return this.update(id, () => ({ subscription: next }));
  }

  clearPushSubscription(id, expected) {
    return this.update(id, current => {
      if (!current.subscription) return {};
      if (expected && !sameSubscription(current.subscription, expected)) return null;
      return { subscription: null };
    });
  }

  targets({ includeConnected = false } = {}) {
    return this.read().filter(phone => includeConnected || !phone.connected);
  }

  pushTargets(options) {
    return this.targets(options).filter(phone => phone.subscription).map(phone => {
      const { contact, ...subscription } = phone.subscription;
      return { id: phone.id, name: phone.name, contact, subscription };
    });
  }

  pushWebhook(id) {
    return this.read().find(phone => phone.id === id)?.webhook || null;
  }

  savePushWebhook(id, url) {
    if (!webhookUrl(url)) throw new TypeError('invalid phone webhook url');
    const webhook = { url, secret: this.randomBytes(32).toString('base64url') };
    return this.update(id, () => ({ webhook })) ? webhook : null;
  }

  clearPushWebhook(id) {
    return this.update(id, () => ({ webhook: null }));
  }

  webhookTargets(options) {
    return this.targets(options).filter(phone => phone.webhook)
      .map(phone => ({ id: phone.id, ...phone.webhook }));
  }
}

module.exports = { PhonePushRecords, pushSettings, validatePushSettings };
