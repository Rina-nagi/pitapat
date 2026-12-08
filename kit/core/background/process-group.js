const stopWindowsProcessGroup = require('./stopWindowsProcessGroup');

function stopProcessGroup(pid, graceMs = 3000) {
  if (process.platform === 'win32') return stopWindowsProcessGroup(pid);
  if (!Number.isInteger(pid) || pid < 2) throw new TypeError('process group id must be a positive integer');
  try { process.kill(-pid, 'SIGTERM'); } catch (error) {
    // macOS answers EPERM, not ESRCH, while the group's only members are zombies nobody has reaped yet.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
  const deadline = Date.now() + graceMs;
  return new Promise(resolve => {
    const check = () => {
      try { process.kill(-pid, 0); } catch (error) {
        if (error.code === 'ESRCH') return resolve();
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        setTimeout(check, Math.min(50, remaining));
        return;
      }
      try { process.kill(-pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') console.error(`background process group ${pid} kill failed: ${error.message}`);
      }
      resolve();
    };
    check();
  });
}

module.exports = stopProcessGroup;
