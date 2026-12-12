async function settled(pending, fallback) {
  const reply = await pending;
  if (reply?.ok) return reply.value;
  throw Object.assign(new Error(reply?.error?.message || fallback), { code: reply?.error?.code });
}

export function callHost(bridge) {
  const call = bridge.call;
  return Object.freeze({
    can: Object.freeze({ systemSettings: true, voiceSettings: true }),
    info: () => settled(call.info(), '读不到这通电话。'),
    report: summary => settled(call.report(summary), '通话状态没有报给主窗口。'),
    reportAvatar: bytes => settled(call.reportAvatar(bytes), '头像没有报给主窗口。'),
    onIntent: listener => call.onIntent(listener),
    minimize: () => settled(call.minimize(), '没能收起通话窗口。'),
    end: () => settled(call.end(), '没能关掉通话窗口。'),
    onHangUp: listener => call.onHangUp(listener),
    pickBackground: extensions => settled(call.pickBackground(extensions), '没能打开选图片的窗口。'),
    openMicrophoneSettings: () => settled(call.openMicrophoneSettings(), '没能打开系统设置。'),
    openVoiceSettings: section => settled(call.openVoiceSettings(section), '没能打开语音设置。'),
    microphone: () => settled(call.microphone(), '读不到麦克风权限。'),
  });
}
