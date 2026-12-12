const { app, BrowserWindow, dialog, Menu, shell } = require('electron');
const path = require('node:path');
const { displayName } = require('./AppIdentity');
const agentsAtWork = require('./agentsAtWork');

async function requestRestart(server) {
  if (server.restartPromise) return;
  if (server.status?.state === 'error') {
    await server.restart();
    return;
  }
  let busy = [];
  try {
    busy = agentsAtWork(await server.statuses());
  } catch (error) {
    await dialog.showMessageBox(server.window, {
      type: 'error', message: '无法读取服务状态。', detail: error.message,
    });
    return;
  }

  if (busy.length) {
    const names = busy.map(({ id }) => id).join(', ');
    const answer = await dialog.showMessageBox(server.window, {
      type: 'warning',
      message: `${names} 仍在工作。`,
      detail: '等工作结束后重启，还是现在重启服务？',
      buttons: ['等待结束', '立即重启', '取消'],
      defaultId: 0,
      cancelId: 2,
    });
    if (answer.response === 2) return;
    if (answer.response === 0) {
      server.waitUntilIdle();
      return;
    }
  }
  await server.restart();
}

const ISSUE_URL = 'https://github.com/Rina-nagi/pitapat/issues/new';
const SYSTEM_NAMES = { darwin: 'macOS', win32: 'Windows' };

function issueBody(server) {
  return [
    `- Pitapat 版本：${server.version || '未知（后台没起来）'}`,
    `- 怎么装的：${app.isPackaged ? '安装包' : '从源码跑'}`,
    `- 系统：${SYSTEM_NAMES[process.platform] || process.platform} ${process.getSystemVersion()}（${process.arch}）`,
    `- Electron：${process.versions.electron}`,
    '',
    '## 发生了什么',
    '',
    '## 怎么让它再出现',
    '',
    '## 本来应该怎样',
    '',
  ].join('\n');
}

function reportIssue(server) {
  const url = new URL(ISSUE_URL);
  url.searchParams.set('body', issueBody(server));
  return shell.openExternal(url.href).catch((error) => {
    dialog.showErrorBox('报告问题', `没能打开浏览器：${error.message}\n可以自己打开 ${ISSUE_URL}`);
  });
}

function buildMenu(server, callWindow) {
  let libraryWindow;
  async function openComponentLibrary() {
    if (libraryWindow) {
      if (libraryWindow.isMinimized()) libraryWindow.restore();
      libraryWindow.show();
      libraryWindow.focus();
      return;
    }
    const window = new BrowserWindow({
      title: '组件库', width: 1040, height: 760,
      autoHideMenuBar: process.platform !== 'darwin',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    libraryWindow = window;
    let closing = false;
    const markClosing = () => { closing = true; };
    window.once('close', markClosing);
    app.once('before-quit', markClosing);
    window.on('closed', () => {
      app.removeListener('before-quit', markClosing);
      libraryWindow = undefined;
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    try {
      const devUrl = process.env.MOUSECREW_RENDERER_URL;
      if (devUrl) {
        const url = new URL('component-library.html', devUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Invalid renderer URL');
        await window.loadURL(url.href);
      } else {
        await window.loadFile(path.join(__dirname, '..', 'renderer', 'dist', 'component-library.html'));
      }
    } catch (error) {
      if (closing || window.isDestroyed() || error?.code === 'ERR_ABORTED' || error?.errno === -3) return;
      window.destroy();
      dialog.showErrorBox('组件库', '组件库没能加载。请先构建桌面界面，再从「服务」菜单打开。');
    }
  }
  return Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu', label: displayName, submenu: [
      { role: 'about', label: `关于 ${displayName}` },
      { type: 'separator' },
      { role: 'services', label: '服务' },
      { type: 'separator' },
      { role: 'hide', label: `隐藏 ${displayName}` },
      { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' },
      { type: 'separator' },
      { role: 'quit', label: `退出 ${displayName}` },
    ] }] : []),
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
    ] },
    { label: '窗口', submenu: [
      { label: '关闭窗口', accelerator: 'CommandOrControl+W', click: (_item, window) => {
        if (window && (window === server.browserPopout?.window || window === libraryWindow || callWindow.holds(window))) window.close();
      } },
    ] },
    { label: '服务', submenu: [
      { label: '重启服务', click: () => requestRestart(server) },
      { label: '重新加载界面', click: () => server.reloadWindow() },
      ...(app.isPackaged ? [] : [{ label: '组件库', click: openComponentLibrary }]),
      ...(process.platform === 'darwin' ? [] : [{ type: 'separator' }, { role: 'quit', label: '退出' }]),
    ] },
    { role: 'help', label: '帮助', submenu: [
      { label: '报告问题…', click: () => reportIssue(server) },
    ] },
  ]);
}

buildMenu.requestRestart = requestRestart;
module.exports = buildMenu;
