const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const rotation = require('../src/lib/rotation');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const assertPrivateFile = require('./assert-private-file');
const { shellSync } = require('./agent-shell');
require('./clean-caller-env');

const CLI = path.join(__dirname, '..', 'bin', 'mousecrew.js');
const TOKEN = 'cli-test-token';

async function scriptedApi(t, replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : undefined });
      const next = replies.shift() || { status: 500, body: { error: 'unexpected request' } };
      res.writeHead(next.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

function runCli(args, base, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        MOUSECREW_URL: base,
        MOUSECREW_TOKEN: TOKEN,
        ...(options.env || {}),
      },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (options.input !== undefined) child.stdin.end(options.input);
  });
}

function localCrewRoot(t, agents = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'config.json'), '{}');
  fs.writeFileSync(path.join(root, 'agents.json'), JSON.stringify({
    agents: agents || [{
      id: 'scout', displayName: 'Scout', aliases: ['s'], transport: 'terminal',
      terminal: { adapter: 'fake' },
    }],
  }));
  return root;
}

test('thread list defaults to pages and prints a usable continuation with the same filters', async t => {
  const row = { name: 'Delivery', owner: 'window', status: 'building', next: 'next action' };
  const api = await scriptedApi(t, [{ body: { threads: [row], nextCursor: 'older' } },
    { body: { threads: [], nextCursor: null } }, { body: { threads: [], nextCursor: null } },
    { body: { threads: [], nextCursor: "older 'page' $((1+1)) `printf expanded`" } }]);
  const first = await runCli(['thread', 'list', '--owner', 'window', '--space', 'public', '--status', 'building', '--limit', '2'], api.base);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Delivery/);
  assert.match(first.stdout, /next action/);
  assert.match(first.stdout, /mousecrew thread list --owner 'window' --space 'public' --limit '2' --status 'building' --cursor 'older'/);
  const next = await runCli(['thread', 'list', '--owner', 'window', '--space', 'public', '--status', 'building', '--limit', '2', '--cursor', 'older'], api.base);
  assert.equal(next.code, 0, next.stderr);
  assert.equal(new URL(api.requests[1].path, api.base).searchParams.get('cursor'), 'older');
  assert.equal((await runCli(['thread', 'list'], api.base)).code, 0);
  assert.equal(api.requests[2].path, '/api/threads?limit=50');
  const owner = "workspace 'name' $((2+2)) `printf expanded`";
  const quoted = await runCli(['thread', 'list', '--owner', owner], api.base);
  assert.equal(quoted.code, 0, quoted.stderr);
  const command = quoted.stdout.split('还有下一页：')[1].trim();
  const parsed = shellSync(`printf '%s\\0' ${command.slice('mousecrew '.length)}`, { encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.deepEqual(parsed.stdout.split('\0').slice(0, -1), ['thread', 'list', '--owner', owner,
    '--cursor', "older 'page' $((1+1)) `printf expanded`"]);
});

test('the test process cannot see MOUSECREW_ vars from the caller environment', () => {
  const leaked = Object.keys(process.env).filter((key) => key.startsWith('MOUSECREW_'));
  assert.deepEqual(leaked, []);
});

test('say --room posts a member reply to the meeting instead of the default group', async (t) => {
  const api = await scriptedApi(t, [{ body: { sender: 'alpha' } }]);
  const result = await runCli(['say', '--room', 'room/a', '--as', 'alpha', 'hello'], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/meetings/room%2Fa/post',
    body: { sender: 'alpha', content: 'hello' },
  });
});

test('meeting end sends the conclusion and explicit initiator', async (t) => {
  const api = await scriptedApi(t, [{ body: { path: '/tmp/meeting.md' } }]);
  const result = await runCli([
    'meeting', 'end', 'room-1', '--as', 'alpha', '--conclusion', 'Decision made.',
  ], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/meetings/room-1/end',
    body: { sender: 'alpha', conclusion: 'Decision made.' },
  });
});

test('meeting request sends the requester, comma-separated members, and optional reason', async (t) => {
  const api = await scriptedApi(t, [{ body: { request: { id: 'request-1', status: 'pending' } } }]);
  const result = await runCli([
    'meeting', 'request', '--topic', 'Release decision', '--members', 'alpha, beta',
    '--reason', 'Need both views.', '--as', 'alpha',
  ], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/meeting-requests',
    body: {
      topic: 'Release decision', members: ['alpha', 'beta'],
      reason: 'Need both views.', requester: 'alpha',
    },
  });
  assert.match(result.stdout, /meeting request request-1 -> pending/);
});

test('comment forwards every --to recipient', async (t) => {
  const api = await scriptedApi(t, [{ body: { ok: true } }]);
  const result = await runCli([
    'comment', 'WO-001', '-s', 'worker', '--to', 'audit-main', '--to', 'worker-side', '请补证据',
  ], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/orders/WO-001/logs',
    body: {
      agent_name: 'worker', action: 'comment', detail: '请补证据',
      to: ['audit-main', 'worker-side'],
    },
  });
});

