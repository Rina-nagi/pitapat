import { elapsed } from './timeText.js';
import { liveDurationMs } from './liveDuration.js';

const text = value => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);

export default function boardRows(message, now, loginNeeded = false) {
  const rows = [];
  const add = (kind, content, extra = {}) => rows.push({ key: `${message.id}:${rows.length}`, kind, text: text(content), ...extra });
  const flow = event => add(event.kind === 'retry' ? 'retry' : event.kind === 'error' ? 'error'
    : event.kind === 'raw' ? 'raw' : 'note', event.text);
  const item = entry => {
    if (entry.type === 'text') add('assistant', entry.text);
    else if (entry.type === 'flow') flow(entry);
    else if (entry.type === 'thought') {
      const duration = entry.status === 'running' ? liveDurationMs(entry.startedAt, now) : entry.durationMs;
      add('thought', `${entry.status === 'running' ? 'Thinking ·' : 'Thought for'} ${elapsed(duration)}`, { output: text(entry.text), status: entry.status });
    }
    else if (entry.type === 'tool') {
      add('tool', `${entry.name || entry.label || 'Tool'}(${text(entry.input)})`, { output: text(entry.output), status: entry.status });
      if (entry.status === 'incomplete') add('note', '已中断');
    } else add('note', entry.text || entry.output || entry.label || entry.type);
  };
  if (message.timelineSegment?.continuation) add('continuation', '');
  if (message.backgroundTask) add('background-task', '', { backgroundTasks: message.backgroundTaskGroup || [message.backgroundTask] });
  else if (message.flow) flow(message.flow);
  else if (message.compaction) add('compaction', '', { compaction: message.compaction });
  else if (message.separator) add('separator', `— ${message.text} —`);
  else if (message.delivery) add(message.delivery === 'group' ? 'group' : 'note', message.delivery === 'group' ? `group · ${message.text}` : message.text);
  else if (message.washResult) add('wash', '', { wash: message.washResult });
  else if (message.washHint) add('note', message.text);
  else if (message.commandOutput?.command?.startsWith('!')) {
    add('shell', message.commandOutput.command.slice(1).trimStart(), { output: text(message.text), status: message.shell?.running ? 'running' : 'done' });
    if (!message.shell?.running) {
      if (message.shell?.cancelled || message.shell?.stopped) add('cancelled', 'cancelled');
      else if (Number.isInteger(message.shell?.exitCode) && message.shell.exitCode !== 0) add('shell-error', `exit ${message.shell.exitCode}`);
      if (message.shell?.error) add('error', message.shell.error);
      add('shell-footer', '');
    }
  }
  else if (message.commandOutput) add('command-output', message.commandOutput.command ? `/${message.commandOutput.command.replace(/^\//, '')}` : 'Command output', { output: text(message.text) });
  else if (message.command) add('note', `命令 ${message.text}`, { interjection: message.interjection });
  else if (message.turn) {
    for (const entry of message.turn.items || []) item(entry);
    if (message.timelineSegment?.final !== false && message.phase !== 'streaming') add('note', `${message.phase === 'incomplete' || message.turn.incomplete ? '×' : '✓'} ${elapsed(message.turn.durationMs)}`);
  } else {
    for (const trace of message.traces || []) item(trace);
    if (message.text) add(message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : 'note', message.text, { interjection: message.interjection });
  }
  for (const attachment of message.attachments || []) add('note', attachment.name);
  if (message.loginHeld || (loginNeeded && message.role === 'user' && message.interjection === 'pending')) add('pending', '攒着，登录好了一起递');
  else if (message.sendFailed) add('error', `send failed · ${message.sendFailed}`);
  else if (message.interjection === 'pending') add('pending', 'queued · delivered after the current tool call');
  else if (message.interjection === 'undelivered') add('undelivered', 'not delivered');
  else if (Number.isSafeInteger(message.queueAhead) && message.queueAhead > 0) add('note', `queued · ${message.queueAhead} ${message.queueAhead === 1 ? 'turn' : 'turns'} ahead`);
  if (message.timelineSegment?.final !== false && message.phase === 'incomplete') add('note', 'Turn incomplete · output above is kept');
  return rows;
}
