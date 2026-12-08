const fs = require('node:fs');
const path = require('node:path');

const WAKE_DELAY_MS = 50 * 60 * 1000;

// Memory-only, one opportunity per human DM. No startup scan or catch-up.
const { createSay } = require('./logbook');

function createLifetick({ manager, clock = { setTimeout, clearTimeout }, logger = null, logbook = null }) {
  const say = logger && typeof logger.warn === 'function'
    ? (level, text, { agent } = {}) => logger[level] && logger[level](agent ? `${agent}: ${text}` : text)
    : createSay({ logbook, kind: 'lifetick' });
  const pending = new Map();
  let stopped = false;

  function cancel(id) {
    const entry = pending.get(id);
    if (entry) clock.clearTimeout(entry.timer);
    pending.delete(id);
  }

  function humanMessage(id) {
    cancel(id);
    const config = manager.get(id);
    if (stopped || !config || config.transport !== 'local' || !config.lifetick) return;
    const entry = {};
    pending.set(id, entry);
    const refresh = manager.deps?.getHomeBridge?.()?.rosterPush?.refresh();
    if (refresh) void refresh.then(() => arm(id, entry));
    else arm(id, entry);
  }

  function body(id) {
    if (manager.deps?.identity?.originalStatus(manager.get(id), manager) !== false) return false;
    say('info', '心跳跳过身体', { agent: id });
    return true;
  }

  function arm(id, entry) {
    if (stopped || pending.get(id) !== entry) return;
    if (body(id)) { pending.delete(id); return; }
    entry.timer = clock.setTimeout(async () => {
      if (stopped || pending.get(id) !== entry) return;
      try {
        await manager.deps?.getHomeBridge?.()?.rosterPush?.refresh();
        if (stopped || pending.get(id) !== entry) return;
        if (body(id)) return;
        const current = manager.get(id);
        if (!current || current.transport !== 'local' || !current.lifetick
            || !manager.canReplace(id)) return;
        const message = current.wakeMessage ?? fs.readFileSync(
          path.join(__dirname, '../../kit/seat/wake-message.md'), 'utf8',
        );
        await manager.sendBackgroundMessage(id, message, {
          showReply: true, delivery: 'lifetick', caller: 'heartbeat',
          freshness: () => pending.get(id) !== entry || body(id) ? { skip: true, reason: 'heartbeat_claim_changed' } : null,
        });
      } catch (error) {
        say('warn', error.message, { agent: id });
      } finally {
        if (pending.get(id) === entry) pending.delete(id);
      }
    }, WAKE_DELAY_MS);
    entry.timer?.unref?.();
  }

  function stop() {
    stopped = true;
    for (const id of pending.keys()) cancel(id);
  }

  return { humanMessage, cancel, stop };
}

module.exports = createLifetick;
