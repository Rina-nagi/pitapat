'use strict';

// App-group recipient live probe — stands up a real build() server (isolated root, own
// token, own agents file), mints real scoped tokens, then proves the App-group
// recipient picking end to end:
//   1. GET /api/roster?group=app over a scoped token; the wrong X-Mousecrew-Agent
//      header is refused.
//   2. POST /api/group/recipients outside a group turn -> not_group_turn.
//   3. A human chat @-mentions the exec agent; inside that real turn its child
//      posts {to:['w-b','w-c']} — the reply is stored and redispatched to only
//      those windows (w-b's child marks receipt; the terminal w-c is queued by
//      a real Sidecar reading the real history endpoint).
//   4. /api/group/post with an unknown `to` fails whole — nothing stored.
//
// Run:  env -i HOME=<tmp> ... PROBE_TREE=<checkout> \
//         node --require ./test/clean-caller-env.js test/app-group-recipients-live-probe.js
// The probe makes its own root with mkdtemp — nothing is reused or cleaned by hand.

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'grp-rcpt-live-'));
const TREE = process.env.PROBE_TREE;
if (!TREE) throw new Error('PROBE_TREE is required');

const { build } = require(path.join(TREE, 'src/server'));
const { normalizeAgent } = require(path.join(TREE, 'src/config'));
const { buildIdentity } = require(path.join(TREE, 'src/lib/identity'));
const { Sidecar } = require(path.join(TREE, 'src/lib/sidecar'));

