'use strict';

const { threadActor } = require('./identity');
const deviceKeyMay = require('./device-key-may');

function requestThreadActor(req, manager, { homeOnly = false } = {}) {
  if (req.mousecrewAuth?.kind !== 'scoped') return null;
  const actorFor = (agent) => {
    if (!agent) return null;
    return homeOnly ? manager.get(agent)?.workspaceIdentity?.id || null : threadActor(manager, agent);
  };
  const signed = req.mousecrewAgent || req.mousecrewAuth.agent;
  const origin = req.mousecrewOriginatingAgent || signed;
  const actor = actorFor(origin);
  if (!actor) return null;
  if (signed === origin || signed === actor || actorFor(signed) === actor) return actor;
  return null;
}

function privateThread(row) {
  return row && (row.space === 'private' || row.space === '私有');
}

function threadAccess(req, manager, row, { write = false, changeSpace = false, homeOnly = false } = {}) {
  const scoped = req.mousecrewAuth?.kind === 'scoped';
  const actor = requestThreadActor(req, manager, { homeOnly });
  const privateRow = privateThread(row);
  if (privateRow && (req.mousecrewAuth?.kind === 'device' || (scoped && actor !== row.owner))) return 'hide';
  const writer = req.method === 'POST' && /^\/api\/threads\/[^/]+\/log\/?$/i.test(req.path)
    ? req.body?.who : row.owner;
  if (write && (!deviceKeyMay(req, { mouse: writer })
      || (req.method === 'PATCH' && req.body?.field === 'owner'
        && !deviceKeyMay(req, { mouse: req.body.value })))) return 'forbid';
  if (changeSpace) return scoped && actor === row.owner ? 'allow' : 'forbid';
  if (!privateRow) return 'allow';
  if (!scoped) return write ? 'forbid' : 'allow';
  return 'allow';
}

function threadCreateAccess(req, manager, row) {
  const access = threadAccess(req, manager, row);
  if (access !== 'allow') return access;
  return deviceKeyMay(req, { mouse: row.owner }) ? 'allow' : 'forbid';
}

function threadListAccess(req, manager, space, { homeOnly = false } = {}) {
  const scoped = req.mousecrewAuth?.kind === 'scoped';
  if (scoped && (typeof space !== 'string' || !['public', 'private', '工作'].includes(space))) {
    return { access: 'forbid', actor: null };
  }
  return { access: 'allow', actor: scoped ? requestThreadActor(req, manager, { homeOnly }) : null };
}

function askListAccess(req, space) {
  if (req.mousecrewAuth?.kind !== 'scoped' || space === undefined || space === 'public') return 'allow';
  if (typeof space !== 'string' || space === 'all') return 'forbid';
  return 'empty';
}

function visibleThreadRows(req, manager, rows, { homeOnly = false } = {}) {
  if (req.mousecrewAuth?.kind === 'device') return rows.filter(row => !privateThread(row));
  if (req.mousecrewAuth?.kind !== 'scoped') return rows;
  const actor = requestThreadActor(req, manager, { homeOnly });
  return rows.filter((row) => !privateThread(row) || (actor && row.owner === actor));
}

// The same verdict as visibleThreadRows, as a value instead of a row filter —
// the routes hand it down into SQL (see lib/thread-reads.js). The judgement
// itself stays here and only here; what changes is who carries it to the rows.
//   all      → { privateMode: 'none' }        a device key never sees a private thread
//   scoped   → { privateMode: 'owner', owner }  only the caller's own
//   anything else → { privateMode: 'all' }
function visibilityScope(req, manager, { homeOnly = false } = {}) {
  if (req.mousecrewAuth?.kind === 'device') return { privateMode: 'none', owner: null };
  if (req.mousecrewAuth?.kind === 'scoped') {
    return { privateMode: 'owner', owner: requestThreadActor(req, manager, { homeOnly }) };
  }
  return { privateMode: 'all', owner: null };
}

module.exports = {
  askListAccess,
  privateThread,
  requestThreadActor,
  threadAccess,
  threadCreateAccess,
  threadListAccess,
  visibleThreadRows,
  visibilityScope,
};
