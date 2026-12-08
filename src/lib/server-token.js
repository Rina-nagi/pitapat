const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readTokenFile } = require('./require-token');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const PrivateFileError = require('../../kit/core/private-file/PrivateFileError');

function validateTokenFile(tokenFile) {
  try {
    readTokenFile(tokenFile);
  } catch (error) {
    if (process.platform === 'win32' && error instanceof PrivateFileError) throw error;
    let stat;
    try {
      stat = fs.statSync(tokenFile);
    } catch {
      throw new Error(`令牌文件 ${tokenFile} 无法读取；请检查文件路径和读取权限后重试`);
    }
    if (process.platform !== 'win32') {
      if (stat.mode & 0o077) {
        throw new Error(`令牌文件 ${tokenFile} 权限过宽；请运行 chmod 600 ${tokenFile} 后重试`);
      }
    }
    if (error instanceof SyntaxError || /has no "token" field/.test(error.message)) {
      throw new Error(`令牌文件 ${tokenFile} 内容格式错误或缺少 token 字段；请修正或删除该文件后重试`);
    }
    throw new Error(`令牌文件 ${tokenFile} 无法读取；请检查文件所有者和读取权限后重试`);
  }
}

function ensureServerToken(tokenFile) {
  try {
    fs.lstatSync(tokenFile);
    validateTokenFile(tokenFile);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (process.platform === 'win32') getWindowsPrivateFiles().ensureDirectory(path.dirname(tokenFile));
  else fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(tokenFile, `${JSON.stringify({ token })}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    if (process.platform === 'win32') {
      try { getWindowsPrivateFiles().assert(tokenFile); }
      catch (error) {
        fs.unlinkSync(tokenFile);
        throw error;
      }
    }
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    validateTokenFile(tokenFile);
  }
}

module.exports = { ensureServerToken };
