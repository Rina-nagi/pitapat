const crypto = require('node:crypto');
const { createSay } = require('./logbook');

class DeviceOffers {
  constructor({ logbook }) {
    this.offers = new Map();
    this.say = createSay({ logbook, kind: 'device-offers' });
  }

  add(deviceId, offer) {
    const id = crypto.randomUUID();
    this.offers.set(deviceId, { id, deviceId, ...offer });
    this.say('info', `offer received device=${deviceId}`);
    return { id };
  }

  list() {
    return [...this.offers.values()].map(offer => ({ ...offer }));
  }

  remove(id) {
    for (const [deviceId, offer] of this.offers) {
      if (offer.id === id) {
        this.offers.delete(deviceId);
        return true;
      }
    }
    return false;
  }

  revoke(deviceId) {
    this.offers.delete(deviceId);
  }
}

module.exports = DeviceOffers;
