'use strict';

function uncollectedWindows(windows) {
  return windows.filter((window) => window?.side?.collected !== true);
}

module.exports = { uncollectedWindows };
