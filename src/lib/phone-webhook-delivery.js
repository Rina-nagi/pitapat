const crypto = require('node:crypto');
const outboundRequest = require('./outbound-request');
const { webhookUrl } = require('./phone-webhook-settings');

const RETRY_DELAYS = [2000, 10000, 30000];
const MAX_INFLIGHT = 20;

class PhoneWebhookDelivery {
  constructor({ phoneKeys, fetch, say }) {
    this.phoneKeys = phoneKeys;
    this.fetch = fetch;
    this.say = say;
    this.inflight = new Map();
  }

  log(target, kind, attempts, status) {
    this.say('info', `webhook phone=${target.id} kind=${kind} attempts=${attempts} status=${status}`);
  }

  enqueue(target, payload) {
    const address = new URL(target.url).href;
    const count = this.inflight.get(address) || 0;
    if (count >= MAX_INFLIGHT) {
      this.log(target, payload.kind, 0, 'capacity');
      return;
    }
    this.inflight.set(address, count + 1);
    void this.deliver(target, payload).finally(() => {
      const remaining = this.inflight.get(address) - 1;
      if (remaining) this.inflight.set(address, remaining);
      else this.inflight.delete(address);
    });
  }

  current(target, kind, attempts) {
    let current;
    try {
      current = this.phoneKeys.pushWebhook(target.id);
    } catch {
      this.log(target, kind, attempts, 'record_unavailable');
      return false;
    }
    return Boolean(current && current.url === target.url && current.secret === target.secret
      && webhookUrl(current.url));
  }

  async attempt(target, body) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', target.secret).update(`${timestamp}.${body}`).digest('hex');
    let response;
    try {
      response = await outboundRequest({
        fetch: this.fetch, url: target.url, method: 'POST', body, redirect: 'manual', timeoutMs: 10000,
        headers: { 'Content-Type': 'application/json', 'X-Mousecrew-Timestamp': timestamp,
          'X-Mousecrew-Signature': `sha256=${signature}` },
      });
      return { ok: response.status >= 200 && response.status < 300, status: response.status };
    } catch (error) {
      return { ok: false, status: error.code };
    } finally {
      await response?.close();
    }
  }

  async deliver(target, payload) {
    const body = JSON.stringify({ ...payload, phoneId: target.id });
    for (let retry = 0; retry <= RETRY_DELAYS.length; retry += 1) {
      if (retry) await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[retry - 1]).unref());
      if (!this.current(target, payload.kind, retry)) return;
      const result = await this.attempt(target, body);
      if (result.ok) return;
      if (retry === RETRY_DELAYS.length) this.log(target, payload.kind, retry + 1, result.status);
    }
  }
}

module.exports = PhoneWebhookDelivery;
