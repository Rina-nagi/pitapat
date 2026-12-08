function sshOfflineReason(stderr) {
  if (/Permission denied|passphrase|password/i.test(stderr)) {
    return ['needs_key', '这台设备需要可用的 SSH 密钥'];
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return ['unknown_host', '请先在终端连接一次并确认这台设备'];
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(stderr)) {
    return ['unresolved', '无法解析这台设备的 SSH 地址'];
  }
  return ['unreachable', '无法连接这台设备'];
}

module.exports = sshOfflineReason;
