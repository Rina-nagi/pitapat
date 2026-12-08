'use strict';

const path = require('node:path');

class AcpHandoffDiagnostics {
  state(record) {
    return record.acpDiagnostics ??= { lastReply: '', denied: 0, tools: new Map(), names: new Map() };
  }

  append(record, fs, event, log) {
    const state = this.state(record);
    if (state.recordError) return;
    try {
      let text = JSON.stringify(event);
      if (record.access.token) text = text.split(record.access.token).join('[已遮盖]');
      fs.appendFileSync(path.join(record.root, 'protocol.jsonl'), `${text}\n`, { mode: 0o600 });
    } catch (error) {
      state.recordError = true;
      log(`ACP 交接预写过程记录没写成：${error?.code || error?.name || 'Error'}`);
    }
  }

  observe(record, fs, event, log) {
    this.append(record, fs, event, log);
    const update = event.method === 'session/update' ? event.params?.update : null;
    const name = update && record.runner.runtime.toolName(update);
    if (['completed', 'failed'].includes(update?.status)) this.state(record).names.delete(update.toolCallId);
    else if (name && update.toolCallId) this.state(record).names.set(update.toolCallId, name);
  }

  reply(record, text) {
    const state = this.state(record);
    state.lastReply = (state.lastReply + text).slice(-500);
  }

  approval(record, fs, signal, name, allow, log) {
    const state = this.state(record);
    const tool = name || signal.tool;
    if (!allow) {
      state.denied++;
      state.tools.set(tool, (state.tools.get(tool) || 0) + 1);
    }
    this.append(record, fs, { type: 'approval', requestId: signal.requestId, tool, allow }, log);
  }

  format(record, phase) {
    const state = record.acpDiagnostics;
    const reply = state?.lastReply || '未出现';
    const last = JSON.stringify((record.access?.token ? reply.split(record.access.token).join('[已遮盖]') : reply).slice(-120));
    const tools = [...(state?.tools || [])].map(([name, count]) => `${name}×${count}`).join(' ').slice(0, 90);
    const file = record.failureRecordPath
      ? path.relative(path.resolve(record.workDir), record.failureRecordPath)
      : '未留成';
    return `ACP 交接预写分叉诊断：${phase}；失败记录 ${JSON.stringify(file.slice(-180))}；最后回复 ${last}；被拒 ${state?.denied || 0} 次 ${JSON.stringify(tools)}`;
  }
}

module.exports = AcpHandoffDiagnostics;
