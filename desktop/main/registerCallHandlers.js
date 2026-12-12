const path = require('node:path');

const MAX_PICKED_BYTES = 50 * 1024 * 1024;
const VOICE_SECTIONS = new Set(['stt', 'tts']);

const failure = (code, message) => ({ ok: false, error: { code, message } });
const coded = (code, message) => Object.assign(new Error(message), { code });

function reply(action) {
  return async (...args) => {
    try { return { ok: true, value: await action(...args) }; }
    catch (error) { return failure(error?.code || 'call_failed', error?.code ? error.message : '通话操作没有完成，请重试。'); }
  };
}

function callInput(input) {
  const { deviceId, agentId, name } = input || {};
  if (![deviceId, agentId, name].every(value => typeof value === 'string' && value.trim() && value.length <= 200)) {
    throw coded('call_invalid', '打电话要指定设备和窗口。');
  }
  return { deviceId, agentId, name };
}

function pickerExtensions(extensions) {
  if (!Array.isArray(extensions) || !extensions.length || extensions.length > 32
      || !extensions.every(value => typeof value === 'string' && /^[a-z0-9]{1,8}$/.test(value))) {
    throw coded('call_invalid', '图片格式清单不对。');
  }
  return extensions;
}

async function pickBackground({ dialog, fs, window, extensions }) {
  const result = await dialog.showOpenDialog(window, {
    title: '选择通话背景', buttonLabel: '用这张', properties: ['openFile'],
    filters: [{ name: '图片', extensions: pickerExtensions(extensions) }],
  });
  const file = result.canceled ? null : result.filePaths[0];
  if (!file) return null;
  if ((await fs.stat(file)).size > MAX_PICKED_BYTES) throw coded('background_too_large', '图片太大了，请选择 50 MB 以内的图片。');
  return { name: path.basename(file), bytes: new Uint8Array(await fs.readFile(file)) };
}

function openVoiceSettings({ callWindow, mainWindow, focusMainWindow }, section) {
  if (!VOICE_SECTIONS.has(section)) throw coded('call_invalid', '语音设置只有转文字和转语音两节。');
  const { deviceId } = callWindow.info();
  callWindow.minimize();
  focusMainWindow();
  const window = mainWindow();
  if (window && !window.isDestroyed()) window.webContents.send('voice-settings:open', { deviceId, section });
  return true;
}

function registerCallHandlers({ ipcMain, devices, callWindow, mainWindow, focusMainWindow, dialog, fs, openMicrophoneSettings, microphoneAccess }) {
  const fromMain = action => reply((event, ...args) => {
    devices.listDevices(event);
    return action(event, ...args);
  });
  const fromCall = action => async (event, ...args) => {
    if (!callWindow.owns(event)) return failure('call_sender', '只能从通话窗口操作这通电话。');
    return reply(action)(...args);
  };
  ipcMain.handle('call:start', fromMain((event, input) => {
    const call = callInput(input);
    const device = devices.listDevices(event).find(value => value.id === call.deviceId);
    return callWindow.open(mainWindow(), { ...call, device });
  }));
  ipcMain.handle('call:get', fromMain(() => callWindow.summary()));
  ipcMain.handle('call:show', fromMain(() => callWindow.show()));
  ipcMain.handle('call:info', fromCall(() => {
    const { deviceId, agentId, name } = callWindow.info();
    return { deviceId, agentId, name };
  }));
  ipcMain.handle('call:devices', fromCall(() => callWindow.devices()));
  ipcMain.handle('call:connection', fromCall(() => devices.deviceConnection(callWindow.info().deviceId)));
  ipcMain.handle('call:report', fromCall(summary => callWindow.report(summary)));
  ipcMain.handle('call:avatar', fromCall(bytes => callWindow.reportAvatar(bytes)));
  ipcMain.handle('call:minimize', fromCall(() => callWindow.minimize()));
  ipcMain.handle('call:end', fromCall(() => callWindow.end()));
  ipcMain.handle('call:pick-background', fromCall(extensions => pickBackground({ dialog, fs, window: callWindow.window, extensions })));
  ipcMain.handle('call:microphone', fromCall(() => microphoneAccess()));
  ipcMain.handle('call:open-microphone-settings', fromCall(async () => {
    const result = await openMicrophoneSettings();
    if (!result.ok) throw coded(result.error.code, result.error.message);
    return true;
  }));
  ipcMain.handle('call:open-voice-settings', fromCall(section => openVoiceSettings({ callWindow, mainWindow, focusMainWindow }, section)));
}

module.exports = registerCallHandlers;