test('advance stops at submitted instead of taking review for the assignee', async (t) => {
  const api = await scriptedApi(t, [{ body: { id: 'WO-001', status: 'submitted' } }]);
  const result = await runCli(['advance', 'WO-001', '-s', 'worker'], api.base);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /there is no next state/);
  assert.deepEqual(api.requests.map((r) => [r.method, r.path]), [['GET', '/api/orders/WO-001']]);
});

test('advance forwards a valued force reason and reports no-remote verification honestly', async (t) => {
  const api = await scriptedApi(t, [
    { body: { id: 'WO-001', status: 'in_progress' } },
    { body: {
      id: 'WO-001', status: 'submitted',
      commit_verify: {
        verified: false, reason: 'no-remote', commit: 'abcdef123456',
        repo: '/tmp/repo', files: ['one.js'],
      },
    } },
  ]);
  const result = await runCli([
    'advance', 'WO-001', '-s', 'worker', '--commit', 'abcdef123456',
    '--branch', 'work', '--force', 'remote clone', 'delivery note',
  ], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[1], {
    method: 'POST', path: '/api/orders/WO-001/transition',
    body: {
      to_status: 'submitted', actor: 'worker', comment: 'delivery note',
      commit_hash: 'abcdef123456', git_branch: 'work', force_reason: 'remote clone',
    },
  });
  assert.match(result.stdout, /没有远端/);
  assert.match(result.stdout, /没有冒充远端校验通过/);
  assert.doesNotMatch(result.stdout, /file list left empty/);
});

test('delivery requires a valued force reason and sends the replacement note', async (t) => {
  const noReason = await runCli([
    'delivery', 'WO-001', '-s', 'worker', '--commit', 'abcdef1', 'changed', '--force',
  ], 'http://127.0.0.1:1');
  assert.equal(noReason.code, 1);
  assert.match(noReason.stderr, /需要 --force "理由"/);

  const api = await scriptedApi(t, [{ body: {
    ok: true,
    commit_verify: { verified: false, reason: 'no-repos-configured' },
  } }]);
  const result = await runCli([
    'delivery', 'WO-001', '-s', 'worker', '--commit', 'abcdef1',
    '--branch', 'work-2', '--force', 'remote clone', 'fixed candidate',
  ], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/orders/WO-001/delivery',
    body: {
      actor: 'worker', commit_hash: 'abcdef1', note: 'fixed candidate',
      git_branch: 'work-2', force_reason: 'remote clone',
    },
  });
});

test('valued long options reject a following short option without sending HTTP', async (t) => {
  const api = await scriptedApi(t, []);
  const force = await runCli([
    'advance', 'WO-001', '--force', '-s', 'worker', 'delivery note',
  ], api.base);
  assert.equal(force.code, 1);
  assert.match(force.stderr, /需要 --force "理由"/);

  const commit = await runCli([
    'delivery', 'WO-001', '--commit', '-s', 'worker', 'replacement note',
  ], api.base);
  assert.equal(commit.code, 1);
  assert.match(commit.stderr, /需要 --commit <提交号>/);
  assert.deepEqual(api.requests, []);
});

test('long option values keep leading hyphens unless the token is a supported option', async (t) => {
  const markdown = '- 第一条\n- 第二条';
  const api = await scriptedApi(t, [
    { body: { id: 'WO-001' } },
    { body: { data: { name: 'line', status: 'discussing', owner: 'worker' } } },
    { body: { data: { log: [{}] } } },
    { body: { data: { status: 'building' } } },
    { body: { data: { status: 'done' } } },
    { body: { id: 'WO-002', status: 'in_progress' } },
    { body: { id: 'WO-002', status: 'submitted' } },
  ]);

  for (const args of [
    ['create', '--title', markdown, '--desc', markdown, '-p', 'app'],
    ['thread', 'new', 'line', '--owner', 'worker', '--goal', markdown, '-p', 'app'],
    ['thread', 'log', 'line', '--who', 'worker', '--what', markdown, '--no-plan-change'],
    ['thread', 'promote', 'line', '--who', 'worker', '--plan-items', markdown],
    ['thread', 'finish', 'line', '--snapshot', markdown],
    ['advance', 'WO-002', '--force', '-紧急', '-s', 'worker', 'delivery note'],
  ]) {
    const result = await runCli(args, api.base);
    assert.equal(result.code, 0, `${args.slice(0, 3).join(' ')}: ${result.stderr}`);
  }

  assert.deepEqual(api.requests, [
    {
      method: 'POST', path: '/api/orders',
      body: {
        title: markdown, description: markdown, assignee: null, repo: null,
        project_id: 'app', actor: 'cli',
      },
    },
    {
      method: 'POST', path: '/api/threads',
      body: {
        name: 'line', owner: 'worker', space: 'public', goal: markdown,
        next: '', prev: null, project: 'app',
      },
    },
    {
      method: 'POST', path: '/api/threads/line/log',
      body: { who: 'worker', what: markdown, no_plan_change: true },
    },
    {
      method: 'POST', path: '/api/threads/line/promote',
      body: { who: 'worker', plan_items: ['- 第一条', '- 第二条'] },
    },
    {
      method: 'POST', path: '/api/threads/line/finish',
      body: { snapshot: markdown },
    },
    { method: 'GET', path: '/api/orders/WO-002', body: undefined },
    {
      method: 'POST', path: '/api/orders/WO-002/transition',
      body: {
        to_status: 'submitted', actor: 'worker', comment: 'delivery note',
        force_reason: '-紧急',
      },
    },
  ]);
});

