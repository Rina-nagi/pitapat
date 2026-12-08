'use strict';

// 输出流里钩子的 `hook_response` 算不算「坏了」，只在这一处判。超时和按停止在流里
// 一模一样，只能靠 abort 那笔账分。

function hookBroken(event, abortRequested) {
  if (event.outcome === 'error') return event.exit_code !== 2;
  if (event.outcome === 'cancelled') return !abortRequested;
  return false;
}

module.exports = hookBroken;
