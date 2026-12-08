// The pieces a stored row and a live event both need: they only read values, so the history
// reader and the message state can share them without one importing the other.

export const deliveryKinds = new Set(['group', 'lifetick', 'watch', 'background']);
export const attachmentKey = attachments => JSON.stringify((attachments || []).map(({ name, type, size, path }) => [name, type, size, path]));
export const attachmentIdentity = attachments => JSON.stringify((attachments || []).map(({ name, type, size }) => [name, type, size]));
export const readAttachments = value => Array.isArray(value)
  ? value.filter(item => item && typeof item.name === 'string' && typeof item.type === 'string' && typeof item.path === 'string' && Number.isFinite(item.size))
    .map(({ name, type, size, path, width, height }) => ({ name, type, size, path,
      ...(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 ? { width, height } : {}),
    }))
  : [];
export const sessionBoundary = value => Number.isSafeInteger(value.sessionNumber) && value.sessionNumber > 0
  ? { separator: true, text: `#${value.sessionNumber} · ${value.reason === 'wash' ? '洗脸完成' : '新会话'}`, sessionNumber: value.sessionNumber,
    sessionBoundaryKey: JSON.stringify([value.localSessionId || null, value.sessionNumber]) }
  : null;
export const readTurn = value => value && value.version === 1 && typeof value.id === 'string'
  && Array.isArray(value.items) ? value : null;

export function readBackgroundTask(value) {
  return value?.type === 'background-task' && ['started', 'finished'].includes(value.action)
    && typeof value.taskId === 'string'
    && (typeof value.runId === 'string' || (value.kind === 'pi' && value.runId === null)) ? value : null;
}
export const backgroundTaskKey = value => JSON.stringify([value.sessionId, value.taskId, value.runId, value.action]);
export function shellFields(value, running) {
  return { ...Object.fromEntries(['id', 'startedAt', 'exitCode', 'cancelled', 'stopped', 'truncated', 'durationMs', 'error'].filter(key => value[key] !== undefined).map(key => [key, value[key]])), running };
}
