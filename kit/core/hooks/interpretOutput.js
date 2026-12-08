'use strict';

const allow = () => ({ kind: 'allow', reason: '', context: '' });
const broken = detail => ({ kind: 'broken', detail, reason: '', context: '' });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function interpretJson(value) {
  if (!object(value)) return broken('unrecognized JSON output');
  const specific = value.hookSpecificOutput;
  if (specific !== undefined && !object(specific)) return broken('invalid hookSpecificOutput');
  if (specific?.additionalContext !== undefined && typeof specific.additionalContext !== 'string') {
    return broken('additionalContext must be a string');
  }
  if (value.decision === 'block') {
    return typeof value.reason === 'string'
      ? { kind: 'block', reason: value.reason, context: specific?.additionalContext ?? '' }
      : broken('block output has no reason');
  }
  if (specific?.permissionDecision === 'deny') {
    return typeof specific.permissionDecisionReason === 'string'
      ? { kind: 'block', reason: specific.permissionDecisionReason, context: specific.additionalContext ?? '' }
      : broken('deny output has no permissionDecisionReason');
  }
  if (specific?.additionalContext !== undefined) {
    return typeof specific.additionalContext === 'string'
      ? { kind: 'context', reason: '', context: specific.additionalContext }
      : broken('additionalContext must be a string');
  }
  if (value.decision === 'allow' || value.decision === 'approve' || specific?.permissionDecision === 'allow') return allow();
  if (!Object.hasOwn(value, 'decision') && !Object.hasOwn(value, 'hookSpecificOutput')) return allow();
  return broken('unrecognized JSON output');
}

function interpretOutput({ code, stdout, stderr, failure, cancelled }) {
  if (cancelled) return { ...allow(), kind: 'cancelled' };
  if (failure) return broken(failure);
  if (code === 2) return { kind: 'block', reason: stderr.trim(), context: '' };
  if (code !== 0) return broken(`exit ${code ?? 'signal'}`);
  const text = stdout.trim();
  if (!text) return allow();
  if (!(text.startsWith('{') && text.endsWith('}'))) return { kind: 'context', reason: '', context: text };
  let value;
  try { value = JSON.parse(text); } catch {
    return broken('invalid JSON output');
  }
  return interpretJson(value);
}

module.exports = interpretOutput;
