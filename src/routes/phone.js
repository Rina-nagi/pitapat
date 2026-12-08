const express = require('express');
const { validateSubscription } = require('../lib/phone-subscription');
const { httpsOrigin } = require('../lib/phone-keys');
const { webhookUrl } = require('../lib/phone-webhook-settings');

function desktopOnly(req, res, next) {
  if (req.mousecrewAuth?.kind !== 'server') return res.status(403).json({ error: 'forbidden' });
  return next();
}

function phoneOnly(req, res, next) {
  if (req.mousecrewAuth?.kind !== 'phone') {
    return res.status(403).json({ error: 'phone key required' });
  }
  return next();
}

function codeOptions(body) {
  if (body === undefined || body === null) return { origin: null, name: null, homePhoneId: null };
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  let origin = null;
  if (body.origin !== undefined && body.origin !== null) {
    origin = httpsOrigin(body.origin);
    if (!origin) return null;
  }
  let name = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 40) return null;
    name = body.name.trim();
  }
  let homePhoneId = null;
  if (body.homePhoneId !== undefined && body.homePhoneId !== null) {
    if (typeof body.homePhoneId !== 'string' || !body.homePhoneId) return null;
    homePhoneId = body.homePhoneId;
  }
  return { origin, name, homePhoneId };
}

function offerBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const url = httpsOrigin(body.url);
  const expiresAt = typeof body.expiresAt === 'string' ? new Date(body.expiresAt) : null;
  const residenceDevice = body.residenceDevice === undefined || body.residenceDevice === null
    ? null : body.residenceDevice;
  if (!url
      || typeof body.phoneId !== 'string' || !body.phoneId
      || typeof body.deviceName !== 'string' || !body.deviceName.trim() || body.deviceName.trim().length > 80
      || typeof body.code !== 'string' || !body.code
      || !expiresAt || Number.isNaN(expiresAt.getTime())
      || (residenceDevice !== null && (typeof residenceDevice !== 'string' || !residenceDevice))) {
    return null;
  }
  return {
    phoneId: body.phoneId,
    deviceName: body.deviceName.trim(),
    url,
    code: body.code,
    expiresAt: expiresAt.toISOString(),
    residenceDevice,
  };
}

function pushSubscriptionBody(body) {
  const subscription = body?.subscription;
  const keys = subscription?.keys;
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || !subscription || typeof subscription !== 'object' || Array.isArray(subscription)
      || !keys || typeof keys !== 'object' || Array.isArray(keys)
      || !Object.hasOwn(subscription, 'endpoint')
      || !Object.hasOwn(keys, 'p256dh')
      || !Object.hasOwn(keys, 'auth')
      || !Object.hasOwn(body, 'contact')) return null;
  try {
    return validateSubscription({
      endpoint: subscription.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      contact: body.contact,
    });
  } catch {
    return null;
  }
}

