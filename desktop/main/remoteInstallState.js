const releaseVersion = require('./releaseVersion');

function offerFor(kind, installed, appVersion, connectionState, reason) {
  if (kind === 'none') return releaseVersion(appVersion) ? { offer: 'install', reason: null }
    : { offer: null, reason: '认不出 App 的版本号。' };
  if (kind === 'self') return { offer: null, reason: '后台是你自己装的，App 不会改动它。' };
  if (kind !== 'app') return { offer: null, reason: reason ?? '暂时读不到这台设备的安装状态。' };
  const current = releaseVersion(installed);
  const target = releaseVersion(appVersion);
  if (!current || !target) return { offer: null, reason: '认不出 App 或后台的版本号。' };
  const different = current.findIndex((part, index) => part !== target[index]);
  if (different !== -1) {
    return { offer: current[different] < target[different] ? 'upgrade' : 'update_app', reason: null };
  }
  return { offer: connectionState === 'backend_down' ? 'install' : null, reason: null };
}

function remoteInstallState(observed, appVersion, connectionState, { progress = null, result = null } = {}) {
  const kind = observed?.kind === 'none' && connectionState === 'ready' ? 'self' : observed?.kind ?? 'unknown';
  const version = kind === 'app' ? observed.version : null;
  return {
    kind,
    version,
    appVersion,
    ...offerFor(kind, version, appVersion, connectionState, observed?.reason),
    linger: observed?.linger ?? null,
    lingerCommand: observed?.lingerCommand ?? null,
    progress,
    result,
  };
}

module.exports = remoteInstallState;
