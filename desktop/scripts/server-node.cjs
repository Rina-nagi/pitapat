const version = '22.23.5';
const stem = `node-v${version}-linux-x64`;
const url = `https://nodejs.org/dist/v${version}/${stem}.tar.xz`;
const sha256 = 'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8';

module.exports = Object.freeze({ version, stem, url, sha256 });
