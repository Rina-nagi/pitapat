const path = require('node:path');
const { Arch } = require('electron-builder');
const identity = require('../main/AppIdentity');
const packageContents = require('../scripts/package-contents.cjs');
const { version } = require('../../package.json');
const { devDependencies } = require('../package.json');

module.exports = {
  appId: identity.appId,
  productName: identity.displayName,
  copyright: 'Copyright © 2026 Rina-nagi',
  extraMetadata: { version },
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  asar: true,
  // 后台那一半整个留在盘上（<resources>/app.asar.unpacked/<这里每一行>），Electron 那一半进包里：
  // src、kit、bin、根 node_modules 交给外部进程时都是真路径，手机前端目录后台直接读，
  // 原生模块和它们旁边的辅助程序（node-pty 的 spawn-helper、conpty 里的 dll/exe、Mac 的刘海帮手）也得是真文件。
  asarUnpack: ['src/**/*', 'kit/**/*', 'bin/**/*', 'node_modules/**/*',
    'desktop/renderer/dist-mobile/**/*', 'desktop/notch/dist/**/*', 'package.json', '**/*.node', '**/node-pty/prebuilds/**'],
  npmRebuild: false,
  electronVersion: devDependencies.electron,
  files: ['**/*', 'desktop/node_modules{,/**/*}'],
  afterPack(context) {
    const resources = context.packager.getResourcesDir(context.appOutDir);
    packageContents({ resources, runtime: path.join(resources, 'app'),
      stage: context.packager.info.appDir, platform: context.electronPlatformName, arch: Arch[context.arch] });
  },
  publish: [{ provider: 'github', owner: 'Rina-nagi', repo: 'pitapat' }],
};