test('start cannot silently withdraw an order from review', async (t) => {
  const api = await scriptedApi(t, [{
    status: 409,
    body: { error: 'order is in review; withdraw it with the unfreeze endpoint' },
  }]);
  const result = await runCli(['start', 'WO-001', '-s', 'worker'], api.base);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unfreeze endpoint/);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/orders/WO-001/transition',
    body: { to_status: 'in_progress', actor: 'worker' },
  });
});

test('dispatch assigns first, then moves the order through the dispatch endpoint', async (t) => {
  const api = await scriptedApi(t, [
    { body: { id: 'WO-001', status: 'draft', assignee: 'worker' } },
    { body: { ok: true, order: { id: 'WO-001', status: 'assigned', assignee: 'worker' } } },
  ]);
  const result = await runCli(['dispatch', 'WO-001', '--assignee', 'worker', '-s', 'owner'], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests.map((r) => [r.method, r.path]), [
    ['POST', '/api/orders/WO-001/assign'],
    ['POST', '/api/orders/WO-001/dispatch'],
  ]);
  assert.equal(api.requests[0].body.assignee, 'worker');
  assert.equal(api.requests[1].body.actor, 'owner');
});

test('create dispatches work for someone else but starts work assigned to the actor', async (t) => {
  const delegatedApi = await scriptedApi(t, [
    { body: { id: 'WO-001', status: 'draft', assignee: 'worker' } },
    { body: { ok: true, order: { id: 'WO-001', status: 'assigned', assignee: 'worker' } } },
  ]);
  const delegated = await runCli([
    'create', '--title', 'delegated task', '--assignee', 'worker', '-s', 'owner',
  ], delegatedApi.base);
  assert.equal(delegated.code, 0, delegated.stderr);
  assert.deepEqual(delegatedApi.requests.map((r) => r.path), [
    '/api/orders', '/api/orders/WO-001/dispatch',
  ]);

  const selfApi = await scriptedApi(t, [
    { body: { id: 'WO-002', status: 'draft', assignee: 'worker' } },
    { body: { id: 'WO-002', status: 'in_progress' } },
  ]);
  const self = await runCli(['create', '--title', 'own task', '-s', 'worker'], selfApi.base);
  assert.equal(self.code, 0, self.stderr);
  assert.equal(selfApi.requests[1].path, '/api/orders/WO-002/transition');
  assert.equal(selfApi.requests[1].body.to_status, 'in_progress');
});

test('project commands pass -p through and list configured projects', async (t) => {
  const createApi = await scriptedApi(t, [
    { body: { id: 'APP-001', status: 'draft', assignee: null } },
  ]);
  const created = await runCli(['create', '-p', 'app', '--title', 'project task'], createApi.base);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(createApi.requests[0].body.project_id, 'app');

  const listApi = await scriptedApi(t, [{ body: [] }]);
  const listed = await runCli(['list', '-p', 'app'], listApi.base);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listApi.requests[0].path, '/api/orders?limit=50&project_id=app');

  const projectsApi = await scriptedApi(t, [{ body: [
    { id: 'app', name: 'Application', prefix: 'APP' },
  ] }]);
  const projects = await runCli(['projects'], projectsApi.base);
  assert.equal(projects.code, 0, projects.stderr);
  assert.equal(projectsApi.requests[0].path, '/api/projects');
  assert.match(projects.stdout, /app\s+Application\s+APP/);
});

test('accept identifies the actor, and cancellation sends an explicit intent and reason', async (t) => {
  const acceptApi = await scriptedApi(t, [
    { body: { ok: true, from: 'assigned', to: 'in_progress', order: { status: 'in_progress' } } },
  ]);
  const accepted = await runCli(['accept', 'WO-001', '-s', 'worker'], acceptApi.base);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.deepEqual(acceptApi.requests[0].body, { actor: 'worker' });

  const cancelApi = await scriptedApi(t, [
    { body: { id: 'WO-002', status: 'in_progress', timeline: [] } },
    { body: { id: 'WO-002', status: 'closed' } },
  ]);
  const cancelled = await runCli(['cancel', 'WO-002', '-s', 'owner', 'no longer needed'], cancelApi.base);
  assert.equal(cancelled.code, 0, cancelled.stderr);
  assert.deepEqual(cancelApi.requests[1].body, {
    to_status: 'closed', actor: 'owner', comment: 'no longer needed', cancelled: true,
  });
});

