const probeMagpie = require('./probeMagpie');

function installHandler(devices, installer, action) {
  return async (event, id) => {
    try {
      const connection = devices.loginSshConnection(event, id);
      return await installer.request(connection, action);
    } catch (error) {
      return { ok: false, reason: error?.code ? error.message : '现在不能对这台设备执行此操作。' };
    }
  };
}

function registerDeviceHandlers({ ipcMain, deviceHandler, devices, terminals, phoneDoor, backendInstaller }) {
  ipcMain.handle('devices:list', deviceHandler(event => devices.listDevices(event)));
  ipcMain.handle('devices:add', deviceHandler((event, input) => devices.addDevice(event, input)));
  ipcMain.handle('devices:rename', deviceHandler((event, id, name) => (
    devices.renameDevice(event, id, name)
  )));
  ipcMain.handle('devices:remove', deviceHandler(async (event, id) => {
    await devices.removeDevice(event, id);
    await terminals.closeDevice(id);
    await phoneDoor.remove(id);
  }));
  ipcMain.handle('devices:set-enabled', deviceHandler(async (event, id, enabled) => {
    const result = await devices.setDeviceEnabled(event, id, enabled);
    if (!enabled) await terminals.closeDevice(id);
    return result;
  }));
  ipcMain.handle('devices:retry', deviceHandler((event, id) => devices.retryDevice(event, id)));
  ipcMain.handle('devices:restart-backend', deviceHandler((event, id) => devices.restartBackend(event, id)));
  ipcMain.handle('devices:backend-tail', deviceHandler((event, id) => devices.backendTail(event, id)));
  ipcMain.handle('devices:install-backend', installHandler(devices, backendInstaller, 'install'));
  ipcMain.handle('devices:upgrade-backend', installHandler(devices, backendInstaller, 'upgrade'));
  ipcMain.handle('devices:magpie-available', async event => {
    try { devices.listDevices(event); return await probeMagpie(fetch); }
    catch { return false; }
  });
}

module.exports = registerDeviceHandlers;
