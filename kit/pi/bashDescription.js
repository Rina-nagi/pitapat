const { createBashTool, SettingsManager } = require('@earendil-works/pi-coding-agent');
const WindowsCommand = require('../core/background/WindowsCommand');

const LIMIT_NOTE = `One command may be at most ${WindowsCommand.maxLength} characters on Windows; `
  + 'write longer commands into a script file and run that.';

// Windows 上 pi 把「前缀 + 换行 + 命令」整串交给 Git Bash 的 -c（pi 的 bash.js）。
// 超过 657 那一个界限，截掉后半截剩下的照样是合法命令、退出码 0 —— 模型会以为整条都跑了。
// 界限和那句话只有 WindowsCommand 一份，这里只借它的判断和原文。
function oversizeReason(commandPrefix, input) {
  if (process.platform !== 'win32') return null;
  if (!input || typeof input.command !== 'string') return null;
  const text = commandPrefix ? `${commandPrefix}\n${input.command}` : input.command;
  try {
    new WindowsCommand(text);
    return null;
  } catch (error) {
    return error.message;
  }
}

module.exports = function bashDescription(pi) {
  // 量的是 pi 真交给 -c 的那一串，前缀取自这一场会话建 bash 工具时的那一份
  let commandPrefix = '';
  pi.on('tool_call', async (event) => {
    if (event.toolName !== 'bash') return undefined;
    const reason = oversizeReason(commandPrefix, event.input);
    return reason === null ? undefined : { block: true, reason };
  });
  pi.on('session_start', () => {
    const cwd = process.cwd();
    const settings = SettingsManager.inMemory(pi.getSettings());
    commandPrefix = settings.getShellCommandPrefix() || '';
    const local = createBashTool(cwd, {
      commandPrefix: settings.getShellCommandPrefix(),
      shellPath: settings.getShellPath(),
    });
    const parameters = JSON.parse(JSON.stringify(local.parameters));
    parameters.properties = {
      ...parameters.properties,
      description: {
        type: 'string',
        description: 'In the language you are using with the user, write one sentence explaining what this command will do. Write it every time.',
      },
    };
    pi.registerTool({
      ...local,
      ...(process.platform === 'win32' ? { description: `${local.description}\n\n${LIMIT_NOTE}` } : {}),
      parameters,
      execute(toolCallId, { description: _description, ...params }, signal, onUpdate, ctx) {
        return local.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
  });
};