test('cancel fails closed on a missing reason, and review work requires --void', async (t) => {
  const emptyApi = await scriptedApi(t, []);
  const noReason = await runCli(['cancel', 'WO-001', '-s', 'owner'], emptyApi.base);
  assert.equal(noReason.code, 1);
  assert.match(noReason.stderr, /cancellation reason/);
  assert.equal(emptyApi.requests.length, 0);

  const reviewApi = await scriptedApi(t, [
    { body: { id: 'WO-002', status: 'auditing', timeline: [] } },
  ]);
  const noVoid = await runCli(['cancel', 'WO-002', '-s', 'gate', 'obsolete'], reviewApi.base);
  assert.equal(noVoid.code, 1);
  assert.match(noVoid.stderr, /use --void/);
  assert.equal(reviewApi.requests.length, 1);

  const voidApi = await scriptedApi(t, [
    { body: { id: 'WO-003', status: 'auditing', timeline: [] } },
    { body: { id: 'WO-003', status: 'closed' } },
  ]);
  const voided = await runCli(['cancel', 'WO-003', '--void', '-s', 'gate', 'obsolete'], voidApi.base);
  assert.equal(voided.code, 0, voided.stderr);
  assert.equal(voidApi.requests[1].body.comment, 'obsolete');
  assert.equal(voidApi.requests[1].body.cancelled, true);
});

test('audit decisions require the reviewer to name the revision', async (t) => {
  const missingApi = await scriptedApi(t, []);
  const missing = await runCli(['audit-pass', 'WO-001', '-s', 'auditor'], missingApi.base);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--rev/);
  assert.equal(missingApi.requests.length, 0);

  const passApi = await scriptedApi(t, [{ body: { status: 'pending_restart' } }]);
  const passed = await runCli(['audit-pass', 'WO-001', '-s', 'auditor', '--rev', '2'], passApi.base);
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal(passApi.requests[0].body.audit_revision, 2);

  const failApi = await scriptedApi(t, [{ body: { status: 'rejected' } }]);
  const failed = await runCli(['audit-fail', 'WO-001', '-s', 'auditor', '--rev', '2', 'needs changes'], failApi.base);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal(failApi.requests[0].body.audit_revision, 2);
});

test('unfreeze requires an actor and reason, and show calls out the frozen snapshot', async (t) => {
  const unfreezeApi = await scriptedApi(t, [{ body: { unfrozen_revision: 3 } }]);
  const result = await runCli([
    'unfreeze', 'WO-001', '-s', 'worker', '--reason', 'replace delivery',
  ], unfreezeApi.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(unfreezeApi.requests[0].body, { actor: 'worker', reason: 'replace delivery' });

  const showApi = await scriptedApi(t, [{ body: {
    id: 'WO-001', frozen: 1, audit_revision: 3,
    revisions: [{ audit_revision: 3, commit_hash: 'abc123' }],
  } }]);
  const shown = await runCli(['show', 'WO-001'], showApi.base);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /frozen at rev 3 \(commit abc123\)/);
});

test('restart-done passes named ids through and exits nonzero when any order is skipped', async (t) => {
  const api = await scriptedApi(t, [{ body: {
    closed: ['WO-001'],
    skipped: [{ id: 'WO-002', reason: 'commit-not-in-deploy-tree' }],
    unchecked: ['WO-001'],
    no_commit: [],
  } }]);
  const result = await runCli(['restart-done', 'WO-001', 'WO-002', '-s', 'operator'], api.base);

  assert.equal(result.code, 1);
  assert.deepEqual(api.requests[0].body, { actor: 'operator', ids: ['WO-001', 'WO-002'] });
  assert.match(result.stdout, /closed: WO-001/);
  assert.match(result.stdout, /unchecked.*WO-001/);
  assert.match(result.stderr, /skipped WO-002: commit-not-in-deploy-tree/);
});

test('rotate uses the wash-backed endpoint and does not claim an unverified success', async (t) => {
  const api = await scriptedApi(t, [{ body: { queued: true } }]);
  const result = await runCli(['rotate', 'backend'], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests.map((r) => [r.method, r.path]), [
    ['POST', '/api/agents/backend/session/rotate'],
  ]);
  assert.match(result.stdout, /queued until current and queued work finish/);
  assert.match(result.stdout, /wash result/);
  assert.doesNotMatch(result.stdout, /success|succeeded/i);
});

