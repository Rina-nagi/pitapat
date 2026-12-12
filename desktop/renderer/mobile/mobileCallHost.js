const PAUSE_HINT = '锁屏或切到别的 App 会暂停，回来自动接上';
const MICROPHONE_HELP = '在 iPhone「设置 → App → Safari → 麦克风」里允许，再重新拨打。';
const quiet = () => () => {};

// 浏览器只在真去拿麦克风时才问权限，所以先放行，被拒时报这句怎么去开。
export function mobileCallHost({ update, end }) {
  return Object.freeze({
    can: Object.freeze({ systemSettings: false, voiceSettings: false }),
    pauseHint: PAUSE_HINT,
    report: async summary => update({ summary }),
    reportAvatar: async bytes => update({ avatar: new Blob([bytes], { type: 'image/png' }) }),
    onIntent: quiet,
    minimize: async () => update({ shown: false }),
    end: async () => end(),
    onHangUp: quiet,
    microphone: async () => ({ granted: true, message: MICROPHONE_HELP }),
  });
}
