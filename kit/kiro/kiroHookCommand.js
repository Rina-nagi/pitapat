'use strict';

function kiroHookCommand(runtime, bridge, options) {
  const argument = Buffer.from(JSON.stringify(options), 'utf8').toString('base64url');
  if (process.platform === 'win32') {
    const quote = value => `'${String(value).replace(/['\u2018-\u201b]/g, '$&$&')}'`;
    return `$env:ELECTRON_RUN_AS_NODE='1'; & ${quote(runtime)} ${quote(bridge)} ${argument}; exit $LASTEXITCODE`;
  }
  const quote = value => `'${String(value).replaceAll("'", `'"'"'`)}'`;
  return `ELECTRON_RUN_AS_NODE=1 ${quote(runtime)} ${quote(bridge)} ${argument}`;
}

module.exports = kiroHookCommand;