const TOKEN = 'app-group-recipients-live-probe';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(base, method, path_, body, headers = {}) {
  const res = await fetch(`${base}${path_}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { /* stream or empty */ }
  return { status: res.status, body: parsed };
}

const CHILD = `'use strict';
// One-turn exec worker: reads the formatted group message on stdin, optionally
// calls POST /api/group/recipients with its scoped token, marks receipt,
// then prints the text the runtime will post as its reply.
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'conf.json'), 'utf8'));
const me = process.argv[2];
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(cfg.marks + '/' + me + '.ran', input);
  const done = () => { console.log(me + ' replied'); };
  if (!cfg.pick || me !== 'w-a') return done();
  fetch('http://127.0.0.1:' + cfg.port + '/api/group/recipients', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + fs.readFileSync(cfg.tokenDir + '/' + me + '.token', 'utf8'),
      'X-Mousecrew-Agent': me,
    },
    body: JSON.stringify({ to: cfg.pick }),
  }).then(async (res) => {
    fs.writeFileSync(cfg.marks + '/' + me + '.pick', res.status + ' ' + (await res.text()));
    done();
  }).catch((e) => {
    fs.writeFileSync(cfg.marks + '/' + me + '.pick', 'ERR ' + e.message);
    done();
  });
});
setTimeout(() => process.exit(0), 2000).unref();
`;

async function main() {
  const dataDir = path.join(ROOT, 'data');
  const wsDir = path.join(ROOT, 'ws');
  const ws2Dir = path.join(ROOT, 'ws2');
  const marks = path.join(ROOT, 'marks');
  const tokenDir = path.join(ROOT, 'tokens');
  const childPath = path.join(ROOT, 'child.js');
  for (const d of [dataDir, wsDir, ws2Dir, marks, tokenDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(childPath, CHILD);
  fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ token: TOKEN }), { mode: 0o600 });

  const agentsFile = path.join(ROOT, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({
    workspaces: [
      { id: 'm1', displayName: 'Mouse One', workDir: wsDir },
      { id: 'm2', displayName: 'Mouse Two', workDir: ws2Dir },
    ],
    agents: [
      { id: 'w-a', displayName: 'Alpha', transport: 'local', runner: 'exec', workspace: 'm1',
        exec: { command: process.execPath, args: [childPath, 'w-a'] }, workDir: wsDir },
      { id: 'w-b', displayName: 'Beta', transport: 'local', runner: 'exec', workspace: 'm1',
        exec: { command: process.execPath, args: [childPath, 'w-b'] }, workDir: wsDir },
      { id: 'w-c', displayName: 'Term', transport: 'terminal', workspace: 'm1',
        terminal: { adapter: 'none' }, workDir: wsDir },
      { id: 'w-d', displayName: 'Delta', transport: 'local', runner: 'exec', workspace: 'm2',
        exec: { command: process.execPath, args: [childPath, 'w-d'] }, workDir: ws2Dir },
    ],
  }, null, 2));

  const document = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dataDir, 'live.db'),
    archivePath: path.join(dataDir, 'archive.jsonl'),
    projectsDir: path.join(ROOT, 'projects'),
    projectDiscoveryFile: path.join(ROOT, 'project-discovery.json'),
    tokenFile: path.join(dataDir, 'auth.json'),
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    workspaces: document.workspaces,
  };
  const agents = document.agents.map((a) => normalizeAgent(a, document.workspaces));
  const ctx = build({ config, agents, roster: document.agents, agentsFile });
  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const port = server.address().port;

  // Real scoped tokens — the same registry the production gate reads.
  for (const id of ['w-a', 'w-b', 'w-c']) {
    fs.writeFileSync(path.join(tokenDir, `${id}.token`), ctx.scopedTokens.create(id));
  }
  const tokA = fs.readFileSync(path.join(tokenDir, 'w-a.token'), 'utf8');
  const tokC = fs.readFileSync(path.join(tokenDir, 'w-c.token'), 'utf8');
  fs.writeFileSync(path.join(ROOT, 'conf.json'), JSON.stringify({
    port, tokenDir, marks, pick: ['w-b', 'w-c'],
  }));

  const agentHeader = { 'X-Mousecrew-Agent': 'w-a', Authorization: `Bearer ${tokA}` };

  // 1. roster read, signed as w-a
  const roster = await api(base, 'GET', '/api/roster?group=app', undefined, agentHeader);
  check('GET /api/roster?group=app lists every window by window id',
    roster.status === 200 && roster.body.roster.length === 4
      && roster.body.roster.map((r) => r.id).sort().join(',') === 'w-a,w-b,w-c,w-d',
    JSON.stringify(roster.body).slice(0, 160));
  check('roster spans both workspaces (m1 and m2 mice)',
    roster.status === 200
      && roster.body.roster.find((r) => r.id === 'w-d')?.mouse === 'm2');
  check('roster row carries kind + mouse (workspace id)',
    roster.status === 200
      && roster.body.roster.find((r) => r.id === 'w-a')?.mouse === 'm1'
      && roster.body.roster.find((r) => r.id === 'w-a')?.kind === 'main');

  const wrong = await api(base, 'GET', '/api/roster?group=app', undefined, {
    Authorization: `Bearer ${tokA}`, 'X-Mousecrew-Agent': 'w-b',
  });
  check('scoped token cannot sign as another window', wrong.status === 403, `status ${wrong.status}`);

  // 2. picking outside a group turn is refused with the contract copy
  const offTurn = await api(base, 'POST', '/api/group/recipients', { to: ['w-b'] }, agentHeader);
  check('recipients outside an App group turn -> not_group_turn + single-machine copy',
    offTurn.status === 400 && offTurn.body.error === 'not_group_turn'
      && offTurn.body.message === '只在 App 群叫醒你的那一轮能用。',
    JSON.stringify(offTurn.body));

  const badShape = await api(base, 'POST', '/api/group/recipients', { to: Array(21).fill('w-b') }, agentHeader);
  check('a 21-entry to is refused (off-turn precedence: not_group_turn)',
    badShape.status === 400 && ['invalid_to', 'not_group_turn'].includes(badShape.body.error),
    JSON.stringify(badShape.body));

  // 3. wake w-a for real; its child picks w-b + w-c inside the live turn.
  // The terminal window's sidecar is real — client.history hits the live
  // endpoint — and must bootstrap (baseline only) before the chat lands, so a
  // second poll sees the picked reply as new.
  const queued = [];
  const sidecar = new Sidecar({
    adapter: { listWindows: async () => [], readScreen: async () => '', sendText: async () => true, focusWindow: async () => true },
    identity: buildIdentity(agents),
    workspaces: config.workspaces,
    agents,
    client: {
      // the real sidecar authenticates with the server token, not a scoped one
      history: async () => (await api(base, 'GET', '/api/group/history?limit=200')).body.messages,
    },
    statePath: path.join(ROOT, 'sidecar-state.json'),
  });
  sidecar.on('event', (e) => { if (e.type === 'queued') queued.push(e); });
  await sidecar.pollHistory();   // bootstrap: everything before is baseline

  const chat = await api(base, 'POST', '/api/group/chat', { sender: 'human', message: '@Alpha 报个数' });
  check('human chat posted', chat.status === 200 || chat.status === 201, `status ${chat.status}`);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(path.join(marks, 'w-a.pick'))
        && fs.existsSync(path.join(marks, 'w-b.ran'))) break;
    await sleep(200);
  }
  const pickResult = fs.existsSync(path.join(marks, 'w-a.pick'))
    ? fs.readFileSync(path.join(marks, 'w-a.pick'), 'utf8') : 'missing';
  check("w-a's mid-turn pick landed ({ok:true,to:[w-b,w-c]})",
    pickResult.startsWith('200') && pickResult.includes('"w-c"'), pickResult.slice(0, 160));
  check('w-b was woken by the pick (its child ran)', fs.existsSync(path.join(marks, 'w-b.ran')));

  const hist = await api(base, 'GET', '/api/group/history?limit=10');
  const reply = hist.body?.messages?.find((m) => {
    const meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : (m.meta || {});
    return meta.sender === 'w-a';
  });
  const replyMeta = reply && (typeof reply.metadata === 'string' ? JSON.parse(reply.metadata) : reply.meta);
  check("w-a's reply is stored with to=[w-b,w-c]",
    !!reply && Array.isArray(replyMeta.to) && replyMeta.to.sort().join(',') === 'w-b,w-c',
    replyMeta ? JSON.stringify(replyMeta.to) : 'no reply row found');

  // 4. second poll: the picked reply queues the terminal window only
  await sidecar.pollHistory();
  check("sidecar queued w-a's picked reply for terminal w-c",
    queued.some((item) => item.agent === 'w-c'),
    JSON.stringify(queued));
  check('sidecar did not queue w-a or w-b (locals get pushed, not pulled)',
    !queued.some((item) => item.agent !== 'w-c'), JSON.stringify(queued.map((i) => i.agent)));

  // 5. the real CLI: mousecrew say --to <display name> resolves to the window id
  const cliEnv = {
    ...process.env,
    MOUSECREW_URL: base,
    MOUSECREW_TOKEN: TOKEN,
    MOUSECREW_ME: 'w-a',
  };
  const cliOut = await execFileP(
    process.execPath,
    [path.join(TREE, 'bin/mousecrew.js'), 'say', '--as', 'w-a', '--to', 'Delta', 'cli-picked-you-4382'],
    { env: cliEnv },
  );
  check('mousecrew say --to <name> posts and resolves the name to the window id', /posted/.test(cliOut.stdout));
  const cliHist = (await api(base, 'GET', '/api/group/history?limit=5')).body.messages;
  const cliRow = cliHist.find((m) => /cli-picked-you-4382/.test(m.content));
  const cliMeta = cliRow && (typeof cliRow.metadata === 'string' ? JSON.parse(cliRow.metadata) : cliRow.meta);
  check('the CLI message is stored with to=[w-d] (name resolved to id)',
    !!cliRow && Array.isArray(cliMeta.to) && cliMeta.to.join(',') === 'w-d',
    cliRow ? JSON.stringify(cliMeta.to) : 'row not found');
  const wDDeadline = Date.now() + 10_000;
  while (Date.now() < wDDeadline && !fs.existsSync(path.join(marks, 'w-d.ran'))) await sleep(200);
  check('w-d (workspace m2) was woken by the CLI pick', fs.existsSync(path.join(marks, 'w-d.ran')));

  let cliBad;
  try {
    await execFileP(process.execPath,
      [path.join(TREE, 'bin/mousecrew.js'), 'say', '--as', 'w-a', '--to', 'ghost-window', 'never-landed'],
      { env: cliEnv });
    cliBad = { code: 0, stderr: '' };
  } catch (e) {
    cliBad = { code: e.code, stderr: e.stderr || '' };
  }
  const histAfterBad = (await api(base, 'GET', '/api/group/history?limit=5')).body.messages;
  check('say --to <unknown> exits non-zero, prints the refusal, stores nothing',
    cliBad.code !== 0 && /ghost|unknown/.test(cliBad.stderr)
      && !histAfterBad.some((m) => /never-landed/.test(m.content)),
    `code ${cliBad.code} stderr ${cliBad.stderr.slice(0, 120)}`);

  // 6. an unknown recipient fails the whole /api/group/post — nothing stored
  const before = (await api(base, 'GET', '/api/group/history?limit=200')).body.messages.length;
  const badPost = await api(base, 'POST', '/api/group/post',
    { sender: 'human', content: 'to nobody', to: ['ghost-window'] });
  const after = (await api(base, 'GET', '/api/group/history?limit=200')).body.messages.length;
  check('POST /api/group/post with unknown to -> 400, nothing stored',
    badPost.status === 400 && badPost.body.error === 'unknown_recipient' && after === before,
    JSON.stringify(badPost.body));

  // teardown
  sidecar.stop();
  server.closeAllConnections();
  server.close();
  await sleep(150);

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('probe crashed:', e); process.exit(2); });
