const express = require('express');
const { API_VERSIONS } = require('../lib/api-v1');

function createHealthRouter({ manager, serverManifest, serverStartedAt, homeBridge, requireToken, getBrowserMcp }) {
  if (typeof getBrowserMcp !== 'function') {
    throw new TypeError('getBrowserMcp is required');
  }
  const router = express.Router();
  router.get('/healthz', (req, res) => res.json({
    ok: true,
    agents: manager.list().length,
    version: serverManifest.version,
    protocol: serverManifest.protocol,
    apiVersions: API_VERSIONS,
    capabilities: serverManifest.capabilities,
    now: new Date().toISOString(),
    startedAt: serverStartedAt,
    ...(homeBridge ? { homeBridge: homeBridge.status() } : {}),
  }));
  router.get('/api/browser/owner', requireToken, (_req, res) => {
    const browserMcp = getBrowserMcp();
    if (!browserMcp) {
      return res.json({ available: false, owner: null, releasePending: false });
    }
    return res.json({ available: true, ...browserMcp.ownerState() });
  });
  return router;
}

module.exports = { createHealthRouter };
