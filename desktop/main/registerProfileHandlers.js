function registerProfileHandlers({ ipcMain, profile, mainWindow }) {
  const profileChanged = action => (...args) => {
    const result = action(...args);
    const window = mainWindow();
    if (result?.ok !== false && window && !window.isDestroyed()) window.webContents.send('profile:changed');
    return result;
  };
  ipcMain.handle('profile:get', () => profile.getProfile());
  ipcMain.handle('profile:set-name', profileChanged((_event, name) => profile.setProfileName(name)));
  ipcMain.handle('profile:set-avatar', profileChanged((_event, bytes) => profile.setProfileAvatar(bytes)));
  ipcMain.handle('profile:clear-avatar', profileChanged(() => profile.clearProfileAvatar()));
  ipcMain.handle('profile:get-sidebar', () => profile.getSidebarProfile());
  ipcMain.handle('profile:set-sidebar-name', profileChanged((_event, name) => profile.setSidebarName(name)));
  ipcMain.handle('profile:set-sidebar-avatar', profileChanged((_event, bytes) => profile.setSidebarAvatar(bytes)));
  ipcMain.handle('profile:clear-sidebar-avatar', profileChanged(() => profile.clearSidebarAvatar()));
  ipcMain.handle('profile:set-sync', profileChanged((_event, synced) => profile.setProfileSync(synced)));
}

module.exports = registerProfileHandlers;
