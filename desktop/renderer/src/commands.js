// Slash-command helpers shared by the composer, the picker, and tests. Pure functions
// only; the backend stays the source of truth for what a command does.

// Same shape as supportsTurnCatchup: the local backend always has it, a remote one
// only when its capability table says so.
export const supportsAgentCommands = device => device?.kind === 'local'
  || device?.capabilities?.includes('agent-commands') === true;

export const commandNameOf = text => {
  const match = /^\/(\S+)/.exec(typeof text === 'string' ? text : '');
  return match ? match[1] : '';
};

// A leading "/" is a command; a leading space makes it plain speech again.
export const commandModeOf = text => typeof text === 'string' && text.startsWith('/');

const EXECUTION_LABELS = { local: '当场出结果', model: '交给小机', unknown: '不确定' };
export const executionLabel = execution => EXECUTION_LABELS[execution] || EXECUTION_LABELS.unknown;

export function filterCommands(commands, filter) {
  const list = Array.isArray(commands) ? commands.filter(item => item && typeof item.name === 'string') : [];
  const needle = (filter || '').trim().toLowerCase();
  if (!needle) return list;
  return list.filter(item => item.name.toLowerCase().includes(needle));
}

export const listEmptyText = '这个窗口没有能用的命令';
export const listFilterEmptyText = '没有配得上这个名字的命令';
export const listUnknownText = capabilities => capabilities?.liveCommandList === true
  ? '小机睡着了，先跟它说一句话，清单才拿得到'
  : '这个窗口还没起过，说一句话以后就有清单';

// The backend guards these by name for both runners, so the name is the reliable key.
const SHELL_OWNED_HINTS = {
  clear: '这个用右下角那个按钮（换窗）',
  compact: '这个用右下角那个按钮（压缩）',
  model: '这个用底栏的模型选择',
};
export function commandErrorText({ command, error, capabilities, listKnown }) {
  const name = commandNameOf(command);
  if (Object.hasOwn(SHELL_OWNED_HINTS, name)) return SHELL_OWNED_HINTS[name];
  if (typeof error === 'string' && error.includes('unavailable in this shell')) {
    return capabilities?.liveCommandList === true && listKnown === false ? listUnknownText(capabilities) : '这个命令在 Pitapat 里用不了';
  }
  return error || '命令没有发出去';
}
