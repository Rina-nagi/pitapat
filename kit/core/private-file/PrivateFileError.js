class PrivateFileError extends Error {
  constructor(file, reason) {
    const description = reason === 'unsafe'
      ? '这台电脑上别的普通用户也可能读得到（权限或所有者不符合私密文件要求）'
      : '判不出来这台电脑上别的普通用户是否读得到';
    const advice = reason === 'unsafe'
      ? '若是目录，请改用一个新的、尚不存在的钥匙目录；若是令牌文件，请关闭 App/后台，删除该文件后重新启动以生成新令牌（旧令牌将失效）。'
      : '请检查 Windows 系统自带的 PowerShell、SystemRoot/windir 和读取权限；暂不能判断，请不要仅为此删除令牌。';
    super(`钥匙文件或目录 ${file}：${description}。${advice}`);
    this.name = 'PrivateFileError';
    this.code = reason === 'unsafe' ? 'PRIVATE_FILE_UNSAFE' : 'PRIVATE_FILE_UNKNOWN';
    this.reason = reason;
  }
}

module.exports = PrivateFileError;
