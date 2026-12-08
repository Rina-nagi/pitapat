export function windowLimitations(capabilities) {
  const lines = [];
  if (capabilities?.interjectMode === 'none') lines.push('一轮中途发来的话，要等这一轮结束后才接上。');
  if (capabilities?.backgroundTasks === false) lines.push('后台长任务不会自己报回来。');
  if (capabilities?.sessionFile === false) lines.push('翻不到以前的会话。');
  return lines;
}
