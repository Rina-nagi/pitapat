import { createRequire } from 'node:module';
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { groupSampleData } from './group-sample-data.mjs';

export async function startGroupSampleServer(repo, directory, assets) {
  const require = createRequire(path.join(repo, 'package.json'));
  const express = require('express'), GroupNames = require(path.join(repo, 'src/lib/GroupNames.js'));
  const { open } = require(path.join(repo, 'src/db'));
  const { buildIdentity } = require(path.join(repo, 'src/lib/identity.js'));
  const { MeetingService } = require(path.join(repo, 'src/lib/meeting-service.js'));
  const { createGroupRouter } = require(path.join(repo, 'src/routes/group.js'));
  const { createMeetingsRouter } = require(path.join(repo, 'src/routes/meetings.js'));
  const { createApiV1 } = require(path.join(repo, 'src/lib/api-v1.js'));
  const agents = Object.entries(groupSampleData().agents).map(([id, agent]) => ({ id, ...agent }));
  const identity = buildIdentity(agents), manager = { list: () => agents, get: id => agents.find(agent => agent.id === id) };
  const store = open(path.join(directory, 'meetings.db'));
  const dispatcher = { deliverTo() { throw new Error('Sample must never deliver to an agent'); } };
  let nextId = 0, names = new GroupNames(directory), failNameWrite = false;
  const meetings = new MeetingService({ store, identity, manager, dispatcher, meetingsDir: path.join(directory, 'archives'), now: () => new Date('2026-11-05T05:00:00Z'), idFactory: () => `room-${++nextId}`, publishRequest() {} });
  meetings.create({ topic: '界面讨论室', initiator: 'human', members: ['a', 'b'] }, false);
  const paused = meetings.create({ topic: '暂停中的会议', initiator: 'human', members: ['a', 'b'] }, false);
  const pausedRoom = meetings.get(paused.id); pausedRoom.status = 'paused'; meetings.save(pausedRoom, false);
  const archived = meetings.create({ topic: '已归档会议', initiator: 'human', members: ['a', 'b'] }, false);
  const archivedRoom = meetings.get(archived.id); archivedRoom.status = 'ended'; meetings.save(archivedRoom, false);
  const app = express(), calls = [], unexpected = [];
  app.use(express.json());
  app.use(createApiV1());
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      const record = { method: req.method, route: req.path, body: req.body, authenticated: req.get('Authorization') === 'Bearer fixture-group-samples' };
      calls.push(record); res.on('finish', () => { record.status = res.statusCode; });
    }
    next();
  });
  const requireToken = (req, res, next) => req.get('Authorization') === 'Bearer fixture-group-samples' ? next() : res.status(401).json({ error: 'fixture credential missing' });
  const allowed = new Set(['GET /api/user-notifications', 'GET /api/group-names', 'PUT /api/group-names', 'GET /api/meetings', 'GET /api/home-group/settings', 'PUT /api/home-group/settings']);
  app.use('/api', (req, res, next) => {
    if (allowed.has(`${req.method} ${req.originalUrl.split('?')[0]}`) || /^(GET|PATCH) \/api\/meetings\/room-\d+(?:\/history)?$/.test(`${req.method} ${req.originalUrl.split('?')[0]}`)) return next();
    unexpected.push(`${req.method} ${req.originalUrl}`); return res.status(500).json({ error: 'unexpected sample request' });
  });
  app.get('/api/user-notifications', requireToken, (_req, res) => res.json({ notifications: [] }));
  let settings = { groups: { app: { senders: ['human', 'a-sleep'], fallbackMinutes: 10 }, home: { senders: ['家里的朋友'], fallbackMinutes: 10 } } };
  app.get('/api/home-group/settings', requireToken, (_req, res) => res.json(settings));
  app.put('/api/home-group/settings', requireToken, (req, res) => { const { group, senders, fallbackMinutes } = req.body; settings = { groups: { ...settings.groups, [group]: { senders, fallbackMinutes } } }; res.json(settings); });
  const attachmentDir = path.join(directory, 'attachments'); mkdirSync(attachmentDir);
  const groupRouter = createGroupRouter({ hub: {}, dispatcher, identity, manager, requireToken, attachmentDir, groupNames: {
    snapshot: () => names.snapshot(),
    update(group, name) {
      if (!failNameWrite) return names.update(group, name);
      const save = names._save;
      names._save = () => { throw new Error('group_names_write_failed'); };
      try { return names.update(group, name); } finally { names._save = save; }
    },
  } });
  app.use((req, res, next) => req.path.startsWith('/api/') ? groupRouter(req, res, next) : next());
  const meetingRouter = createMeetingsRouter({ meetings, requireToken });
  app.use((req, res, next) => req.path.startsWith('/api/') ? meetingRouter(req, res, next) : next());
  app.get('/sample/state', (_req, res) => res.json({ names: names.snapshot(), meetings: meetings.list(), calls, unexpected, settings }));
  app.post('/sample/control', (req, res) => {
    if (req.body.action === 'fail-name-write') failNameWrite = req.body.value;
    else if (req.body.action === 'reload-names') { const before = names.snapshot(); names = new GroupNames(directory); assert.deepEqual(names.snapshot(), before); }
    else if (req.body.action === 'seed-names') { names.update('app', '新的工单群'); names.update('home', '新的家群'); }
    else if (req.body.action === 'seed-long-names') { names.update('app', '群'.repeat(60)); names.update('home', '家'.repeat(60)); }
    else return res.status(400).json({ error: 'unknown fixture control' });
    res.json({ names: names.snapshot() });
  });
  app.use('/desktop', express.static(path.join(assets, 'desktop')));
  app.use('/mobile', express.static(path.join(assets, 'mobile')));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, calls, unexpected, names: () => names.snapshot(), meetings: () => meetings.list(), async close() { await new Promise(resolve => server.close(resolve)); meetings.detach(); store.close(); } };
}
