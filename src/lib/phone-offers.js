const crypto = require('node:crypto');
const { createSay } = require('./logbook');

// Offers are the cards the desktop hands to a phone: "连上这台" with the address and the
// one-time code. They live in memory only: this process restarting drops them all, and the
// desktop simply hands a new one.
class PhoneOffers {
  constructor({ logbook = null, now = () => new Date(), randomBytes = crypto.randomBytes } = {}) {
    this.now = now;
    this.randomBytes = randomBytes;
    this.say = createSay({ logbook, kind: 'phone-offers' });
    this.offers = new Map();
  }

  nowMs() {
    const value = this.now();
    return value instanceof Date ? value.getTime() : new Date(value).getTime();
  }

  prune() {
    const now = this.nowMs();
    for (const [id, offer] of this.offers) {
      if (offer.expiresAt <= now) this.offers.delete(id);
    }
  }

  add({ phoneId, deviceName, url, code, expiresAt, residenceDevice = null }) {
    this.prune();
    const expiresAtMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= this.nowMs()) {
      const error = new Error('phone offer has expired');
      error.code = 'offer_expired';
      throw error;
    }
    for (const [id, current] of this.offers) {
      if (current.phoneId === phoneId && current.url === url) this.offers.delete(id);
    }
    let id;
    do {
      id = `offer-${this.randomBytes(9).toString('hex')}`;
    } while (this.offers.has(id));
    this.offers.set(id, {
      id, phoneId, deviceName, url, code, expiresAt: expiresAtMs, residenceDevice,
    });
    this.say('info', `offer created id=${id} phone=${phoneId}`);
    return { id };
  }

  listFor(phoneId) {
    this.prune();
    return [...this.offers.values()]
      .filter(offer => offer.phoneId === phoneId)
      .map(offer => ({
        id: offer.id,
        deviceName: offer.deviceName,
        url: offer.url,
        code: offer.code,
        expiresAt: new Date(offer.expiresAt).toISOString(),
        residenceDevice: offer.residenceDevice,
      }));
  }

  remove(phoneId, id) {
    this.prune();
    const offer = this.offers.get(id);
    if (!offer || offer.phoneId !== phoneId) return false;
    this.offers.delete(id);
    this.say('info', `offer removed id=${id} phone=${phoneId}`);
    return true;
  }

  clearPhone(phoneId) {
    for (const [id, offer] of this.offers) {
      if (offer.phoneId === phoneId) this.offers.delete(id);
    }
  }
}

module.exports = PhoneOffers;