'use strict';

class HandoffPrewriteFailure {
  constructor({ kind, log, onFailure, retain, diagnostic }) {
    this.kind = kind;
    this.log = log;
    this.onFailure = onFailure;
    this.keep = retain;
    this.describe = diagnostic;
  }

  reason(error, fallback, { includeCode = true } = {}) {
    return error?.prewriteReason || error?.washReason
      || (includeCode ? error?.code : null) || fallback;
  }

  retain(record) {
    try { record.failureRecordPath = this.keep(record) || null; }
    catch (error) { this.log(`${this.kind} 交接预写失败记录没留成：${error?.code || error?.name || 'Error'}`); }
  }

  diagnostic(record, error, phase) {
    try {
      const diagnostic = this.describe(record, error, phase);
      if (typeof diagnostic === 'string' && diagnostic) this.log(diagnostic);
    } catch (diagnosticError) {
      this.log(`${this.kind} 交接预写分叉诊断：生成失败 name=${diagnosticError?.name || 'Error'}`);
    }
  }

  notify(record, error, reason = null) {
    if (!record || record.failureReported) return;
    record.failureReported = true;
    const code = reason || this.reason(error,
      /ForkExit$/.test(error?.name || '') ? 'prewrite_exited' : 'prewrite_failed', { includeCode: false });
    const detail = error?.code || error?.name || null;
    record.failureCause = { reason: code, detail };
    try { this.onFailure({ sessionId: record.sessionId, startedAt: record.startedAt, reason: code, detail }); }
    catch (failure) { this.log(`${this.kind} 交接预写失败处理没成：${failure?.code || failure?.name || 'Error'}`); }
  }
}

module.exports = HandoffPrewriteFailure;
