const tailnetMessage = require('../../kit/core/tailnet/tailnetMessage');

class MemberOfferService {
  constructor({ phoneServe, deviceLink }) {
    this.phoneServe = phoneServe;
    this.deviceLink = deviceLink;
    this.stopped = false;
  }

  destroy() {
    this.stopped = true;
  }

  async send(status) {
    try {
      const address = new URL(status.url).origin;
      await this.deviceLink.request('POST', '/api/device-link/offer', { address });
      return { code: 'offered', message: '已告诉主设备，那边开着 App 就会出现这台。' };
    } catch (error) {
      if (error.code === 'rejoin_required') return { code: 'offer_failed', message: '卡没递到：请重新关联。' };
      if (error.code === 'revoked') return { code: 'offer_failed', message: '卡没递到：这台已被主设备取消关联。' };
      const sentence = tailnetMessage(error.code);
      if (sentence) return { code: 'offer_failed', message: `卡没递到主设备：${sentence}。`, reason: error.code };
      return { code: 'offer_failed', message: '卡没递到主设备。' };
    }
  }

  async join() {
    try {
      let status = await this.phoneServe.status();
      if (status.state === 'off' || status.state === 'stale') status = await this.phoneServe.enable();
      if (status.state !== 'ready') return { code: 'door_unavailable', message: status.detail || '这台的门没有打开。' };
      return await this.send(status);
    } catch { return { code: 'door_unavailable', message: '这台的门没有打开。' }; }
  }

  async launch() {
    try {
      await this.phoneServe.waitForLaunchSync();
      if (this.stopped || this.deviceLink.operation) return;
      const link = await this.deviceLink.request('GET', '/api/device-link');
      if (this.stopped || !link.linked) return;
      const status = await this.phoneServe.status();
      if (!this.stopped && status.state === 'ready') await this.send(status);
    } catch {}
  }
}

module.exports = MemberOfferService;
