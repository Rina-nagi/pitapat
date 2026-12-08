function shellWord(text) {
  if (typeof text !== 'string' || text.includes('\0')) throw new Error('远处命令的参数不合法。');
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

function remoteInstallCommand(script, ...args) {
  return ['sh', '-c', shellWord(script), 'pitapat-install', ...args.map(shellWord)].join(' ');
}

module.exports = remoteInstallCommand;
