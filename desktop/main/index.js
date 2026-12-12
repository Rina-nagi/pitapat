const path = require('node:path');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const identity = require('./AppIdentity');
const AppUpdates = require('./AppUpdates');
const AppLoginItem = require('./AppLoginItem');
const registerAppSettingsHandlers = require('./registerAppSettingsHandlers');
const registerCallHandlers = require('./registerCallHandlers');
const registerProfileHandlers = require('./registerProfileHandlers');
const openMicrophoneSettings = require('./openMicrophoneSettings');
const microphoneAccess = require('./microphoneAccess');
const prepareUserDataDirectory = require('./prepareUserDataDirectory');
const { app, BrowserWindow, dialog, ipcMain, Menu, net, shell, systemPreferences, WebContentsView } = require('electron');
const appInstallVersion = require('./appInstallVersion');
const AvatarImageConverter = require('./AvatarImageConverter');
const BrowserController = require('./BrowserController');
const CallCapsule = require('./CallCapsule');
const CallMini = require('./CallMini');
const CallNotch = require('./CallNotch');
const CallWindow = require('./CallWindow');
const browserIpc = require('./browserIpc');
const buildMenu = require('./buildMenu');
const buildCompressPrompt = require('../../kit/import/buildCompressPrompt');
const ClaudeCompressor = require('./ClaudeCompressor');
const ClaudeExecutable = require('./ClaudeExecutable');
const DeviceLoginLink = require('./DeviceLoginLink');
const registerLoginLinkHandlers = require('./registerLoginLinkHandlers');
const DeviceRegistry = require('./DeviceRegistry');
const DeviceService = require('./DeviceService');
const ImportService = require('./ImportService');
const PiCompressor = require('./PiCompressor');
const ConversationExport = require('./ConversationExport');
const HubService = require('./HubService');
const DeviceLinkService = require('./DeviceLinkService');
const MemberOfferService = require('./MemberOfferService');
const MemberKeyStore = require('./MemberKeyStore');
const MemberDeviceSync = require('./MemberDeviceSync');
const KimiCuInstaller = require('./KimiCuInstaller');
const ProfileService = require('./ProfileService');
const RemotePhoneDoor = require('./RemotePhoneDoor');
const RemoteBackendInstaller = require('./RemoteBackendInstaller');
const registerDeviceHandlers = require('./registerDeviceHandlers');
const findOpenPort = require('./findOpenPort');
const ServerProcess = require('./ServerProcess');
const TerminalService = require('./TerminalService');
const PhoneServe = require('./PhoneServe');
const TailscalePeers = require('./TailscalePeers');

let server;
let devices;
let browser;
let imports;
let deviceLoginLink;
let profile;
let kimiCuInstaller;
let terminals;
let phoneServe;
let phoneDoor;
let hub;
let callWindow;
let memberSync;
let memberOffer;
let removeMemberStatus;
let quitCleanup = null;
let quitClean = false;
let pendingInstall = null;

const sourceRunUpdate = Object.freeze({ supported: false, state: 'idle', version: null, error: null });

function terminalHandler(action) {
  return async (...args) => {
    try {
      return { ok: true, value: await action(...args) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error?.code || 'terminal_error',
          message: error?.code ? error.message : '终端操作失败',
        },
      };
    }
  };
}

function deviceHandler(action) {
  return async (...args) => {
    try {
      return { ok: true, value: await action(...args) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error?.code || 'device_offline',
          message: error?.code ? error.message : '设备操作失败',
        },
      };
    }
  };
}

