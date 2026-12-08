'use strict';

function arm(record, { now, setTimer, clearTimer, stallMs, timeoutMs, onStall, onTimeout }) {
  record.activityWaiter = () => {
    clearTimer(record.stallTimer);
    const remaining = Math.max(0, stallMs - (now() - record.lastActivityAt));
    record.stallTimer = setTimer(onStall, remaining);
    record.stallTimer?.unref?.();
  };
  record.activityWaiter();
  const remaining = Math.max(0, timeoutMs - (now() - record.startedAt));
  record.timeoutTimer = setTimer(onTimeout, remaining);
  record.timeoutTimer?.unref?.();
}

function clear(record, clearTimer, keepDeadline) {
  if (!record) return;
  record.activityWaiter = null;
  clearTimer(record.stallTimer);
  record.stallTimer = null;
  if (keepDeadline) return;
  clearTimer(record.timeoutTimer);
  record.timeoutTimer = null;
}

module.exports = { arm, clear };
