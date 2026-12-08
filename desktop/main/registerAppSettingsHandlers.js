function registerAppSettingsHandlers({ ipcMain, handler, hub, loginItem }) {
  try { loginItem.sync(); }
  catch { console.warn('没能记下系统登录项状态，请打开全局设置重新读取。'); }
  ipcMain.handle('app-login-item:get', handler(() => loginItem.read()));
  ipcMain.handle('app-login-item:set', handler(enabled => loginItem.set(enabled)));
  ipcMain.handle('hub:get', handler(() => hub.get()));
  ipcMain.handle('hub:set', handler(id => hub.set(id)));
  ipcMain.handle('hub:retry', handler(() => hub.retry()));
}

module.exports = registerAppSettingsHandlers;