test('rotate 409 prints the wash retry action without the unrelated owners hint', async t => {
  const api = await scriptedApi(t, [{
    status: 409,
    body: {
      error: 'session wash is locked; open the App and click Retry wash', code: 'wash_locked',
    },
  }]);
  const result = await runCli(['rotate', 'backend'], api.base);

  assert.equal(result.code, 1);
  assert.match(result.stderr, /click Retry wash/);
  assert.doesNotMatch(result.stderr, /owners|ownership rule/);
});

test('rotate --force posts the emergency body and says no handoff was written', async (t) => {
  const api = await scriptedApi(t, [{ body: { queued: false, rotating: true } }]);
  const result = await runCli(['rotate', 'backend', '--force'], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/agents/backend/session/rotate', body: { force: true },
  });
  assert.match(result.stdout, /no handoff was written/);
  assert.match(result.stdout, /old session is still on disk/);
  assert.doesNotMatch(result.stdout, /session wash/);
});

test('rotate --force surfaces the busy refusal and rejects a valued flag', async (t) => {
  const api = await scriptedApi(t, [{
    status: 409,
    body: { error: 'agent is busy; stop the current turn and try again', code: 'agent_busy' },
  }]);
  const busy = await runCli(['rotate', 'backend', '--force'], api.base);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /stop the current turn/);

  const valued = await runCli(['rotate', 'backend', '--force', 'yes'], 'http://unused');
  assert.equal(valued.code, 1);
  assert.match(valued.stderr, /--force takes no value/);
});

test('help names the forced emergency rotation', async () => {
  const result = await runCli([], 'http://unused');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /rotate <agent> --force\s+emergency: open an empty session now, no handoff is written/);
});

test('help says rotate waits for every pending kind of work', async () => {
  const result = await runCli([], 'http://unused');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /rotate <agent>\s+rotate after current, queued, approval, and background work/);
});

test('status distinguishes pending, verified, and failed rotations and names activity sources', async (t) => {
  const api = await scriptedApi(t, [{ body: {
    checking: { transport: 'local', state: 'starting', rotationStatus: 'pending_confirmation', rotationWaitMs: 12_345, lastRotate: null },
    complete: { transport: 'local', state: 'idle', rotationStatus: 'verified', lastRotate: { ok: true, from: 'a', to: 'b' } },
    failed: { transport: 'local', state: 'idle', rotationStatus: 'failed', lastRotate: { ok: false, from: 'e', to: 'e', reason: 'timeout' } },
    hooked: { transport: 'terminal', state: 'busy', detail: { source: 'hook' } },
    fallback: { transport: 'terminal', state: 'idle', detail: { source: 'screen' } },
  } }]);
  const result = await runCli(['status'], api.base);

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /checking[\s\S]*rotation pending confirmation \(waiting 12s\)/);
  assert.match(result.stdout, /complete[\s\S]*last rotation verified: a -> b/);
  assert.match(result.stdout, /failed[\s\S]*last rotation failed: e -> e reason=timeout/);
  assert.match(result.stdout, /hooked[^\n]*activity hook/);
  assert.match(result.stdout, /fallback[^\n]*activity screen/);
});

test('session-record accepts the three window sources, replaces the agent record, and keeps it private', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%env', TMUX_PANE: '%tmux' };
  const hook = (session) => JSON.stringify({
    session_id: session,
    transcript_path: path.join(root, `${session}.jsonl`),
    cwd: root,
  });
  const calls = [
    { args: ['session-record', '--as', 'Scout', '--window', '%flag'], input: hook('flag'), windowRef: '%flag' },
    { args: ['session-record', '--as', 's'], input: hook('env'), windowRef: '%env' },
    {
      args: ['session-record', '--as', 'scout'], input: hook('tmux'), windowRef: '%tmux',
      env: { ...env, MOUSECREW_WINDOW: '' },
    },
  ];

  const file = rotation.sessionRecordPath(path.join(root, 'data', 'sessions'), 'scout');
  for (const call of calls) {
    const result = await runCli(call.args, 'http://unused', {
      input: call.input,
      env: call.env || env,
    });
    assert.equal(result.code, 0, result.stderr);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.agent, 'scout');
    assert.equal(record.sessionId, JSON.parse(call.input).session_id);
    assert.equal(record.windowRef, call.windowRef);
  }
  assertPrivateFile(file, () => assert.equal(fs.statSync(file).mode & 0o777, 0o600));
});

test('session-record rejects malformed or incomplete hook input without creating a record', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%1' };
  const file = rotation.sessionRecordPath(path.join(root, 'data', 'sessions'), 'scout');
  const valid = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'old', transcript_path: '/tmp/old.jsonl' }),
  });
  assert.equal(valid.code, 0, valid.stderr);
  assert.equal(fs.existsSync(file), true);

  for (const input of [
    '{not json',
    JSON.stringify({ transcript_path: '/tmp/transcript.jsonl' }),
    JSON.stringify({ session_id: 'session-a', transcript_path: '   ' }),
  ]) {
    const result = await runCli(['session-record', '--as', 'scout'], 'http://unused', { env, input });
    assert.equal(result.code, 1);
    assert.equal(fs.existsSync(file), false, 'a failed SessionStart cannot leave the old session current');
  }
});

