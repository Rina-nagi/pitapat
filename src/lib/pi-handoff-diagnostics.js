'use strict';

const { resolveServerFromToolName } = require('pi-mcp-adapter/types');
const { relativePiHandoffFailureRecordPath } = require('./pi-handoff-failure-record');

const DIAGNOSTIC_TOOL_LIMIT = 90;
const DIAGNOSTIC_TEXT_LIMIT = 500;

class PiHandoffDiagnostics {
  format(record, phase) {
    const diagnostics = record?.piDiagnostics;
    const calls = diagnostics ? [...diagnostics.calls.values()] : [];
    const notStarted = phase === 'prepare' ? '分叉没起来；' : '';
    const validation = record?.handoffValidation
      ? `交接校验：${record.handoffValidation}；`
      : '';
    const diagnostic = `Pi 交接预写分叉诊断：${this._failureRecordSummary(record)}${notStarted}${validation}最后一条回复以 ${diagnostics?.lastStopReason || '未出现'} 结束；工具 ${this._toolSummary(calls)}`;
    if (diagnostic.length <= DIAGNOSTIC_TEXT_LIMIT) return diagnostic;
    const tail = `${validation}工具（省略${calls.length}次）`;
    return `Pi 交接预写分叉诊断：${this._failureRecordSummary(record, tail)}${tail}`;
  }

  _failureRecordSummary(record, tail = '') {
    if (!record?.failureRecordPath) {
      return record?.failureRecordUnavailable ? '没有会话记录可留；' : '';
    }
    const full = `失败记录在 ${record.failureRecordPath}；`;
    if (`Pi 交接预写分叉诊断：${full}${tail}`.length <= DIAGNOSTIC_TEXT_LIMIT) return full;
    const relative = relativePiHandoffFailureRecordPath(record.failureRecordPath);
    return `失败记录相对窗口会话目录在 ${relative}；`;
  }

  _diagnostics(record) {
    if (!record.piDiagnostics) record.piDiagnostics = { calls: new Map() };
    return record.piDiagnostics;
  }

  _toolName(record, value) {
    if (typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)) {
      const { serverNames, appServerNames } = record.spawnArgs.mcpToolSources;
      const server = resolveServerFromToolName(value, serverNames, 'server');
      if (appServerNames.includes(server)) return value;
    }
    return String(value || 'unknown').toLowerCase().replace(/\s+/g, ' ').slice(0, 20);
  }

  _toolSummary(calls) {
    if (!calls.length) return '没调过';
    const rows = new Map();
    for (const call of calls) {
      const row = rows.get(call.name) || { calls: 0, errors: 0 };
      row.calls += 1;
      if (call.isError) row.errors += 1;
      rows.set(call.name, row);
    }
    const items = [...rows].map(([name, row]) =>
      `${name}×${row.calls}${row.errors ? `（出错${row.errors}）` : ''}`);
    const shown = [];
    for (let index = 0; index < items.length; index += 1) {
      const remaining = items.length - index - 1;
      const suffix = remaining ? `（另${remaining}类）` : '';
      if (`${shown.join(' ')} ${items[index]}${suffix}`.trim().length > DIAGNOSTIC_TOOL_LIMIT) break;
      shown.push(items[index]);
    }
    return shown.length === items.length ? shown.join(' ')
      : `${shown.join(' ') || '名称省略'}（另${items.length - shown.length}类）`;
  }

  _ensureCall(record, id, name) {
    const diagnostics = this._diagnostics(record);
    const key = typeof id === 'string' && id ? id : `unknown-${diagnostics.calls.size + 1}`;
    let call = diagnostics.calls.get(key);
    if (!call) {
      call = { name: this._toolName(record, name), isError: false, ended: false };
      diagnostics.calls.set(key, call);
    }
    return call;
  }

  recordRawToolStart(record, event) {
    if (event?.type === 'tool_execution_start') {
      this._ensureCall(record, event.toolCallId, record.runner.toolDisplayName(event));
    }
  }

  recordToolStart(record, signal) {
    this._ensureCall(record, signal.id, signal.name);
  }

  recordToolEnd(record, signal) {
    const call = this._ensureCall(record, signal.id, signal.name);
    if (call.ended) return;
    call.ended = true;
    if (signal.name) call.name = this._toolName(record, signal.name);
    call.isError = call.isError || !!signal.isError;
  }

  recordDeniedApproval(record, signal) {
    const diagnostics = this._diagnostics(record);
    const name = this._toolName(record, signal.tool);
    const call = [...diagnostics.calls.values()].reverse()
      .find(row => !row.ended && row.name === name)
      || this._ensureCall(record, `approval:${signal.requestId}`, name);
    call.isError = true;
  }

  recordAssistantMessage(record, event) {
    if (event?.type !== 'message_end' || event.message?.role !== 'assistant') return;
    record.lastAssistantMessage = event.message;
    const reason = event.message.stopReason;
    this._diagnostics(record).lastStopReason = typeof reason === 'string'
      && /^[a-zA-Z0-9._-]{1,40}$/.test(reason) ? reason : '未知';
  }
}

module.exports = PiHandoffDiagnostics;
