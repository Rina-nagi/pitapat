'use strict';

const KiroLogin = require('../KiroLogin');

class KiroContext {
  constructor({ proc, command, execFileImpl, onSignal }) {
    this.proc = proc;
    this.onSignal = onSignal;
    this.closed = false;
    this.warned = false;
    this.models = null;
    this.modelId = null;
    this.modelKnown = false;
    this.percentage = null;
    this.login = new KiroLogin({ locator: { locate: async () => command }, execFileImpl });
    this.emit({ type: 'context', tokens: null, window: null, final: true });
    this.reading = this.login.listCatalog().then(models => {
      if (this.closed) return;
      this.models = models;
      this.publish();
    }, () => {
      if (this.closed) return;
      this.models = [];
      this.unavailable();
    });
  }

  emit(signal) {
    if (!this.closed) this.onSignal(this.proc, signal);
  }

  setModel(result, configuredModel) {
    this.modelId = result.models?.currentModelId || configuredModel;
    this.modelKnown = true;
    this.publish();
  }

  update(params) {
    const value = params?.contextUsagePercentage;
    if (!Number.isFinite(value) || value < 0 || value > 100) return;
    this.percentage = value;
    this.publish();
  }

  publish() {
    if (this.closed || !this.modelKnown || this.models === null) return;
    const window = this.models.find(model => model.id === this.modelId)?.contextWindow;
    if (!Number.isFinite(window) || window <= 0) return this.unavailable();
    this.emit({ type: 'context', window, final: true,
      tokens: this.percentage === null ? null : Math.floor(this.percentage / 100 * window) });
  }

  unavailable() {
    if (this.warned) return;
    this.warned = true;
    this.emit({ type: 'log', message: 'Kiro 的型号窗口大小读不到，上下文读数暂时不知道。' });
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.login.destroy();
  }
}

module.exports = KiroContext;
