#!/usr/bin/env node
// bin/mousecrew.js — what an agent (or a person) uses to drive the board.
//
// Everything here is a thin shell over the HTTP API. That is on purpose: an agent that
// can run one command can file its own work, move it along, and speak to the group
// without waiting for a human to click anything.

const { buildIdentity } = require('../src/lib/identity');
const rotation = require('../src/lib/rotation');
const { flags, readStdin, loadClientConfig, forceReason, advanceDelivery, USAGE, createBody, listQuery, orderPageLines, threadListQuery, threadPageLines, sayRequest } = require('../src/lib/cli-base');

function die(msg) { console.error(msg); process.exit(1); }

async function api(method, route, body) {
  const { url, token } = loadClientConfig();
  const res = await fetch(url + route, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    // Say what went wrong and what to do, not just a status code.
    const hint = res.status === 401 ? ' (token not accepted — is it the same file the server reads?)'
      : res.status === 403 ? ' (check who is assigned this step on the order)'
      : '';
    die(`HTTP ${res.status}${hint}\n${JSON.stringify(json, null, 2)}`);
  }
  return json;
}

function loadLocalCrew() {
  const { load } = require('../src/config');
  return load({ root: process.env.MOUSECREW_ROOT || process.cwd() });
}

const NEXT = { draft: 'in_progress', in_progress: 'submitted', rejected: 'in_progress' };

function printCommitVerify(verification) {
  if (!verification) return;
  if (verification.verified) {
    console.log(`  commit ${String(verification.commit).slice(0, 9)} verified in ${verification.repo} — ${verification.files.length} file(s) recorded`);
  } else if (verification.reason === 'no-remote') {
    console.log(`  提交 ${String(verification.commit).slice(0, 9)} 在 ${verification.repo} 找到了；这个仓没有远端，已记录 ${verification.files.length} 个文件，但没有冒充远端校验通过`);
  } else {
    console.log(`  commit NOT verified (${verification.reason}) — file list left empty rather than guessed`);
  }
}