function focusMainWindow() {
  const window = server?.window;
  if (!window || window.isDestroyed()) {
    if (server && !quitCleanup) server.ensureWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  if (process.platform === 'darwin') app.show();
  window.show();
  app.focus({ steal: true });
  window.focus();
}

app.setName(identity.internalName);

// 源码跑的时候 Dock 上是仓里那张图；正式包的图标由 Info.plist 指着的 icns 决定，不在这儿设。
if (process.platform === 'darwin' && !app.isPackaged) {
  app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
}

const userData = path.join(app.getPath('appData'), identity.internalName);
if (openDataDirectory(userData)) startApplication();

function openDataDirectory(directory) {
  try {
    prepareUserDataDirectory(directory);
    return true;
  } catch (error) {
    console.error(`数据目录不可用，App 起不来：${directory}：${error.code || ''} ${error.message}`);
    dialog.showErrorBox('数据目录权限不对，App 没有启动',
      `App 没能确认数据目录只有你自己能读写，为了保护里面的令牌没有启动。\n\n数据目录：${directory}\n\n里面的东西一样都没动。\n\n错误原因：${error.code ? `${error.code}：` : ''}${error.message}`);
    app.exit(1);
    return false;
  }
}

// 建不成、判不过时上面弹窗退出、这里不进来：⛔ 再设数据目录路径、⛔ 去拿「只开一个 App」那把锁、⛔ 跑 ready 以后的活。
function startApplication() {
  app.setPath('userData', userData);

  // One App per data directory: a second one would rewrite auth.json / config.json
  // under the first one's feet. exit (not quit) so nothing below runs or writes.
  const ownsDataDirectory = app.requestSingleInstanceLock();
  if (!ownsDataDirectory) {
    console.error(`另一个 App 已在用这个数据目录（${app.getPath('userData')}），这一个退出。`);
    app.exit(0);
  } else {
    app.on('second-instance', focusMainWindow);
  }

  if (ownsDataDirectory) app.whenReady().then(async () => {
    app.setAboutPanelOptions({
      applicationName: identity.displayName,
      credits: '图标由凪用 pencil-case（盏 & North）手绘 · https://github.com/Qizhan7/pencil-case',
    });
    browser = new BrowserController({
      createView: (options) => new WebContentsView(options),
      onState: (state) => {
        if (server?.window && !server.window.isDestroyed()) {
          server.window.webContents.send('browser:state', state);
        }
      },
    });
    server = new ServerProcess(browser);
    phoneServe = new PhoneServe({
      userData: app.getPath('userData'),
      port: () => server.port,
      logger: (message) => console.info(message),
    });
    server.onStatus?.((status) => {
      if (status.state === 'ready') void phoneServe.syncForLaunch();
    });
    const registry = new DeviceRegistry({ file: path.join(app.getPath('userData'), 'devices.json') });
    const backendInstaller = new RemoteBackendInstaller({
      userData, resourcesPath: process.resourcesPath, net, appVersion: appInstallVersion(app),
      onProgress: progress => {
        if (server.window && !server.window.isDestroyed()) {
          server.window.webContents.send('devices:install-progress', progress);
        }
      },
    });
    devices = new DeviceService({
      registry,
      server,
      backendInstaller,
      mainWindow: () => server.window,
      sendEvent: (deviceList) => {
        phoneDoor?.changed(deviceList);
        callWindow?.devicesChanged(deviceList);
        if (server.window && !server.window.isDestroyed()) {
          server.window.webContents.send('devices:event', deviceList);
        }
      },
      restartLocal: () => buildMenu.requestRestart(server),
    });
    phoneDoor = new RemotePhoneDoor({ userData: app.getPath('userData'), devices, findOpenPort });
    phoneDoor.changed(devices.hubDevices());
    hub = new HubService({ userData: app.getPath('userData'), devices, server, phoneServe,
      sendEvent: state => { if (server.window && !server.window.isDestroyed()) server.window.webContents.send('hub:event', state); } });
    const deviceLink = new DeviceLinkService({ server, phoneServe, onChanged: () => devices.refreshLink() });
    devices.setLinkService(deviceLink);
    memberOffer = new MemberOfferService({ phoneServe, deviceLink });
    deviceLink.setMemberOffer(memberOffer);
    const memberKeys = new MemberKeyStore({ userData: app.getPath('userData') });
    devices.setMemberKeyStore(memberKeys);
    memberSync = new MemberDeviceSync({ server, deviceLink, devices, registry, keys: memberKeys });
    removeMemberStatus = server.onStatus?.(status => { if (status.state === 'ready') void memberOffer.launch(); });
    const linkHandler = action => async (event, ...args) => {
      try { devices.listDevices(event); }
      catch { return { ok: false, error: { code: 'forbidden', message: '只有主窗口可以管理连接。' } }; }
      return action(...args);
    };
    const hubHandler = action => deviceHandler((event, ...args) => {
      devices.listDevices(event);
      return action(...args);
    });
    terminals = new TerminalService({
      mainWindow: () => server.window,
      homeDir: app.getPath('home'),
      env: process.env,
      remoteTerminal: (event, deviceId, cwd) => (
        devices.terminalConnection(event, deviceId, cwd)
      ),
      sendEvent: (event) => {
        if (server.window && !server.window.isDestroyed()) {
          server.window.webContents.send('terminal:event', event);
        }
      },
    });
    const claudeExecutable = new ClaudeExecutable();
    imports = new ImportService({
      dialog,
      connection: () => server.connection(),
      homeDir: app.getPath('home'),
      env: process.env,
      compressor: new ClaudeCompressor({
        locator: claudeExecutable,
        cwd: path.join(app.getPath('userData'), 'compress-cwd'),
        buildPrompt: buildCompressPrompt,
      }),
      piCompressor: new PiCompressor({ buildPrompt: buildCompressPrompt }),
      sendEvent: (event) => {
        if (server.window && !server.window.isDestroyed()) {
          server.window.webContents.send('import:event', event);
        }
      },
    });
    deviceLoginLink = new DeviceLoginLink({ devices, shell });
    profile = new ProfileService(app.getPath('userData'));
    kimiCuInstaller = new KimiCuInstaller();
    ipcMain.handle('connection', deviceHandler((event, deviceId) => {
      if (typeof deviceId !== 'string' || !deviceId.trim()) {
        throw Object.assign(new Error('请求必须指定设备。'), { code: 'unknown_device' });
      }
      return devices.connection(event, deviceId);
    }));
    const tailscalePeers = new TailscalePeers();
    ipcMain.handle('tailscale:peers', deviceHandler(event => {
      devices.listDevices(event);
      return tailscalePeers.list();
    }));
    registerDeviceHandlers({ ipcMain, deviceHandler, devices, terminals, phoneDoor, backendInstaller });
    ipcMain.handle('phone-door:get', async (event, id) => {
      try { devices.listDevices(event); return await phoneDoor.get(id); }
      catch { return { state: 'error', url: null, message: '无法读取手机访问设置。' }; }
    });
    ipcMain.handle('phone-door:open', async (event, id) => {
      try { devices.listDevices(event); return await phoneDoor.open(id); }
      catch { return { state: 'error', url: null, message: '无法开启手机访问。' }; }
    });
    registerAppSettingsHandlers({ ipcMain, handler: hubHandler, hub, loginItem: new AppLoginItem({ app, home: app.getPath('home') }) });
    ipcMain.handle('device-link:create-code', linkHandler(() => deviceLink.createCode()));
    ipcMain.handle('device-link:cancel-member', linkHandler(deviceHandler(id => memberSync.cancel(id))));
    ipcMain.handle('device-link:status', linkHandler(() => deviceLink.status()));
    ipcMain.handle('device-link:join', linkHandler((code, name) => deviceLink.join(code, name)));
    ipcMain.handle('device-link:retry', linkHandler(() => deviceLink.retry()));
    ipcMain.handle('device-link:leave', linkHandler(() => deviceLink.leave()));
    const conversationExport = new ConversationExport({ dialog, connection: () => server.connection(), mainWindow: () => server.window });
    ipcMain.handle('conversation:export', (event, input) => conversationExport.export(event, input));
    ipcMain.handle('import:pick-files', () => imports.pickImportFiles());
    ipcMain.handle('import:list-web', (_event, filePaths, cursor) => (
      imports.listWebConversations(filePaths, cursor)
    ));
    ipcMain.handle('import:list-cli', (_event, source, windowId, cursor) => (
      imports.listCliSessions(source, windowId, cursor)
    ));
    ipcMain.handle('import:plan', (_event, args) => imports.planImport(args));
    ipcMain.handle('import:conversation', (_event, args) => imports.importConversation(args));
    ipcMain.handle('import:cancel-compression', () => imports.cancelCompression());
    registerLoginLinkHandlers({ ipcMain, deviceHandler, link: deviceLoginLink });
    ipcMain.handle('app:focus-main-window', focusMainWindow);
    ipcMain.handle('login:pick-directory', async (_event, defaultPath) => {
      const result = await dialog.showOpenDialog(server.window, {
        title: '选择工作目录', buttonLabel: '选择文件夹', properties: ['openDirectory', 'createDirectory'],
        ...(typeof defaultPath === 'string' && path.isAbsolute(defaultPath) ? { defaultPath } : {}),
      });
      return result.canceled ? null : result.filePaths[0] || null;
    });
    ipcMain.handle('project:pick-directory', async () => {
      try {
        const result = await dialog.showOpenDialog(server.window, {
          title: '选择项目文件夹', buttonLabel: '选择文件夹', properties: ['openDirectory'],
        });
        return { ok: true, value: result.canceled ? null : result.filePaths[0] || null };
      } catch {
        return { ok: false, error: { code: 'directory_unavailable', message: '没能打开文件夹选择框，请再试一次。' } };
      }
    });
    const avatarImageConverter = new AvatarImageConverter();
    ipcMain.handle('avatar:convert-image', (_event, bytes, maxEdge) => avatarImageConverter.convert(bytes, maxEdge));
    registerProfileHandlers({ ipcMain, profile, mainWindow: () => server.window });
    callWindow = new CallWindow({ mini: new CallMini({ app, focusedWindow: () => BrowserWindow.getFocusedWindow(),
      openNotch: (_main, handlers) => CallNotch.launch({ ...handlers, platform: process.platform, executable: CallNotch.EXECUTABLE, spawn }),
      openCapsule: (mainWindow, handlers) => new CallCapsule({ mainWindow, page: 'call.html', ...handlers }) }) });
    registerCallHandlers({ ipcMain, devices, callWindow, mainWindow: () => server.window, focusMainWindow, dialog, fs,
      openMicrophoneSettings: () => openMicrophoneSettings({ platform: process.platform, shell, spawn }),
      microphoneAccess: () => microphoneAccess({ platform: process.platform, systemPreferences }) });
    ipcMain.handle('phone-serve:status', () => phoneServe.status());
    ipcMain.handle('phone-serve:enable', () => phoneServe.enable());
    ipcMain.handle('kimi-cu:install', () => kimiCuInstaller.install());
    browserIpc(ipcMain, browser);
    const popoutHandler = action => async (event, ...args) => {
      if (event.sender !== server.window?.webContents) return { ok: false, error: { code: 'popout_sender', message: '只能从主窗口操作浏览区。' } };
      try { return await action(...args); }
      catch (error) { return { ok: false, error: { code: 'popout_failed', message: error.message || '浏览区操作没有完成，请重试。' } }; }
    };
    ipcMain.handle('browser:popout-state', popoutHandler(() => ({ ok: true, value: server.browserPopout.getState() })));
    ipcMain.handle('browser:popout-recall', popoutHandler(() => server.browserPopout.recall()));
    ipcMain.handle('browser:popout-returned', popoutHandler(id => server.browserPopout.finishReturn(id)));
    ipcMain.handle('browser:popout-focus', popoutHandler(() => server.browserPopout.focus()));
    ipcMain.handle('terminal:open', terminalHandler((event, args) => terminals.open(event, args)));
    ipcMain.handle('terminal:write', terminalHandler((event, id, data) => (
      terminals.write(event, id, data)
    )));
    ipcMain.handle('terminal:resize', terminalHandler((event, id, cols, rows) => (
      terminals.resize(event, id, cols, rows)
    )));
    ipcMain.handle('terminal:close', terminalHandler((event, id) => terminals.close(event, id)));
    Menu.setApplicationMenu(buildMenu(server, callWindow));
    try {
      await server.prepare();
      server.launch();
    } catch (error) {
      server.broadcast('error', error.message);
      server.ensureWindow();
    }
  });

  const updates = ownsDataDirectory && app.isPackaged ? new AppUpdates({
    statuses: () => server.statuses(),
    dialog: (version) => {
      const options = {
        type: 'info',
        message: `新版 ${version} 已经下好`,
        detail: '现在重启就装上。点「稍后」这次打开不再问，下次打开还会问。',
        buttons: ['现在重启', '稍后'],
        defaultId: 0,
        cancelId: 1,
      };
      const window = server?.window;
      return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
    },
    tell: (update) => {
      if (server?.window && !server.window.isDestroyed()) server.window.webContents.send('app-update:event', update);
    },
    quitForUpdate: (install) => { pendingInstall = install; app.quit(); },
  }) : null;
  if (ownsDataDirectory) {
    ipcMain.handle('app-update:get', () => updates?.snapshot() ?? sourceRunUpdate);
    ipcMain.handle('app-update:check', () => updates?.check(true) ?? sourceRunUpdate);
  }

  app.on('window-all-closed', () => { if (!hub?.keepAlive()) app.quit(); });
  app.on('activate', () => { if (server && !quitCleanup) server.ensureWindow(); });
  app.on('before-quit', (event) => {
    if (quitClean) return;
    event.preventDefault();
    if (quitCleanup) return;
    imports?.cancelCompression();
    removeMemberStatus?.();
    memberOffer?.destroy?.();
    // 停后台先起（它同步关弹窗），退出等它收完（Windows 上带限时）才走，App 不能先退。
    const stopping = server?.stop();
    browser?.destroy();
    quitCleanup = Promise.all([
      Promise.resolve(stopping),
      Promise.resolve(callWindow?.hangUp()),
      Promise.resolve(terminals?.destroy?.()),
      Promise.resolve(memberSync?.destroy?.()).then(() => hub?.destroy?.()).then(() => devices?.destroy?.()),
    ]).finally(() => {
      quitClean = true;
      if (!pendingInstall) {
        app.quit();
        return;
      }
      const install = pendingInstall;
      pendingInstall = null;
      try {
        install();
      } catch (error) {
        console.error(`新版装不上，照旧退出：${error.message}`);
        app.quit();
      }
    });
  });

  updates?.start();
}