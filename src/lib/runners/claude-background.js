const filteredTasks = new WeakMap();

function shouldFilter(runner, event) {
  let state = filteredTasks.get(runner);
  if (!state || (event.session_id && state.sessionId !== event.session_id)) {
    state = { sessionId: event.session_id || null, ids: new Set(), foreground: new Set() };
    filteredTasks.set(runner, state);
  }
  if (event.type === 'system' && event.subtype === 'task_started' && event.parent_task_id && event.task_id) {
    state.ids.add(event.task_id);
  }
  if (event.type === 'system' && event.subtype === 'task_started' && !event.parent_task_id && event.task_id && event.is_backgrounded !== true) {
    state.ids.add(event.task_id);
    state.foreground.add(event.task_id);
  }
  if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
    for (const task of event.tasks) {
      if (state.foreground.delete(task?.task_id)) state.ids.delete(task.task_id);
    }
  }
  return !!(event.parent_tool_use_id || event.parent_task_id
    || (event.type === 'system' && ['task_started', 'task_progress', 'task_updated', 'task_notification'].includes(event.subtype)
      && (state.ids.has(event.task_id) || (event.subtype === 'task_started' && event.is_backgrounded !== true))));
}

function taskUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    tokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : 0,
    toolUses: Number.isFinite(usage.tool_uses) ? usage.tool_uses : 0,
    durationMs: Number.isFinite(usage.duration_ms) ? usage.duration_ms : null,
  };
}

function translateBackground(event) {
  if (event.type !== 'system') return null;
  if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
    return [{ type: 'background:snapshot', tasks: event.tasks.map(task => ({
      taskId: task.task_id,
      runId: task.run_id || null,
      taskType: task.task_type || null,
      subagentType: task.subagent_type || null,
      description: task.description || '',
    })) }];
  }
  if (!['task_started', 'task_progress', 'task_updated', 'task_notification'].includes(event.subtype)
      || typeof event.task_id !== 'string' || !event.task_id) return null;
  const types = {
    task_started: 'background:started',
    task_progress: 'background:progress',
    task_updated: 'background:updated',
    task_notification: 'background:notification',
  };
  return [{
    type: types[event.subtype],
    taskId: event.task_id,
    runId: event.run_id || null,
    toolUseId: event.tool_use_id || null,
    taskType: event.task_type || null,
    subagentType: event.subagent_type || null,
    description: event.description || '',
    lastTool: event.last_tool_name || null,
    status: event.patch?.status || event.status || null,
    endTime: event.patch?.end_time || null,
    summary: event.summary || null,
    outputFile: event.output_file || null,
    usage: taskUsage(event.usage),
  }];
}

function translateOutputCandidate(event) {
  const taskId = event.tool_use_result?.backgroundTaskId;
  if (event.type !== 'user' || event.parent_tool_use_id !== null || typeof taskId !== 'string'
      || !Array.isArray(event.message?.content)) return [];
  const signals = [];
  for (const block of event.message.content) {
    if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string' || typeof block.content !== 'string') continue;
    const match = block.content.match(/Output is being written to: (\/[^\s]+?\.output)\./);
    if (match) signals.push({ type: 'background:output-candidate', taskId, toolUseId: block.tool_use_id, outputFile: match[1] });
  }
  return signals;
}

module.exports = translateBackground;
module.exports.shouldFilter = shouldFilter;
module.exports.outputCandidate = translateOutputCandidate;
module.exports.replay = event => event.type === 'user' && event.isReplay === true
  && event.origin?.kind === 'task-notification' && typeof event.origin.runId === 'string' && event.origin.runId
  ? [{ type: 'background:replay', runId: event.origin.runId }] : [];
