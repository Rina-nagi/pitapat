'use strict';

const path = require('node:path');
const AcpModelCatalog = require('../AcpModelCatalog');
const ExecutableLocator = require('../ExecutableLocator');
const { validEffort } = require('../../../kit/launch-options.mjs');

class AcpEffort {
  constructor(cfg, { runtime, description, dataDir, onWarning }) {
    this.cfg = cfg;
    this.runtime = runtime;
    this.description = description;
    this.onWarning = onWarning;
    this.catalog = description.effortArg ? AcpModelCatalog.for({ dataDir, provider: cfg.acp.provider,
      probe: runtime.queryModels, timeoutMs: 20_000 }) : null;
  }

  warning(actual) {
    return { type: 'flow', kind: 'error', text: typeof actual === 'string' && actual
      ? `要的是 ${this.cfg.effort}，${this.description.name} 实际用的是 ${actual}`
      : `${this.cfg.acp.model || 'auto'} 不认推理档位 ${this.cfg.effort}，按 ${this.description.name} 默认的跑` };
  }

  prepare(command, environment) {
    this.sent = null; this.checked = false; this.options = null; this.flows = [];
    if (!this.cfg.effort || !this.catalog) return null;
    let record;
    try { record = this.catalog.record(this.cfg.acp.model); }
    catch { this.onWarning('推理档位记录读不到，这次不传档位。'); }
    if (!record) {
      this.flows.push({ type: 'flow', kind: 'error', text: `还没读到 ${this.cfg.acp.model || 'auto'} 的推理档位，这次按默认跑` });
      queueMicrotask(async () => {
        let locator;
        try {
          if (path.basename(command) === command) locator = new ExecutableLocator(command, { env: { PATH: environment.PATH }, cwd: this.cfg.workDir });
          const executable = locator ? await locator.locate() : path.resolve(this.cfg.workDir, command);
          if (!executable) throw new Error('ACP executable could not be found.');
          await this.catalog.read(executable);
        } catch { this.onWarning('推理档位补读失败，下次读取型号清单时再试。'); }
        finally { locator?.destroy(); }
      });
    } else if (!validEffort(this.cfg.effort, 'acp') || !record.thinkingLevels.includes(this.cfg.effort)) this.flows.push(this.warning());
    else this.sent = this.cfg.effort;
    return this.sent;
  }

  capture(result) {
    this.options = this.runtime.effortOptions?.(result) || this.options;
  }

  finish(runner) {
    if (!this.cfg.effort || this.catalog) return runner.ready();
    if (!this.options?.levels.includes(this.cfg.effort) || !validEffort(this.cfg.effort, 'acp')) {
      return [this.warning(), ...runner.ready()];
    }
    const request = this.runtime.effortRequest(this.cfg.effort, runner.currentSessionId, this.options);
    this.sent = this.cfg.effort;
    runner.sessionRequest = request.method;
    runner.request(request.method, request.params);
    return [];
  }

  confirm(actual) {
    if (!this.sent || this.checked) return [];
    this.checked = true;
    return actual === this.sent ? [] : [this.warning(actual)];
  }
}

module.exports = AcpEffort;
