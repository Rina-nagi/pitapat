export async function readWakeFiles(client, windowId) {
  const seat = await client.api(`/api/agents/${encodeURIComponent(windowId)}/seat`);
  return seat.wakeItems || [];
}

export function saveWakeFiles(client, windowId, wakeItems) {
  return client.api(`/api/agents/${encodeURIComponent(windowId)}/settings`, { method: 'PATCH', body: { wakeItems } });
}

export function absoluteWakePath(root, relative) {
  if (typeof root !== 'string' || !(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(root))) throw Error('读不到这个文件夹的完整路径，请重新选择工作区文件夹。');
  const separator = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${separator}${relative.split('/').join(separator)}`;
}

export function wakeFilesError(error) {
  if (!error?.status) return '后台没连上，已选文件还在，请连上后再试。';
  const original = error.details?.[0] || error.message || error.error || '';
  const message = original.replace(/wakeItems\[(\d+)\]/g, (_, index) => `第 ${Number(index) + 1} 项开窗文件`)
    .replace(/wakeItems/g, '开窗文件').replace(/\.name/g, '的名字').replace(/\.path/g, '的路径')
    .replace(/\.maxBytes/g, '的字节上限').replace(/\.mode/g, '的读取方式')
    .replace(/must be a non-empty string/g, '不能为空').replace(/must be a positive integer/g, '必须是正整数')
    .replace(/must be an array/g, '必须是一份列表').replace(/must be an object/g, '必须是一项完整设置')
    .replace(/must be "file", "latest", or "command"/g, '必须是文件、最新文件或命令');
  return message ? `开窗文件没保存：${message}` : '开窗文件没保存，已选的还在，请重试。';
}
