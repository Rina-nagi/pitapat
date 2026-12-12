function registerLoginLinkHandlers({ ipcMain, deviceHandler, link }) {
  ipcMain.handle('login:open-device-link', deviceHandler((event, deviceId, url) => (
    link.open(event, deviceId, url)
  )));
  ipcMain.handle('mcp:open-authorization', deviceHandler((event, mcpId, url) => (
    link.openMcpAuthorization(event, mcpId, url)
  )));
}

module.exports = registerLoginLinkHandlers;
