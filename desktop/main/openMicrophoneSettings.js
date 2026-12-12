const SETTINGS = Object.freeze({
  darwin: { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone' },
  win32: { url: 'ms-settings:privacy-microphone' },
  linux: { command: 'gnome-control-center', args: ['sound'] },
});

const unavailable = () => ({ ok: false, error: { code: 'microphone_settings_unavailable', message: '没能打开系统的麦克风设置，请自己到系统设置里打开麦克风权限。' } });

function launch(spawn, { command, args }) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(command, args, { detached: true, stdio: 'ignore' }); }
    catch { resolve(unavailable()); return; }
    child.once('error', () => resolve(unavailable()));
    child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
  });
}

async function openMicrophoneSettings({ platform, shell, spawn }) {
  const target = SETTINGS[platform];
  if (!target) return unavailable();
  if (target.command) return launch(spawn, target);
  try {
    await shell.openExternal(target.url);
    return { ok: true };
  } catch {
    return unavailable();
  }
}

module.exports = openMicrophoneSettings;
