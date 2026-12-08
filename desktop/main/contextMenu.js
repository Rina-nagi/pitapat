const { BrowserWindow, Menu } = require('electron');

function templateFor({ isEditable, selectionText, editFlags }) {
  if (isEditable) {
    return [
      { role: 'cut', label: '剪切', enabled: Boolean(editFlags.canCut) },
      { role: 'copy', label: '复制', enabled: Boolean(editFlags.canCopy) },
      { role: 'paste', label: '粘贴', enabled: Boolean(editFlags.canPaste) },
      { role: 'selectAll', label: '全选', enabled: Boolean(editFlags.canSelectAll) },
    ];
  }
  if (selectionText) return [{ role: 'copy', label: '复制' }];
  return null;
}

function contextMenu(webContents) {
  webContents.on('context-menu', (_event, params) => {
    const template = templateFor(params);
    if (!template) return;
    const window = BrowserWindow.fromWebContents(webContents);
    Menu.buildFromTemplate(template).popup(window ? { window } : {});
  });
}

module.exports = contextMenu;