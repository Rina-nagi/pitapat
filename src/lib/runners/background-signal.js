function backgroundSignal(value) {
  if (!value || !['started', 'finished', 'observed'].includes(value.type)) return null;
  if (value.type === 'observed') return typeof value.taskId === 'string' && /^[a-f0-9-]{36}$/.test(value.taskId)
    ? { type: 'background:observed', taskId: value.taskId } : null;
  const task = value.task;
  if (!task || typeof task.id !== 'string' || !/^[a-f0-9-]{36}$/.test(task.id)) return null;
  return { type: `background:${value.type}`, taskId: task.id, taskType: 'pi',
    description: task.label || task.command || '', startedAt: task.startedAt, endedAt: task.endedAt,
    status: task.status === 'exited' ? (task.exitCode === 0 ? 'completed' : 'failed') : task.status,
    exitCode: Number.isInteger(task.exitCode) ? task.exitCode : null,
    outputFile: task.logPath };
}

module.exports = backgroundSignal;
