'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');

class FakeAcpModelConfig {
  constructor(control, say) {
    this.control = control;
    this.say = say;
    this.model = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : control().model;
    this.effort = process.argv.includes('--effort') ? process.argv[process.argv.indexOf('--effort') + 1] : undefined;
    this.thought = control().defaultEffort || 'high';
  }

  initialize() {
    const settings = this.control();
    if (settings.probeChildFile) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(`${settings.probeChildFile}.tmp`, JSON.stringify({ parent: process.platform === 'win32' ? process.ppid : process.pid, child: child.pid }));
      fs.renameSync(`${settings.probeChildFile}.tmp`, settings.probeChildFile);
    }
    if (settings.probePipeChild) {
      const { file, releaseFile, inherit, limitMs } = settings.probePipeChild;
      const script = "const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(0);},10);setTimeout(()=>process.exit(2),Number(process.argv[2]));";
      const child = spawn(process.execPath, ['-e', script, releaseFile, String(limitMs)], {
        detached: true, windowsHide: true, stdio: inherit ? ['ignore', 1, 2] : 'ignore',
      });
      child.unref();
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ parent: process.platform === 'win32' ? process.ppid : process.pid, child: child.pid }));
      fs.renameSync(`${file}.tmp`, file);
    }
    if (settings.exitOnInitialize) process.exit(3);
    return settings.hangInitialize === true;
  }

  levels() { return this.control().effortModels?.[this.model] || []; }

  options() {
    const models = this.control().standardModels;
    if (!models) return undefined;
    this.model ||= Object.keys(models)[0];
    return [
      { id: 'model', category: 'model', type: 'select', currentValue: this.model,
        options: Object.keys(models).map(value => ({ value, name: value })) },
      { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: this.thought,
        options: (models[this.model] || []).map(value => ({ value, name: value })) },
    ];
  }

  metadata(sessionId) {
    if (this.control().standardModels || this.control().noMetadata) return;
    const settings = this.control();
    const effort = Object.hasOwn(settings, 'effortReply') ? settings.effortReply : this.levels().includes(this.effort) ? this.effort : undefined;
    this.say({ jsonrpc: '2.0', method: '_kiro.dev/metadata', params: { sessionId,
      reasoning: { effortLevels: this.levels(), ...(typeof effort === 'string' ? { effort } : {}) } } });
  }

  session(sessionId) {
    this.metadata(sessionId);
    const configOptions = this.options();
    return configOptions ? { configOptions } : {};
  }

  handle(message, sessionId) {
    if (message.method === 'session/set_model') {
      this.model = message.params.modelId;
      this.thought = this.control().defaultEffort || 'high';
      this.metadata(sessionId);
      const configOptions = this.options();
      if (configOptions) this.say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions } } });
      this.say({ jsonrpc: '2.0', id: message.id, result: {} });
      return true;
    }
    if (message.method !== 'session/set_config_option') return false;
    if (message.params.configId === 'model') this.model = message.params.value;
    else {
      if (this.control().effortError) { this.say({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'fixture effort rejected' } }); return true; }
      this.thought = this.control().effortReply ?? message.params.value;
    }
    const configOptions = this.options();
    if (this.control().effortReply === null) delete configOptions.find(option => option.category === 'thought_level').currentValue;
    this.say({ jsonrpc: '2.0', id: message.id, result: { configOptions } });
    return true;
  }
}

module.exports = FakeAcpModelConfig;