test('session-activity updates only the matching SessionStart record', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%1' };
  const file = rotation.sessionRecordPath(path.join(root, 'data', 'sessions'), 'scout');
  const started = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-a', transcript_path: '/tmp/a.jsonl' }),
  });
  assert.equal(started.code, 0, started.stderr);

  for (const state of ['busy', 'idle']) {
    const result = await runCli(['session-activity', '--as', 'scout', state], 'http://unused', {
      env, input: JSON.stringify({ session_id: 'session-a' }),
    });
    assert.equal(result.code, 0, result.stderr);
    const activity = JSON.parse(fs.readFileSync(file, 'utf8')).activity;
    assert.equal(activity.state, state);
    assert.equal(activity.windowRef, '%1');
    assert.equal(activity.sessionId, 'session-a');
    assert.ok(Date.parse(activity.recordedAt));
  }

  const before = fs.readFileSync(file, 'utf8');
  const wrongSession = await runCli(['session-activity', '--as', 'scout', 'busy'], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-b' }),
  });
  assert.equal(wrongSession.code, 0, wrongSession.stderr);
  assert.match(wrongSession.stdout, /ignored/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const wrongWindow = await runCli([
    'session-activity', '--as', 'scout', 'busy', '--window', '%2',
  ], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-a' }),
  });
  assert.equal(wrongWindow.code, 0, wrongWindow.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const invalid = await runCli(['session-activity', '--as', 'scout', 'working'], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-a' }),
  });
  assert.equal(invalid.code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('an old activity hook cannot replace a newer SessionStart record', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%1' };
  const file = rotation.sessionRecordPath(path.join(root, 'data', 'sessions'), 'scout');
  const oldStart = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-a', transcript_path: '/tmp/a.jsonl' }),
  });
  assert.equal(oldStart.code, 0, oldStart.stderr);

  const signal = path.join(root, 'idle-before-rename');
  const shim = path.join(root, 'delay-idle-rename.cjs');
  fs.writeFileSync(shim, `
const fs = require('fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const text = fs.readFileSync(from, 'utf8');
  if (text.includes('"sessionId": "session-a"') && text.includes('"state": "idle"')) {
    fs.writeFileSync(process.env.MOUSECREW_TEST_SIGNAL, 'ready');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  return rename(from, to);
};
`);
  const oldIdle = runCli(['session-activity', '--as', 'scout', 'idle'], 'http://unused', {
    env: { ...env, NODE_OPTIONS: `--require=${shim}`, MOUSECREW_TEST_SIGNAL: signal },
    input: JSON.stringify({ session_id: 'session-a' }),
  });
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(signal) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(signal), true, 'old activity reached its commit point');

  const newStart = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-b', transcript_path: '/tmp/b.jsonl' }),
  });
  assert.equal(newStart.code, 0, newStart.stderr);
  const newBusy = await runCli(['session-activity', '--as', 'scout', 'busy'], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-b' }),
  });
  assert.equal(newBusy.code, 0, newBusy.stderr);
  const oldResult = await oldIdle;
  assert.equal(oldResult.code, 0, oldResult.stderr);

  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.sessionId, 'session-b');
  assert.equal(record.transcriptPath, '/tmp/b.jsonl');
  assert.equal(record.activity.state, 'busy');
  assert.equal(record.activity.sessionId, 'session-b');
});

test('a session writer recovers after the previous lock owner exits', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%1' };
  const dir = path.join(root, 'data', 'sessions');
  const file = rotation.sessionRecordPath(dir, 'scout');
  const lock = `${file}.lock`;
  const oldStart = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-a', transcript_path: '/tmp/a.jsonl' }),
  });
  assert.equal(oldStart.code, 0, oldStart.stderr);

  const shim = path.join(root, 'exit-before-activity-commit.cjs');
  fs.writeFileSync(shim, `
const fs = require('fs');
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  const pending = JSON.parse(fs.readFileSync(from, 'utf8'));
  if (pending.activity) process.exit(73);
  return rename.apply(fs, arguments);
};
`);
  const interrupted = await runCli([
    'session-activity', '--as', 'scout', 'idle',
  ], 'http://unused', {
    env: { ...env, NODE_OPTIONS: `--require=${shim}` },
    input: JSON.stringify({ session_id: 'session-a' }),
  });
  assert.equal(interrupted.code, 73);
  assert.equal(fs.existsSync(lock), true);

  const newStart = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-b', transcript_path: '/tmp/b.jsonl' }),
  });
  assert.equal(newStart.code, 0, newStart.stderr);
  const newBusy = await runCli(['session-activity', '--as', 'scout', 'busy'], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-b' }),
  });
  assert.equal(newBusy.code, 0, newBusy.stderr);

  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.sessionId, 'session-b');
  assert.equal(record.transcriptPath, '/tmp/b.jsonl');
  assert.equal(record.activity.state, 'busy');
  assert.equal(record.activity.sessionId, 'session-b');
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.reclaim-')), []);
});

