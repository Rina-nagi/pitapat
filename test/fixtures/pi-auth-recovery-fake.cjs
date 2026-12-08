'use strict';

function createFakePiAuth({
  fail = false,
  tokenFor = label => `header.${Buffer.from(JSON.stringify({ label })).toString('base64url')}.signature`,
  now = () => Date.now(),
  storedOffsetMs = 0,
  lifetimeMs = 10 * 86400_000,
} = {}) {
  const credentials = new Map();
  let last = null;
  let forceCount = 0;
  let readCount = 0;
  let refreshed = false;
  const calls = [];
  const fresh = () => ({
    type: 'oauth',
    access: tokenFor('old'),
    refresh: 'refresh-old',
    expires: now() + 6 * 86400_000 + storedOffsetMs,
  });
  const stateFor = (cfg) => {
    const key = cfg?.pi?.env?.PI_CODING_AGENT_DIR || '__default';
    if (!credentials.has(key)) credentials.set(key, fresh());
    return credentials.get(key);
  };
  const validityOf = (raw) => {
    const match = /^(\d+)(ms|s|m|h)$/.exec(raw);
    if (!match) throw new Error(`bad min-expiry ${raw}`);
    const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
    return Number(match[1]) * factor;
  };
  return {
    calls,
    readCredential: async (cfg) => {
      readCount += 1;
      last = stateFor(cfg);
      return { ...last };
    },
    runCommand: async (_command, args, options) => {
      calls.push(args);
      const index = args.indexOf('--min-expiry');
      if (index < 0) throw new Error('missing --min-expiry');
      const raw = args[index + 1];
      if (raw !== '5m') forceCount += 1;
      const validity = validityOf(raw);
      const current = last = stateFor({ pi: { env: options?.env || {} } });
      if (current.expires > now() + validity) {
        return { stdout: `${current.access}\n`, stderr: '' };
      }
      if (fail) throw new Error('fake refresh failed');
      Object.assign(current, {
        access: tokenFor('new'),
        refresh: 'refresh-new',
        expires: now() + lifetimeMs,
      });
      refreshed = true;
      return { stdout: `${current.access}\n`, stderr: '' };
    },
    get forceCount() { return forceCount; },
    get readCount() { return readCount; },
    get refreshed() { return refreshed; },
    get current() { return { ...(last || stateFor({ pi: { env: {} } })) }; },
  };
}

module.exports = createFakePiAuth;