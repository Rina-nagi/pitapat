const path = require('node:path');

module.exports = {
  target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
  category: 'public.app-category.developer-tools',
  identity: 'ANQI OU (B27QT9PQDY)',
  hardenedRuntime: true,
  gatekeeperAssess: false,
  notarize: false,
  entitlements: path.join(__dirname, 'entitlements.mac.plist'),
  entitlementsInherit: path.join(__dirname, 'entitlements.mac.plist'),
  extendInfo: { NSMicrophoneUsageDescription: '打电话时，Pitapat 要用麦克风听你说话。' },
};
