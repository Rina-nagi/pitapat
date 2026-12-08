'use strict';

function threadSideWindow(windows, thread) {
  return windows.find((window) => window.side
    && (window.side.branch === thread || window.side.parentThread === thread)) || null;
}

module.exports = { threadSideWindow };
