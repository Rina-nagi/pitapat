const WHERE = Object.freeze({
  darwin: '在「系统设置 → 隐私与安全性 → 麦克风」里打开 Pitapat，再重新拨打。',
  win32: '在「设置 → 隐私和安全性 → 麦克风」里允许桌面应用使用麦克风，再重新拨打。',
});
const ELSEWHERE = '在系统设置里允许 Pitapat 使用麦克风，再重新拨打。';

async function granted(platform, systemPreferences) {
  if (platform !== 'darwin' && platform !== 'win32') return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (platform === 'darwin' && status === 'not-determined') return systemPreferences.askForMediaAccess('microphone');
  return status !== 'denied' && status !== 'restricted';
}

async function microphoneAccess({ platform, systemPreferences }) {
  return { granted: await granted(platform, systemPreferences) === true, message: WHERE[platform] || ELSEWHERE };
}

module.exports = microphoneAccess;
