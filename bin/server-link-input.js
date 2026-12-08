const readline = require('node:readline');

async function readLinkCode(input, errorOutput) {
  if (input.isTTY) errorOutput.write('请粘贴主设备的完整关联码，再按回车：\n');
  const reader = readline.createInterface({ input, terminal: false, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (line.length > 4096) throw Object.assign(new Error(), { code: 'invalid_code' });
      return line;
    }
    return '';
  } finally {
    reader.close();
    input.pause();
  }
}

module.exports = readLinkCode;