async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const f = flags(rest, cmd === 'advance' ? { repeatable: ['repo', 'type'] } : {});
  const id = f._[0];
  const note = f._.slice(1).join(' ');

  switch (cmd) {
    case 'list': {
      orderPageLines(f, await api('GET', listQuery(f))).forEach(line => console.log(line));
      break;
    }

    case 'projects': {
      const rows = await api('GET', '/api/projects');
      for (const project of rows) {
        console.log(`  ${String(project.id).padEnd(16)} ${String(project.name).padEnd(24)} ${project.prefix}`);
      }
      console.log(`  (${rows.length} projects)`);
      break;
    }

    case 'show': {
      if (!id) die('need <id>');
      const o = await api('GET', `/api/orders/${id}`);
      console.log(JSON.stringify(o, null, 2));
      if (o.frozen) {
        const snapshot = (o.revisions || []).find((row) => row.audit_revision === o.audit_revision);
        console.log(`frozen at rev ${o.audit_revision} (commit ${(snapshot && snapshot.commit_hash) || '-'})`);
      }
      break;
    }

    case 'create': {
      if (!f.title) die('need --title');
      const { actor, assignee, body } = createBody(f);
      const o = await api('POST', '/api/orders', body);
      let status = 'draft';
      if (assignee && f.actor && assignee === f.actor) {
        const started = await api('POST', `/api/orders/${o.id}/transition`, { to_status: 'in_progress', actor, comment: 'created and started' });
        status = started.status;
      } else if (assignee) {
        const dispatched = await api('POST', `/api/orders/${o.id}/dispatch`, { actor });
        status = dispatched.order.status;
      }
      console.log(`created ${o.id} -> ${status}${assignee ? ` (@${assignee})` : ''}`);
      break;
    }

    case 'start': {
      if (!id) die('need <id>');
      const r = await api('POST', `/api/orders/${id}/transition`, { to_status: 'in_progress', actor: f.actor || 'cli' });
      console.log(`${id} -> ${r.status}`);
      break;
    }

    case 'dispatch': {
      if (!id) die('need <id>');
      if (f.assignee) {
        await api('POST', `/api/orders/${id}/assign`, { assignee: f.assignee, actor: f.actor || 'cli' });
      }
      const r = await api('POST', `/api/orders/${id}/dispatch`, { actor: f.actor || 'cli' });
      console.log(`${id} -> ${r.order.status} (@${r.order.assignee})`);
      break;
    }

    case 'accept': {
      if (!id) die('need <id>');
      if (!f.actor) die('need -s <me> — accepting without an actor would not confirm who took it');
      const r = await api('POST', `/api/orders/${id}/accept`, { actor: f.actor });
      console.log(`${id} ${r.from} -> ${r.to}`);
      break;
    }

    case 'advance': {
      if (!id) die('need <id>');
      const force = forceReason(f);
      const o = await api('GET', `/api/orders/${id}`);
      const to = NEXT[o.status] || die(`${id} is ${o.status}; there is no next state (use audit-pass / merged / pause / cancel)`);
      const delivery = to === 'submitted' ? advanceDelivery(f) : undefined;
      const r = await api('POST', `/api/orders/${id}/transition`, {
        to_status: to, actor: f.actor || 'cli', comment: note || '',
        commit_hash: f.commit || undefined, git_branch: f.branch || undefined,
        force_reason: force,
        ...(delivery ? { delivery } : {}),
      });
      console.log(`${id} ${o.status} -> ${r.status}`);
      printCommitVerify(r.commit_verify);
      break;
    }

    case 'delivery': {
      if (!id) die('need <id>');
      if (!f.actor) die('需要 -s <负责人>');
      if (!f.commit || f.commit === true) die('需要 --commit <提交号>');
      if (!note.trim()) die('需要写为什么替换候选');
      if (f.force !== undefined && (typeof f.force !== 'string' || !f.force.trim())) {
        die('需要 --force "理由"');
      }
      const r = await api('POST', `/api/orders/${id}/delivery`, {
        actor: f.actor, commit_hash: f.commit, note: note.trim(),
        git_branch: f.branch || undefined,
        force_reason: typeof f.force === 'string' ? f.force.trim() : undefined,
      });
      console.log(`${id} 候选提交已刷新`);
      printCommitVerify(r.commit_verify);
      break;
    }

    case 'audit-pass':
    case 'merged':
    case 'audit-fail': {
      if (!id) die('need <id>');
      if (f.rev === undefined || !/^\d+$/.test(String(f.rev))) die('need --rev <N>');
      const to = cmd === 'audit-pass' ? 'accepted' : cmd === 'audit-fail' ? 'rejected'
        : f['no-restart'] ? 'closed' : 'pending_restart';
      const r = await api('POST', `/api/orders/${id}/transition`, {
        to_status: to, actor: f.actor || 'cli', comment: note || (cmd === 'audit-fail' ? '' : cmd),
        audit_revision: Number(f.rev),
      });
      console.log(`${id} -> ${r.status}${cmd === 'audit-fail' ? `: ${note || ''}` : ''}`);
      break;
    }

    case 'unfreeze': {
      if (!id) die('need <id>');
      if (!f.actor) die('need -s <me>');
      if (!String(f.reason || '').trim()) die('need --reason "why"');
      const r = await api('POST', `/api/orders/${id}/unfreeze`, {
        actor: f.actor,
        reason: String(f.reason).trim(),
      });
      console.log(`${id} unfrozen from rev ${r.unfrozen_revision}`);
      break;
    }

    case 'pause': {
      if (!id) die('need <id>');
      if (!f['blocked-by']) die('need --blocked-by <id>');
      const r = await api('POST', `/api/orders/${id}/pause`, { actor: f.actor || 'cli', blocked_by: f['blocked-by'], reason: note || '' });
      console.log(`${id} paused (blocked_by=${r.blocked_by || '-'})`);
      break;
    }

    case 'resume': {
      if (!id) die('need <id>');
      await api('POST', `/api/orders/${id}/resume`, { actor: f.actor || 'cli' });
      console.log(`${id} resumed`);
      break;
    }

    case 'cancel': {
      if (!id) die('need <id>');
      if (!note.trim()) die('need a cancellation reason');
      const o = await api('GET', `/api/orders/${id}`);
      const pausedFrom = Array.isArray(o.timeline)
        ? [...o.timeline].reverse().find((entry) => entry && entry.status === 'paused')?.from
        : null;
      const inReview = o.status === 'auditing' || (o.status === 'paused' && pausedFrom === 'auditing');
      if (inReview && !f.void) die(`${id} is in review; use --void to make that intent explicit`);
      if (f.void && !inReview) die('--void is only for an auditing order or one paused from auditing');
      const r = await api('POST', `/api/orders/${id}/transition`, {
        to_status: 'closed', actor: f.actor || 'cli', comment: note, cancelled: true,
      });
      console.log(`${id} -> ${r.status} (${f.void ? 'voided' : 'cancelled'})`);
      break;
    }

    case 'restart-done': {
      const r = await api('POST', '/api/orders/restart-done', {
        actor: f.actor || 'cli',
        ...(f._.length ? { ids: f._ } : {}),
      });
      console.log(r.closed.length ? `closed: ${r.closed.join(', ')}` : 'nothing was waiting on a restart');
      if (r.unchecked.length) console.log(`unchecked (no deploy tree configured): ${r.unchecked.join(', ')}`);
      if (r.no_commit.length) console.log(`no commit recorded: ${r.no_commit.join(', ')}`);
      if (r.skipped.length) {
        for (const item of r.skipped) console.error(`skipped ${item.id}: ${item.reason}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'comment': {
      if (!id) die('need <id>');
      await api('POST', `/api/orders/${id}/logs`, {
        agent_name: f.actor || 'cli', action: 'comment', detail: f._[1] || '',
        ...(f.to ? { to: f.to } : {}),
      });
      console.log(`noted on ${id}`);
      break;
    }

    case 'say': {
      const req = sayRequest(f);
      const r = await api('POST', req.route, req.body);
      console.log(req.room ? `posted to ${f.room} as ${r.sender}` : `posted as ${r.sender}`);
      break;
    }

    case 'meeting': {
      const sub = f._[0];
      if (sub === 'request') {
        if (!f.topic) die('need --topic "..."');
        if (!f.members || f.members === true) die('need --members a,b');
        const requester = f.as || process.env.MOUSECREW_ME;
        if (!requester) die('need --as <self> (or set MOUSECREW_ME)');
        const r = await api('POST', '/api/meeting-requests', {
          topic: f.topic,
          members: String(f.members).split(',').map(member => member.trim()),
          ...(f.reason && f.reason !== true ? { reason: f.reason } : {}),
          requester,
        });
        console.log(`meeting request ${r.request.id} -> ${r.request.status}`);
      } else if (sub === 'end') {
        const room = f._[1];
        if (!room) die('need meeting <id>');
        if (!f.conclusion) die('need --conclusion "..."');
        const r = await api('POST', `/api/meetings/${encodeURIComponent(room)}/end`, {
          sender: f.as || process.env.MOUSECREW_ME || 'human',
          conclusion: f.conclusion,
        });
        console.log(`ended ${room} -> ${r.path}`);
      } else {
        die('unknown meeting command (expected: request or end)');
      }
      break;
    }

    case 'dm': {
      if (!f.to) die('need --to <agent>');
      await api('POST', `/api/agent/${f.to}/chat`, { message: f._.join(' ') });
      console.log(`sent to ${f.to}`);
      break;
    }

    case 'reply': {
      const who = f.as || process.env.MOUSECREW_ME;
      if (!who) die('need --as <agent> (or set MOUSECREW_ME)');
      await api('POST', `/api/dm/${who}/post`, { content: f._.join(' ') });
      console.log('replied');
      break;
    }

    case 'identity': {
      // Claim this window for a crew member. Run it inside the window itself.
      //
      // Identity moves rather than duplicates: any other window claiming the same name is
      // released first. Two windows answering to one name is not a tie, it is a message
      // typed into whichever one the resolver happened to pick — and after a session
      // restore, that is often the dead one.
      const who = f._[0];
      if (!who) die('need <agent-id>  (run this inside the window you want to claim)');
      const { createAdapter } = require('../adapters/terminal');
      const { config, agents } = loadLocalCrew();
      const names = buildIdentity(agents);
      const cfg = agents.find((a) => a.id === names.normalizeAgentId(who));
      if (!cfg) die(`"${who}" is not on the roster`);
      if (cfg.transport !== 'terminal') die(`"${who}" is not a terminal agent — nothing to claim`);

      const adapter = createAdapter(f.adapter || cfg.terminal.adapter);
      const target = cfg.terminal.target || cfg.displayName;
      const ref = f.window || process.env.MOUSECREW_WINDOW || process.env.TMUX_PANE;
      if (!ref) {
        die('cannot tell which window this is.\n' +
            'Inside tmux, $TMUX_PANE is set automatically; otherwise pass --window <ref>.\n' +
            `Windows I can see: ${(await adapter.listWindows()).map((w) => w.ref).join(', ') || '(none)'}`);
      }

      const windows = await adapter.listWindows();
      const moved = windows.filter((w) => w.identity === target && w.ref !== ref);
      try {
        rotation.invalidateMovedRecord(
          rotation.sessionDirectory(config), cfg.id, moved.map((window) => window.ref),
        );
      } catch (error) {
        die(`cannot invalidate the old session record (${error.message}) — identity was not moved`);
      }
      for (const w of moved) {
        await adapter.clearIdentity(w.ref);
        console.log(`released ${target} from ${w.ref}`);
      }
      await adapter.setIdentity(ref, target);
      // Read it back. "The command exited 0" is a claim; the listing is the fact.
      const now = (await adapter.listWindows()).find((w) => w.ref === ref);
      if (!now || now.identity !== target) die(`set it, but reading back gave ${now ? now.identity : '(window gone)'} — not claimed`);
      console.log(`${ref} is now ${target}`);
      break;
    }

    case 'session-record': {
      if (typeof f.as !== 'string' || !f.as.trim()) die('need --as <agent>');
      const { config, agents } = loadLocalCrew();
      const names = buildIdentity(agents);
      const agent = names.normalizeAgentId(f.as);
      const cfg = agents.find((entry) => entry.id === agent);
      if (!cfg) die(`"${f.as}" is not on the roster`);
      if (cfg.transport !== 'terminal') die(`"${f.as}" is not a terminal agent — no window session to record`);
      const windowInput = f.window !== undefined
        ? f.window
        : (process.env.MOUSECREW_WINDOW || process.env.TMUX_PANE);
      if (typeof windowInput !== 'string' || !windowInput.trim()) {
        die('cannot tell which window this is; pass --window or set MOUSECREW_WINDOW / TMUX_PANE');
      }
      const windowRef = windowInput.trim();
      const sessionDir = rotation.sessionDirectory(config);
      const invalidateCurrent = () => {
        try { rotation.invalidateMovedRecord(sessionDir, cfg.id, [windowRef]); }
        catch (error) { die(`cannot invalidate the previous session record (${error.message})`); }
      };

      let hook;
      const raw = await readStdin();
      try { hook = JSON.parse(raw); }
      catch (error) {
        invalidateCurrent();
        die(`SessionStart stdin is not valid JSON (${error.message})`);
      }
      if (!hook || typeof hook !== 'object' || Array.isArray(hook)) {
        invalidateCurrent();
        die('SessionStart stdin must be a JSON object');
      }
      if (typeof hook.session_id !== 'string' || !hook.session_id.trim()) {
        invalidateCurrent();
        die('SessionStart JSON is missing non-empty session_id');
      }
      if (typeof hook.transcript_path !== 'string' || !hook.transcript_path.trim()) {
        invalidateCurrent();
        die('SessionStart JSON is missing non-empty transcript_path');
      }
      const record = {
        agent: cfg.id,
        windowRef,
        sessionId: hook.session_id.trim(),
        transcriptPath: hook.transcript_path.trim(),
        cwd: typeof hook.cwd === 'string' ? hook.cwd : null,
        recordedAt: new Date().toISOString(),
      };
      let file;
      try { file = rotation.writeSessionRecord(sessionDir, record); }
      catch (error) {
        invalidateCurrent();
        die(`cannot record SessionStart (${error.message})`);
      }
      console.log(`recorded ${cfg.id} session ${record.sessionId} for ${windowRef} in ${file}`);
      break;
    }

    case 'session-activity': {
      if (typeof f.as !== 'string' || !f.as.trim()) die('need --as <agent>');
      const state = f._[0];
      if (state !== 'busy' && state !== 'idle') die('activity must be busy or idle');
      const { config, agents } = loadLocalCrew();
      const names = buildIdentity(agents);
      const agent = names.normalizeAgentId(f.as);
      const cfg = agents.find((entry) => entry.id === agent);
      if (!cfg) die(`"${f.as}" is not on the roster`);
      if (cfg.transport !== 'terminal') die(`"${f.as}" is not a terminal agent — no window activity to record`);
      const windowInput = f.window !== undefined
        ? f.window
        : (process.env.MOUSECREW_WINDOW || process.env.TMUX_PANE);
      if (typeof windowInput !== 'string' || !windowInput.trim()) {
        die('cannot tell which window this is; pass --window or set MOUSECREW_WINDOW / TMUX_PANE');
      }
      const windowRef = windowInput.trim();
      let hook;
      const raw = await readStdin();
      try { hook = JSON.parse(raw); }
      catch (error) { die(`hook stdin is not valid JSON (${error.message})`); }
      if (!hook || typeof hook !== 'object' || Array.isArray(hook)) {
        die('hook stdin must be a JSON object');
      }
      if (typeof hook.session_id !== 'string' || !hook.session_id.trim()) {
        die('hook JSON is missing non-empty session_id');
      }

      const sessionDir = rotation.sessionDirectory(config);
      const sessionId = hook.session_id.trim();
      let result;
      try {
        result = rotation.updateSessionActivity(sessionDir, cfg.id, {
          state, recordedAt: new Date().toISOString(), windowRef, sessionId,
        });
      }
      catch (error) { die(`cannot record session activity (${error.message})`); }
      if (!result.updated) {
        console.log(`ignored ${state} activity for ${cfg.id}: window or session does not match SessionStart`);
        break;
      }
      console.log(`recorded ${cfg.id} ${state} activity for ${windowRef} in ${result.file}`);
      break;
    }

    case 'rotate': {
      if (!id) die('need <agent>');
      if (f.force !== undefined && f.force !== true) die('--force takes no value');
      const r = await api('POST', `/api/agents/${id}/session/rotate`,
        f.force === true ? { force: true } : undefined);
      if (f.force === true) {
        console.log(`${id}: forced rotation — a fresh empty session is open`);
        console.log('no handoff was written: hand the new window what it was doing yourself; the old session is still on disk');
      } else {
        console.log(r.queued
          ? `${id}: rotation queued until current and queued work finish`
          : `${id}: rotation started through session wash`);
        console.log('check `mousecrew status` for the wash result');
      }
      break;
    }

    // Threads. One verb per kind of change, mirroring the API — the CLI does not get a
    // shortcut the API refuses, because then the gate would only apply to whoever used curl.
    case 'thread': {
      const [sub, name, ...more] = f._;
      const t = (route, body, method = 'POST') => api(method, `/api/threads${route}`, body);
      const need = (v, what) => { if (!v) die(`need ${what}`); return v; };
      const hint = (r) => { if (r.hint) console.log(`  ${r.hint}`); };
      // A window token signs for itself; the admin token has no name, so a person says who.
      const who = () => (f.who !== undefined ? { who: f.who } : {});

      switch (sub) {
        case undefined:
        case 'list': {
          const page = await api('GET', threadListQuery(f));
          for (const line of threadPageLines(f, page)) console.log(line);
          break;
        }

        case 'show':
          console.log(JSON.stringify(await api('GET', `/api/threads/${encodeURIComponent(need(name, '<name>'))}${f.discussion ? '?discussion=1' : ''}`), null, 2));
          break;

        case 'new': {
          need(name, '<name>'); need(f.owner, '--owner');
          const rawMapItem = f['map-item'];
          const mapItem = rawMapItem === undefined ? undefined : Number(rawMapItem);
          if (rawMapItem === true || (mapItem !== undefined && (!Number.isInteger(mapItem) || mapItem < 1))) {
            die('bad_map_item: map_item must be a positive integer');
          }
          const r = await t('', {
            name, owner: f.owner, space: f.space || 'public', goal: f.goal || '',
            next: f.next || '', prev: f.prev || null,
            ...(f.project !== undefined ? { project: f.project } : {}),
            ...(mapItem !== undefined ? { map_item: mapItem } : {}),
          });
          console.log(`${r.data.name} (${r.data.status} / ${r.data.owner})`);
          hint(r);
          break;
        }

        case 'set': {
          need(name, '<name>');
          const field = need(more[0], '<field>');
          const value = more.slice(1).join(' ');
          const r = await t(`/${encodeURIComponent(name)}`, { field, value }, 'PATCH');
          console.log(`${name}: ${field} = ${r.data[field] === null ? '(none)' : r.data[field]}`);
          break;
        }

        case 'plan': {
          need(name, '<name>');
          const text = need(more.join(' ') || f.text, '<text>');
          const r = await t(`/${encodeURIComponent(name)}/plan`, { items: String(text).split('\n') });
          for (const p of r.data.plan) console.log(`  ${p.done ? '[x]' : '[ ]'} ${p.idx}. ${p.text}`);
          break;
        }

        case 'uncheck': {
          need(name, '<name>');
          const n = need(more[0], '<n>');
          const r = await t(`/${encodeURIComponent(name)}/plan/${n}/uncheck`, {});
          const item = r.data.plan.find((p) => String(p.idx) === String(n));
          console.log(`  ${item.done ? '[x]' : '[ ]'} ${item.idx}. ${item.text}`);
          break;
        }

        case 'log': {
          need(name, '<name>');
          need(f.who, '--who'); need(f.what, '--what');
          const body = { who: f.who, what: f.what };
          // Exactly one of the three, and the CLI does not pick for you — the choice is
          // the point. Sending none gets a 400 that says so.
          if (f.check !== undefined) body.check = Number(f.check);
          if (f.evidence !== undefined) body.evidence = f.evidence;
          if (f.plan !== undefined) body.plan = f.plan;
          if (f['no-plan-change'] !== undefined) body.no_plan_change = true;
          const r = await t(`/${encodeURIComponent(name)}/log`, body);
          console.log(`${name}: logged (${r.data.log.length} lines)`);
          hint(r);
          break;
        }

        case 'promote': {
          need(name, '<name>');
          const body = { ...who() };
          if (f['design-doc'] !== undefined) body.design_doc = f['design-doc'];
          if (f.project !== undefined) body.project = f.project;
          if (f['map-item'] !== undefined) body.map_item = Number(f['map-item']);
          if (f['plan-items'] !== undefined) body.plan_items = String(f['plan-items']).split('\n');
          if (f.next !== undefined) body.next = f.next;
          const r = await t(`/${encodeURIComponent(name)}/promote`, body);
          console.log(`${name} -> ${r.data.status}`);
          hint(r);
          break;
        }

        case 'demote': {
          need(name, '<name>');
          const r = await t(`/${encodeURIComponent(name)}/demote`, { ...who(), why: need(f.why || more.join(' '), '--why') });
          console.log(`${name} -> ${r.data.status}`);
          hint(r);
          break;
        }

        case 'start': {
          need(name, '<name>');
          const r = await t(`/${encodeURIComponent(name)}/start`, {});
          console.log(`${name} -> ${r.data.status}`);
          hint(r);
          break;
        }

        case 'tick':
        case 'done': {
          need(name, '<name>');
          const note = f.note || more.join(' ') || undefined;
          const r = await t(`/${encodeURIComponent(name)}/${sub === 'done' ? 'close' : 'tick'}`,
            note === undefined ? {} : { note });
          console.log(`${name} -> ${r.data.status}`);
          hint(r);
          break;
        }

        case 'finish': {
          need(name, '<name>');
          const r = await t(`/${encodeURIComponent(name)}/finish`, { snapshot: need(f.snapshot, '--snapshot') });
          console.log(`${name} -> done`);
          // Reported, not enforced: finishing with items open is legitimate, and refusing
          // it would only produce ticks added to get past the door.
          if (r.open_plan_items) console.log(`  (${r.open_plan_items} plan item(s) still unticked)`);
          break;
        }

        case 'archive': {
          need(name, '<name>');
          const r = await t(`/${encodeURIComponent(name)}/archive`, f.undo ? { undo: true } : { why: f.why });
          console.log(`${name} ${r.data.archived ? 'archived' : 'restored'}`);
          break;
        }

        default:
          die(`unknown: thread ${sub}`);
      }
      break;
    }

    case 'status': {
      const s = await api('GET', '/api/agents/status');
      for (const [name, v] of Object.entries(s)) {
        const ctx = v.context ? ` ctx ${Math.round((v.context.tokens || 0) / 1000)}k/${Math.round(v.context.limit / 1000)}k` : '';
        const activity = v.detail && (v.detail.source === 'hook' || v.detail.source === 'screen')
          ? ` activity ${v.detail.source}` : '';
        console.log(`  ${name.padEnd(12)} ${String(v.transport).padEnd(9)} ${String(v.state).padEnd(10)}${ctx}${activity}`);
        if (v.rotateQueued) console.log('               rotation queued');
        if (v.rotationStatus === 'pending_confirmation') {
          const seconds = Math.floor((v.rotationWaitMs || 0) / 1000);
          console.log(`               rotation pending confirmation (waiting ${seconds}s)`);
        } else if (v.lastRotate) {
          const verdict = v.lastRotate.ok ? 'verified' : 'failed';
          const waited = Number.isFinite(v.lastRotate.waitedMs)
            ? ` (waited ${Math.floor(v.lastRotate.waitedMs / 1000)}s)` : '';
          const reason = !v.lastRotate.ok && v.lastRotate.reason
            ? ` reason=${v.lastRotate.reason}` : '';
          console.log(`               last rotation ${verdict}: ${v.lastRotate.from || '-'} -> ${v.lastRotate.to || '-'}${waited}${reason}`);
        }
      }
      break;
    }

    default:
      console.log(USAGE);
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((e) => die(e.message));
