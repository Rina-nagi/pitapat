const DeviceKeyStore = require('./device-keys');
const DevicePairing = require('./device-pairing');
const DeviceLink = require('./device-link');
const DeviceOffers = require('./device-offers');
const { createDeviceOffersRouter } = require('../routes/device-offers');
const { createDeviceLinkRouter } = require('../routes/device-link');
const { createDevicePairRouter } = require('../routes/device-pair');
const { createRequireToken } = require('./require-token');
const { createDeviceKeysRouter } = require('../routes/device-keys');
const { createHomeBridgeRouter } = require('../routes/home-bridge');
const { localNamesOf } = require('./bridged-roster');
const MemberArchiveMove = require('./MemberArchiveMove');
const LinkedArchiveMove = require('./LinkedArchiveMove');
const { attachHomeDelivered } = require('./HomeDelivered');
const MemberMemoryMove = require('./MemberMemoryMove');
const createMemoryMoveRouter = require('../routes/memory-move');

function createDeviceAccess({ tokenFile, dataDir, logbook, scopedTokens, phoneKeys, manager, privateFiles }) {
  const revokeListeners = [];
  const deviceKeys = new DeviceKeyStore({ file: DeviceKeyStore.deviceKeysFile(tokenFile), logbook, privateFiles,
    onRevoked: id => { for (const listener of revokeListeners) listener(id); } });
  const pairing = new DevicePairing({ deviceKeys });
  const link = new DeviceLink({ directory: dataDir, deviceKeys, pairing, privateFiles });
  const offers = new DeviceOffers({ logbook });
  revokeListeners.push(id => offers.revoke(id));
  const gate = createRequireToken({ tokenFile, logbook, scopedTokens, phoneKeys, deviceKeys, link, privateFiles });
  const mount = (app, requireToken, homeBridge, conversationArchive, memory) => {
    if (homeBridge?.config?.kind === 'mousecrew' && homeBridge.group)
      new LinkedArchiveMove({ link, homeBridge, logbook,
        member: new MemberArchiveMove({ manager, homeBridge, conversationArchive }),
        memoryMember: new MemberMemoryMove({ manager, homeBridge, memory }) });
    if (homeBridge?.config?.kind === 'mousecrew' && homeBridge.group)
      attachHomeDelivered({ link, homeBridge, manager, store: conversationArchive.repository.store, logbook });
    app.use(createMemoryMoveRouter({ manager, memory, homeBridge, requireToken }));
    app.use(createDeviceKeysRouter({ deviceKeys, requireToken }));
    app.use(createDevicePairRouter({ pairing, requireToken }));
    app.use(createDeviceLinkRouter({ link, requireToken }));
    app.use(createDeviceOffersRouter({ offers, requireToken }));
    app.use(createHomeBridgeRouter({ homeBridge, requireToken }));
  };
  const deviceNameForKey = id => {
    try { return deviceKeys.list().find(device => device.id === id)?.name ?? null; }
    catch { return null; }
  };
  const readDeviceBindings = () => deviceKeys.bindings();
  // 收回一把设备钥匙那一下的通知口。server.js 顶格、⛔ 改，所以沿它已经递给 agents 路由的
  // 这个把手送出去；订阅的是 bridged-roster（那几台的登记在它的内存里）。
  const deviceBindings = { read: readDeviceBindings, write: (id, binding) => deviceKeys.bindRoster(id, binding),
    onRevoked: listener => { revokeListeners.push(listener); } };
  const readLocalDeviceNames = () => manager.list().filter(cfg => !cfg.bridged).flatMap(localNamesOf);
  return { gate, mount, deviceNameForKey, readDeviceBindings, deviceBindings, readLocalDeviceNames };
}

module.exports = createDeviceAccess;
