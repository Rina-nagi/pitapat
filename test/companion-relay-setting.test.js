const { assert, boot, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');

const DEFAULT = { enabled: true, content: 'messages' };

async function start(t, { companion, work } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-relay-'));
  const dir = (name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  };
  const workspaces = [
    { id: 'companion', displayName: 'Companion', workDir: dir('companion'), companion: true,
      ...(companion === undefined ? {} : { conversationRelay: companion }) },
    { id: 'work', displayName: 'Work', workDir: dir('work'),
      ...(work === undefined ? {} : { conversationRelay: work }) },
  ];
  const raw = [
    { id: 'companion-main', displayName: 'Companion', workspace: 'companion' },
    { id: 'work-main', displayName: 'Work', workspace: 'work' },
  ].map(row => ({ ...row, transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  const app = await boot(t, raw.map(agent => normalizeAgent(agent, workspaces)), {}, { workspaces, agents: raw });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listed = async () => {
    const result = await app.call('GET', '/api/workspaces');
    assert.equal(result.status, 200);
    return Object.fromEntries(result.body.workspaces.map(row => [row.id, row]));
  };
  const stored = () => Object.fromEntries(JSON.parse(fs.readFileSync(app.agentsFile, 'utf8'))
    .workspaces.map(row => [row.id, row]));
  return { app, listed, stored };
}

test('companion relay reads as on with conversation messages until it is written; other workspaces have no relay', async (t) => {
  const { listed } = await start(t);
  const rows = await listed();
  assert.deepEqual(rows.companion.conversationRelay, DEFAULT);
  assert.equal(Object.hasOwn(rows.work, 'conversationRelay'), false);
});

test('changing only the switch keeps the content, and changing only the content keeps the switch', async (t) => {
  const { app, listed, stored } = await start(t);
  const off = await app.call('PATCH', '/api/workspaces/companion', { conversationRelay: { enabled: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.workspace.conversationRelay, { enabled: false, content: 'messages' });
  assert.deepEqual((await listed()).companion.conversationRelay, { enabled: false, content: 'messages' });
  assert.deepEqual(stored().companion.conversationRelay, { enabled: false, content: 'messages' });

  const tools = await app.call('PATCH', '/api/workspaces/companion', { conversationRelay: { content: 'messages_and_tools' } });
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.body.workspace.conversationRelay, { enabled: false, content: 'messages_and_tools' });
  assert.deepEqual((await listed()).companion.conversationRelay, { enabled: false, content: 'messages_and_tools' });
  assert.deepEqual(stored().companion.conversationRelay, { enabled: false, content: 'messages_and_tools' });
});

for (const [label, written, expected] of [
  ['a whole value that is not an object', 'yes', DEFAULT],
  ['a switch and a content that are both broken', { enabled: 'no', content: 'everything' }, DEFAULT],
  ['a good switch next to a broken content', { enabled: false, content: 'bogus' }, { enabled: false, content: 'messages' }],
  ['a broken switch next to a good content', { enabled: 0, content: 'messages_and_tools' }, { enabled: true, content: 'messages_and_tools' }],
]) {
  test(`a stored relay with ${label} still boots and reads the broken part as default`, async (t) => {
    const { listed } = await start(t, { companion: written });
    assert.deepEqual((await listed()).companion.conversationRelay, expected);
  });
}

test('a relay written by hand on another workspace is not listed', async (t) => {
  const { listed } = await start(t, { work: { enabled: false, content: 'messages' } });
  const rows = await listed();
  assert.equal(Object.hasOwn(rows.work, 'conversationRelay'), false);
  assert.deepEqual(rows.companion.conversationRelay, DEFAULT);
});

for (const [label, id, body] of [
  ['another workspace', 'work', { conversationRelay: { enabled: false } }],
  ['a switch that is a string', 'companion', { conversationRelay: { enabled: 'false' } }],
  ['an unknown content', 'companion', { conversationRelay: { content: 'all' } }],
  ['an unknown key', 'companion', { conversationRelay: { enabled: true, mode: 'fast' } }],
  ['an empty relay', 'companion', { conversationRelay: {} }],
  ['a relay that is not an object', 'companion', { conversationRelay: 'on' }],
  ['a relay that is an array', 'companion', { conversationRelay: [true] }],
]) {
  test(`patching the relay with ${label} is refused and the roster file stays byte for byte`, async (t) => {
    const { app, listed } = await start(t);
    const before = fs.readFileSync(app.agentsFile, 'utf8');
    const result = await app.call('PATCH', `/api/workspaces/${id}`, body);
    assert.equal(result.status, 400);
    assert.equal(fs.readFileSync(app.agentsFile, 'utf8'), before);
    assert.deepEqual((await listed()).companion.conversationRelay, DEFAULT);
  });
}