test('a session writer recovers when the previous owner exits during lock publication', async (t) => {
  const root = localCrewRoot(t);
  const env = { MOUSECREW_ROOT: root, MOUSECREW_WINDOW: '%1' };
  const dir = path.join(root, 'data', 'sessions');
  const file = rotation.sessionRecordPath(dir, 'scout');
  const lock = `${file}.lock`;
  const oldStart = await runCli(['session-record', '--as', 'scout'], 'http://unused', {
    env,
    input: JSON.stringify({ session_id: 'session-a', transcript_path: '/tmp/a.jsonl' }),
  });
  assert.equal(oldStart.code, 0, oldStart.stderr);

  const shim = path.join(root, 'exit-after-lock-publish.cjs');
  fs.writeFileSync(shim, `
const fs = require('fs');
const link = fs.linkSync;
fs.linkSync = function(from, to) {
  const result = link.apply(fs, arguments);
  if (String(from).includes('.lock.owner-') && String(to).endsWith('.lock')) process.exit(74);
  return result;
};
`);
  const interrupted = await runCli([
    'session-activity', '--as', 'scout', 'busy',
  ], 'http://unused', {
    env: { ...env, NODE_OPTIONS: `--require=${shim}` },
    input: JSON.stringify({ session_id: 'session-a' }),
  });
  assert.equal(interrupted.code, 74);
  assert.equal(fs.statSync(lock).nlink, 2);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.lock.owner-')).length, 1);

  const recovered = await runCli([
    'session-activity', '--as', 'scout', 'idle',
  ], 'http://unused', {
    env, input: JSON.stringify({ session_id: 'session-a' }),
  });
  assert.equal(recovered.code, 0, recovered.stderr);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.sessionId, 'session-a');
  assert.equal(record.activity.state, 'idle');
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.lock.owner-')), []);
});

test('a stale reclaimer cannot remove a newer writer lock', async (t) => {
  const root = localCrewRoot(t);
  const dir = path.join(root, 'data', 'sessions');
  const file = rotation.sessionRecordPath(dir, 'scout');
  const lock = `${file}.lock`;
  const ready = path.join(root, 'new-writer-inside-commit');
  const finished = path.join(root, 'new-writer-finished');
  const modulePath = path.join(__dirname, '..', 'src', 'lib', 'rotation.js');
  const record = (sessionId) => ({
    agent: 'scout', windowRef: '%1', sessionId,
    transcriptPath: `/tmp/${sessionId}.jsonl`,
  });
  const childCode = (sessionId, extra = '') => `
const fs = require('fs');
const rotation = require(${JSON.stringify(modulePath)});
${extra}
rotation.writeSessionRecord(
  ${JSON.stringify(dir)},
  ${JSON.stringify(record(sessionId))},
  typeof deps === 'undefined' ? {} : deps,
);
`;
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  rotation.writeSessionRecord(dir, record('session-a'));
  const interrupted = spawnSync(process.execPath, ['-e', childCode(
    'interrupted', 'const deps = { rename() { process.exit(73); } };',
  )], { encoding: 'utf8' });
  assert.equal(interrupted.status, 73);

  let contender;
  let contenderResult;
  let mainReads = 0;
  rotation.writeSessionRecord(dir, record('session-b'), {
    lockReadFile(target, encoding) {
      if (target !== lock || ++mainReads !== 1) return fs.readFileSync(target, encoding);
      const observedDeadOwner = fs.readFileSync(target, encoding);
      const firstRecovery = spawnSync(process.execPath, [
        '-e', childCode('first-recovery'),
      ], { encoding: 'utf8', timeout: 10_000 });
      assert.equal(firstRecovery.status, 0, firstRecovery.stderr);
      assert.equal(fs.existsSync(lock), false);

      const extra = `const deps = { rename(from, to) {
        fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
        fs.renameSync(from, to);
        fs.writeFileSync(${JSON.stringify(finished)}, 'done');
      } };`;
      contender = spawn(process.execPath, ['-e', childCode('session-c', extra)], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      contenderResult = new Promise((resolve) => {
        let stderr = '';
        contender.stderr.on('data', (chunk) => { stderr += chunk; });
        contender.on('close', (code) => resolve({ code, stderr }));
      });
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(ready) && Date.now() < deadline) sleep(5);
      assert.equal(fs.existsSync(ready), true);
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, contender.pid);
      return observedDeadOwner;
    },
    rename(from, to) {
      assert.equal(fs.existsSync(finished), true, 'the newer writer must leave first');
      fs.renameSync(from, to);
    },
  });

  const completed = await contenderResult;
  assert.equal(completed.code, 0, completed.stderr);
  const current = rotation.readSessionRecord(dir, 'scout');
  assert.equal(current.sessionId, 'session-b');
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.reclaim-')), []);
});