function createPhoneRouter({ phoneKeys, requireToken, phonePush = null, phoneOffers = null }) {
  if (!phoneKeys) throw new TypeError('phone key store is required');
  const offers = phoneOffers;
  const router = express.Router();

  router.post('/api/phone/pair', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.code !== 'string') {
      return res.status(401).json({ error: 'invalid pairing code' });
    }
    try {
      return res.json(phoneKeys.pair(body.code, body.name));
    } catch (error) {
      if (error.code === 'invalid_pairing_code') {
        return res.status(401).json({ error: 'invalid pairing code' });
      }
      return res.status(503).json({ error: 'phone pairing is unavailable' });
    }
  });

  router.post('/api/phone/codes', requireToken, desktopOnly, (req, res) => {
    const options = codeOptions(req.body);
    if (!options) return res.status(400).json({ error: 'invalid phone pairing options' });
    try {
      return res.json(phoneKeys.createCode(options));
    } catch {
      return res.status(503).json({ error: 'phone pairing is unavailable' });
    }
  });

  router.get('/api/phone/codes/current', requireToken, desktopOnly, (_req, res) => {
    try {
      return res.json(phoneKeys.currentCode());
    } catch {
      return res.status(503).json({ error: 'phone pairing is unavailable' });
    }
  });

  router.get('/api/phone/phones', requireToken, desktopOnly, (_req, res) => {
    return res.json({ phones: phoneKeys.listForDesktop() });
  });

  router.delete('/api/phone/phones/:id', requireToken, desktopOnly, (req, res) => {
    try {
      if (!phoneKeys.revoke(req.params.id)) return res.status(404).json({ error: 'phone not found' });
      offers?.clearPhone(req.params.id);
      return res.json({ ok: true });
    } catch {
      return res.status(503).json({ error: 'phone key storage is unavailable' });
    }
  });

  router.post('/api/phone/offers', requireToken, desktopOnly, (req, res, next) => {
    if (!offers) return res.status(503).json({ error: 'phone offers are unavailable' });
    const offer = offerBody(req.body);
    if (!offer) return res.status(400).json({ error: 'invalid phone offer' });
    if (!phoneKeys.list().some(phone => phone.id === offer.phoneId)) {
      return res.status(404).json({ error: 'phone not found' });
    }
    try {
      return res.status(201).json(offers.add(offer));
    } catch (error) {
      if (error.code === 'offer_expired') return res.status(400).json({ error: 'phone offer has expired' });
      return next(error);
    }
  });

  router.get('/api/phone/offers', requireToken, phoneOnly, (req, res) => {
    if (!offers) return res.status(503).json({ error: 'phone offers are unavailable' });
    return res.json({ offers: offers.listFor(req.phoneId) });
  });

  router.delete('/api/phone/offers/:id', requireToken, phoneOnly, (req, res) => {
    if (!offers) return res.status(503).json({ error: 'phone offers are unavailable' });
    if (!offers.remove(req.phoneId, req.params.id)) {
      return res.status(404).json({ error: 'phone offer not found' });
    }
    return res.status(204).end();
  });

  router.get('/api/phone/push', requireToken, phoneOnly, (req, res) => {
    if (!phonePush) return res.status(503).json({ error: 'phone push is unavailable' });
    try {
      return res.json({
        publicKey: phonePush.publicKey(),
        enabled: Boolean(phoneKeys.pushSubscription(req.phoneId)),
      });
    } catch {
      return res.status(503).json({ error: 'phone push is unavailable' });
    }
  });

  router.put('/api/phone/push', requireToken, phoneOnly, (req, res) => {
    const subscription = pushSubscriptionBody(req.body);
    if (!subscription) return res.status(400).json({ error: 'invalid phone push subscription' });
    try {
      if (!phoneKeys.savePushSubscription(req.phoneId, subscription)) {
        return res.status(401).json({ error: 'phone key required' });
      }
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: 'phone push storage is unavailable' });
    }
  });

  router.put('/api/phone/push/webhook', requireToken, phoneOnly, (req, res) => {
    const url = webhookUrl(req.body?.url);
    if (!url) return res.status(400).json({ error: 'invalid phone webhook url' });
    try {
      const webhook = phoneKeys.savePushWebhook(req.phoneId, url);
      if (!webhook) return res.status(401).json({ error: 'phone key required' });
      return res.json(webhook);
    } catch {
      return res.status(503).json({ error: 'phone push storage is unavailable' });
    }
  });

  router.get('/api/phone/push/webhook', requireToken, phoneOnly, (req, res) => {
    try {
      const webhook = phoneKeys.pushWebhook(req.phoneId);
      return res.json({ url: webhook?.url || null });
    } catch {
      return res.status(503).json({ error: 'phone push storage is unavailable' });
    }
  });

  router.delete('/api/phone/push/webhook', requireToken, phoneOnly, (req, res) => {
    try {
      phoneKeys.clearPushWebhook(req.phoneId);
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: 'phone push storage is unavailable' });
    }
  });

  router.delete('/api/phone/push', requireToken, phoneOnly, (req, res) => {
    try {
      phoneKeys.clearPushSubscription(req.phoneId);
      return res.status(204).end();
    } catch {
      return res.status(503).json({ error: 'phone push storage is unavailable' });
    }
  });

  return router;
}

module.exports = { createPhoneRouter };
