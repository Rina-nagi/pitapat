'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const baseline = require('./fixtures/legacy-side-baseline.json');
const { sideDisplayName, homeIdFor } = require('../src/lib/side-window');
const { createSideThreads } = require('../src/lib/side-threads');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createWindowOpening } = require('../src/lib/window-opening');
const { normalizeAgent } = require('../src/config');
const { homeUrl, homeThreadName } = require('./home-thread-url.cjs');

test('the 0470110 five-mouse 17-side roster keeps names, identities, owners, and order destinations', async () => {
  assert.equal(baseline.generatedFrom, '04701101496b871da561534f6f29666f74ec435f');
  assert.equal(baseline.groups.length, 5);
  assert.equal(baseline.sides.length, 17);

  const parents = baseline.groups.map((group) => ({
    id: group.parentId,
    displayName: group.parentName,
    workspace: group.workspace,
    transport: 'local',
    runner: 'pi',
    homeIdentity: { id: group.homeId, aliases: [] },
  }));
  const sidesRows = baseline.sides.map((row) => ({
    id: row.sideId,
    displayName: row.displayName,
    workspace: row.workspace,
    transport: 'local',
    runner: 'pi',
    homeIdentity: { id: row.homeIdentity, aliases: [row.displayName] },
    side: {
      parent: row.parentId,
      branch: row.displayName,
      parentThread: row.topic,
      collected: false,
      resume: 'session',
    },
  }));
  const workspaces = baseline.groups.map((group) => ({
    id: group.workspace, displayName: group.parentName, workDir: `/tmp/${group.workspace}`,
    homeIdentity: { id: group.homeId, name: group.parentName, aliases: [`${group.homeId}-alias`] },
  }));
  const roster = [...parents, ...sidesRows].map(row => normalizeAgent(row, workspaces));
  const mainRows = baseline.sides.map((row) => ({
    name: row.topic, thread: row.topic, kind: '主线', project: 'legacy-project',
  }));
  const branchRows = baseline.sides.map((row) => ({
    name: row.displayName, thread: row.displayName, kind: '分支',
    parent: row.topic, owner: row.branchOwner, project: 'legacy-project',
  }));
  const orderThreads = new Map(baseline.sides.map((row, index) => [`LEG-${index + 1}`, row.topic]));
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(_method, endpoint) {
      if (endpoint.startsWith('/api/orders/')) {
        const id = decodeURIComponent(endpoint.slice('/api/orders/'.length));
        return { id, thread: orderThreads.get(id) || null };
      }
      if (endpoint.startsWith('/api/threads?')) {
        const query = homeUrl(endpoint).searchParams;
        return { threads: branchRows.filter(row => row.parent === query.get('parent')
          && row.owner === query.get('owner')).slice(0, Number(query.get('limit'))), nextCursor: null };
      }
      if (endpoint.startsWith('/api/threads/')) {
        const name = homeThreadName(endpoint);
        return [...mainRows, ...branchRows].find((row) => row.name === name) || { error: 'missing' };
      }
      throw new Error(`unexpected ${endpoint}`);
    },
  };
  const threads = createSideThreads({ store: null, homeBridge });
  const sideWindows = {
    threads,
    async open() { throw new Error('legacy awake side must be reused'); },
    async resume() { throw new Error('legacy awake side must not resume'); },
  };
  const rosterStore = { roster, workspaces };
  const manager = {
    get: (id) => roster.find((row) => row.id === id) || null,
    runtime: () => ({ listSessions: () => ({ sessions: [] }) }),
  };
  const openings = createWindowOpening({
    manager, rosterStore, sides: sideWindows, homeBridge, validateConfig: () => null,
  });
  const queue = createSideQueue({ sides: sideWindows, openings, threads, rosterStore });
  openings.setQueue(queue);
  const dispatch = createSideDispatch({
    openings, rosterStore, homeBridge, threads, queue,
  });

  for (let index = 0; index < baseline.sides.length; index += 1) {
    const expected = baseline.sides[index];
    const parent = roster.find((row) => row.id === expected.parentId);
    assert.equal(sideDisplayName(parent.displayName, expected.topic), expected.displayName);
    assert.equal(homeIdFor(parent.homeIdentity.id, expected.sideId), expected.homeIdentity);
    const branch = await threads.branchFor(parent, expected.topic);
    assert.equal(branch.owner, expected.branchOwner);
    const routed = await dispatch.routeOrder(expected.parentId, `LEG-${index + 1}`, () => {});
    assert.equal(routed.id, expected.orderDestination);
  }
});
