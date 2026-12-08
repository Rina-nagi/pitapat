// balanceProbe.js — thin adapter: the /mousecrew-balance-* commands turn into
// usage-v1 event-bus requests and the payloads ride back on ui.notify under
// the mousecrew-balance: prefix. Which providers to ask and how to read the
// answers is the launching backend's decision, not this file's.

const NOTIFY_PREFIX = 'mousecrew-balance:';
const OFFER_DEADLINE_MS = 15_000;
const SETTLE_GRACE_MS = 2_000;

// usage-v1 answers arrive as a synchronous offer during emit(): a matching
// service calls respond() before its handler first awaits, and the offer
// window closes when emit() returns. An accepted offer may still be a pending
// promise; the deadline bounds the whole exchange.
function ask(pi, ctx, channel, providerId, extra) {
  return new Promise((resolve) => {
    const session = ctx.sessionManager;
    const sessionId = session.getSessionId();
    const controller = new AbortController();
    let open = true;
    let offered = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      open = false;
      clearTimeout(deadline);
      clearTimeout(force);
      resolve(result);
    };
    const deadline = setTimeout(() => {
      controller.abort();
      // give the service a moment to settle on its own cancel path
      force = setTimeout(() => finish({ providerId, status: 'unavailable', reason: 'timeout' }), SETTLE_GRACE_MS);
    }, OFFER_DEADLINE_MS);
    let force;
    try {
      pi.events.emit(channel, {
        session, sessionId, providerId, signal: controller.signal,
        ...(extra || {}),
        respond(result) {
          const accepted = open && !offered;
          if (accepted) offered = true;
          void Promise.resolve(result).then(
            (value) => {
              if (!accepted) return;
              let current = false;
              try { current = ctx.sessionManager === session && session.getSessionId() === sessionId; } catch { /* gone */ }
              finish(current ? value : { providerId, status: 'unavailable', reason: 'stale-context' });
            },
            () => { if (accepted) finish({ providerId, status: 'unavailable', reason: 'protocol-error' }); },
          );
          return accepted;
        },
      });
    } catch {
      finish({ providerId, status: 'unavailable', reason: 'protocol-error' });
    }
    open = false;
    if (!offered) finish({ providerId, status: 'no-service' });
  });
}

function providerIds(args) {
  return String(args || '').split(/\s+/).filter(id => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id));
}

module.exports = function balanceProbe(pi) {
  pi.registerCommand('mousecrew-balance-capabilities', {
    description: 'report usage-v1 capabilities for the providers named in the argument',
    handler: async (args, ctx) => {
      const results = [];
      for (const providerId of providerIds(args)) {
        results.push(await ask(pi, ctx, 'usage:capabilities:v1', providerId));
      }
      ctx.ui.notify(NOTIFY_PREFIX + JSON.stringify({ kind: 'capabilities', results }), 'info');
    },
  });
  pi.registerCommand('mousecrew-balance-query', {
    description: 'refresh usage-v1 balance reports for the providers named in the argument',
    handler: async (args, ctx) => {
      const results = [];
      for (const providerId of providerIds(args)) {
        results.push(await ask(pi, ctx, 'usage:query:v1', providerId, { refresh: true }));
      }
      ctx.ui.notify(NOTIFY_PREFIX + JSON.stringify({ kind: 'query', results }), 'info');
    },
  });
};
