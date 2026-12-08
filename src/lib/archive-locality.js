'use strict';

const dmLivesAtHome = require('./dm-lives-at-home');

// 「这些窗口的原话在不在这台」这一条判断只有一份：conversation-export 和 memory 各自把回包
// 的人话写在自己那边。回 'home_required' / 'not_local' / null。
function archiveLocality(homeKind, windows) {
  if (windows.some((window) => dmLivesAtHome(homeKind, window))) return 'home_required';
  if (windows.some((window) => window.bridged || window.transport !== 'local')) return 'not_local';
  return null;
}

module.exports = archiveLocality;