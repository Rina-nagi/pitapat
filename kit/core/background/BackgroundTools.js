const WindowsCommand = require('./WindowsCommand');

const object = properties => ({ type: 'object', additionalProperties: false, properties });
const string = description => ({ type: 'string', description });
const number = description => ({ type: 'number', description });
const boolean = description => ({ type: 'boolean', description });

class BackgroundTools {
  static safeNames = Object.freeze(['background_output', 'background_list', 'background_stop']);

  static definitions = Object.freeze([
    {
      name: 'background_run', label: 'Run Background Command',
      description: `Run a non-TTY shell command using Git Bash on Windows (bash syntax), or /bin/sh on POSIX. Windows commands are limited to ${WindowsCommand.maxLength} UTF-16 code units (JavaScript string.length; emoji may count as two); write longer commands in a script and run that file. Short commands return normally; long commands return a task id.`,
      parameters: { ...object({
        command: string('Shell command to run'),
        cwd: string('Optional absolute working directory'),
        label: string('Optional short task label'),
        timeoutSeconds: number('Optional task timeout, at most 86400 seconds'),
        waitSeconds: number('Initial wait, from 0 to 30 seconds; default 10'),
      }), required: ['command'] },
    },
    {
      name: 'background_output', label: 'Read Background Output',
      description: 'Read output produced since the last read and return current task status.',
      parameters: { ...object({
        taskId: string('Background task id'),
        waitSeconds: number('Optional wait for new output, from 0 to 30 seconds'),
      }), required: ['taskId'] },
    },
    {
      name: 'background_input', label: 'Write Background Input',
      description: 'Write text to a running task standard input and optionally close it. Non-TTY programs only.',
      parameters: { ...object({
        taskId: string('Background task id'), text: string('Text to write'),
        close: boolean('Close standard input after writing'),
      }), required: ['taskId', 'text'] },
    },
    {
      name: 'background_list', label: 'List Background Tasks',
      description: 'List running tasks and recently completed tasks in this window.',
      parameters: object({}),
    },
    {
      name: 'background_stop', label: 'Stop Background Task',
      description: 'Stop a task from this window, terminating its complete process tree on Windows or process group on POSIX.',
      parameters: { ...object({ taskId: string('Background task id') }), required: ['taskId'] },
    },
  ]);

  static execute(manager, name, params) {
    switch (name) {
      case 'background_run': return manager.run(params);
      case 'background_output': return manager.output(params.taskId, params.waitSeconds);
      case 'background_input': return manager.input(params.taskId, params.text, params.close === true);
      case 'background_list': return manager.list();
      case 'background_stop': return manager.stop(params.taskId);
      default: throw new Error(`Unknown background tool: ${name}`);
    }
  }
}

module.exports = BackgroundTools;