test('session-record keeps an encoded-looking id separate from the id that encodes to it', async (t) => {
  const ids = ['../scout', 'id-Li4vc2NvdXQ'];
  const root = localCrewRoot(t, ids.map((id, index) => ({
    id,
    displayName: index ? 'Beta' : 'Alpha',
    transport: 'terminal',
    terminal: { adapter: 'fake' },
  })));
  const dir = path.join(root, 'data', 'sessions');

  for (const [index, id] of ids.entries()) {
    const result = await runCli([
      'session-record', '--as', id, '--window', `%${index + 1}`,
    ], 'http://unused', {
      env: { MOUSECREW_ROOT: root },
      input: JSON.stringify({
        session_id: `session-${index + 1}`,
        transcript_path: `/tmp/session-${index + 1}.jsonl`,
      }),
    });
    assert.equal(result.code, 0, result.stderr);
  }

  const files = ids.map((id) => rotation.sessionRecordPath(dir, id));
  assert.notEqual(files[0], files[1]);
  assert.ok(files.every((file) => path.dirname(file) === dir && fs.existsSync(file)));
  assert.deepEqual(ids.map((id) => rotation.readSessionRecord(dir, id).sessionId), [
    'session-1', 'session-2',
  ]);
});

test('say --to passes the recipient list to /api/group/post, repeatable', async (t) => {
  const api = await scriptedApi(t, [{ body: { sender: 'alpha' } }]);
  const result = await runCli(['say', '--as', 'alpha', '--to', 'w-a', '--to', '梅', 'hi'], api.base);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(api.requests[0], {
    method: 'POST', path: '/api/group/post',
    body: { sender: 'alpha', content: 'hi', reDispatch: true, to: ['w-a', '梅'] },
  });
});

test('say --to --room refuses instead of silently dropping the pick', async (t) => {
  const api = await scriptedApi(t, []);
  const result = await runCli(['say', '--room', 'room/a', '--as', 'alpha', '--to', 'w-a', 'hi'], api.base);
  assert.notEqual(result.code, 0);
  assert.equal(api.requests.length, 0, 'nothing was posted');
});

test('say --to surfaces the server refusal', async (t) => {
  const api = await scriptedApi(t, [{ status: 400, body: { error: 'unknown_recipient', unknown: ['ghost'] } }]);
  const result = await runCli(['say', '--as', 'alpha', '--to', 'ghost', 'hi'], api.base);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /unknown_recipient|ghost/);
});

test('group/world readable token file is refused with the permission hint, not swallowed as missing', { skip: process.platform === 'win32' ? 'POSIX mode bits只在Mac/Linux' : false }, async (t) => {
  const root = localCrewRoot(t);
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'cli-permission-fixture' }), { mode: 0o644 });
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ tokenFile }));
  const api = await scriptedApi(t, []);
  const result = await runCli(['say', '--as', 'alpha', 'hello'], api.base, { env: {
    MOUSECREW_TOKEN: undefined, MOUSECREW_CONFIG: configFile,
  } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /group\/world readable/);
  assert.doesNotMatch(result.stderr, /no token/);
  assert.equal(api.requests.length, 0);
});

for (const reason of ['Users grant', 'missing system tool']) {
  test(`Windows client refuses a file token with ${reason} without leaking it`, { skip: process.platform === 'win32' ? false : 'bin/mousecrew.js:35 loadClientConfig只在win32调共享ACL判法' }, async t => {
    const root = localCrewRoot(t);
    const tokenFile = path.join(root, 'auth.json');
    const key = 'cli-permission-fixture';
    fs.writeFileSync(tokenFile, JSON.stringify({ token: key }), { mode: 0o600 });
    const configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ tokenFile }));
    if (reason === 'Users grant') new WindowsAclFixture().grantRead(tokenFile, 'S-1-5-32-545');
    const api = await scriptedApi(t, []);
    const result = await runCli(['say', '--as', 'alpha', 'hello'], api.base, { env: {
      MOUSECREW_TOKEN: undefined, MOUSECREW_CONFIG: configFile,
      ...(reason === 'missing system tool' ? { SystemRoot: path.join(root, 'missing-system-root') } : {}),
    } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, reason === 'Users grant' ? /别的普通用户/ : /判不出来/);
    assert.equal(`${result.stdout}${result.stderr}`.includes(key), false);
    assert.equal(api.requests.length, 0);
  });
}
