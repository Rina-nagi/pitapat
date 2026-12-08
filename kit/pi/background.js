const BackgroundTaskManager = require('../core/background/task-manager');
const WindowsCommand = require('../core/background/WindowsCommand');

const SIGNAL_PREFIX = 'mousecrew-background:';

const object = properties => ({ type: 'object', additionalProperties: false, properties });
const string = description => ({ type: 'string', description });
const number = description => ({ type: 'number', description });
const boolean = description => ({ type: 'boolean', description });

function result(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    details: value,
  };
}

module.exports = function background(pi) {
  pi.registerFlag('mousecrew-background-ledger', {
    description: 'Absolute path to this window background-task ledger',
    type: 'string',
  });
  pi.registerFlag('mousecrew-background-log-dir', {
    description: 'Absolute path to this window background-task logs',
    type: 'string',
  });

  let manager = null;

  pi.on('session_start', (_event, ctx) => {
    const ledgerPath = pi.getFlag('mousecrew-background-ledger');
    const logDirectory = pi.getFlag('mousecrew-background-log-dir');
    if (typeof ledgerPath !== 'string') throw new Error('--mousecrew-background-ledger is required');
    if (typeof logDirectory !== 'string') throw new Error('--mousecrew-background-log-dir is required');
    manager = new BackgroundTaskManager({
      ledgerPath,
      logDirectory,
      cwd: ctx.cwd,
      onTask(type, task) {
        const report = type === 'observed' ? { type, taskId: task.id } : { type, task };
        ctx.ui.notify(`${SIGNAL_PREFIX}${JSON.stringify(report)}`, 'info');
      },
    });
  });

  pi.on('session_shutdown', async () => {
    const closing = manager;
    manager = null;
    if (closing) await closing.shutdown();
  });

  function current() {
    if (!manager) throw new Error('background task session is not started');
    return manager;
  }

  pi.registerTool({
    name: 'background_run',
    label: 'Run Background Command',
    description: `Run a non-TTY shell command using Git Bash on Windows (bash syntax), or /bin/sh on POSIX. Windows commands are limited to ${WindowsCommand.maxLength} UTF-16 code units (JavaScript string.length; emoji may count as two); write longer commands in a script and run that file. Short commands return normally; long commands return a task id.`,
    parameters: {
      ...object({
        command: string('Shell command to run'),
        cwd: string('Optional absolute working directory'),
        label: string('Optional short task label'),
        timeoutSeconds: number('Optional task timeout, at most 86400 seconds'),
        waitSeconds: number('Initial wait, from 0 to 30 seconds; default 10'),
      }),
      required: ['command'],
    },
    async execute(_id, params) {
      return result(await current().run(params));
    },
  });

  pi.registerTool({
    name: 'background_output',
    label: 'Read Background Output',
    description: 'Read output produced since the last read and return current task status.',
    parameters: {
      ...object({
        taskId: string('Background task id'),
        waitSeconds: number('Optional wait for new output, from 0 to 30 seconds'),
      }),
      required: ['taskId'],
    },
    async execute(_id, params) {
      return result(await current().output(params.taskId, params.waitSeconds));
    },
  });

  pi.registerTool({
    name: 'background_input',
    label: 'Write Background Input',
    description: 'Write text to a running task standard input and optionally close it. Non-TTY programs only.',
    parameters: {
      ...object({
        taskId: string('Background task id'),
        text: string('Text to write'),
        close: boolean('Close standard input after writing'),
      }),
      required: ['taskId', 'text'],
    },
    async execute(_id, params) {
      return result(current().input(params.taskId, params.text, params.close === true));
    },
  });

  pi.registerTool({
    name: 'background_list',
    label: 'List Background Tasks',
    description: 'List running tasks and recently completed tasks in this window.',
    parameters: object({}),
    async execute() {
      return result(current().list());
    },
  });

  pi.registerTool({
    name: 'background_stop',
    label: 'Stop Background Task',
    description: 'Stop a task from this window, terminating its complete process tree on Windows or process group on POSIX.',
    parameters: {
      ...object({ taskId: string('Background task id') }),
      required: ['taskId'],
    },
    async execute(_id, params) {
      return result(current().stop(params.taskId));
    },
  });
};
