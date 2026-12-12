function sourceTimeout() {
  const error = new Error('project discovery source timed out');
  error.code = 'source_timeout';
  return error;
}

module.exports = async function withDeadline(action, { deadline = Infinity, now = Date.now, timeoutError = sourceTimeout } = {}) {
  const remaining = deadline - now();
  if (remaining <= 0) throw timeoutError();
  if (!Number.isFinite(remaining)) return action();

  let timer;
  try {
    return await Promise.race([
      new Promise(resolve => resolve(action())),
      new Promise((resolve, reject) => {
        // Node timers run on the monotonic clock while `now` defaults to the wall
        // clock, so a timer can fire a millisecond before now() reaches the
        // deadline. Reporting the timeout then would let the next step see time
        // left and start; wait out the remainder by now() first.
        const expire = () => {
          const left = deadline - now();
          if (left > 0) timer = setTimeout(expire, left);
          else reject(timeoutError());
        };
        timer = setTimeout(expire, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
