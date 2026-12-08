'use strict';

const { checkName, checkPrevChain, SPACES, HINTS } = require('./thread-rules');
const metadata = require('./thread-metadata');

function failed(status, verdict) {
  return {
    ok: false,
    status,
    error: verdict.error,
    ...(verdict.detail ? { detail: verdict.detail } : {}),
  };
}

function createThread({ store, config, input = {} }) {
  const {
    name, owner, goal, next, prev,
    space = 'public', project, kind, parent = '', map_item = '', holder = '',
  } = input;
  const named = checkName(name);
  if (!named.ok) return failed(400, named);
  if (!owner || !String(owner).trim()) return failed(400, { error: 'owner_required' });
  if (!SPACES.includes(space)) {
    return failed(400, { error: 'bad_space', detail: `space is one of: ${SPACES.join(', ')}` });
  }
  if (store.thread.get.get(name)) return failed(409, { error: 'thread_exists' });
  const chained = checkPrevChain(String(name), prev || null, (thread) => store.thread.get.get(thread));
  if (!chained.ok) return failed(400, chained);

  if (space === 'private') {
    // A private thread is the idea, the goal and the next step — all three, or
    // it is not a thread yet. Public-thread machinery (kind/parent/project/
    // map_item) has no meaning there and is refused rather than stored.
    if (!String(goal || '').trim() || !String(next || '').trim()) {
      return failed(400, { error: 'need_field', detail: '私有线必填 goal 和 next' });
    }
    for (const field of ['kind', 'parent', 'project', 'map_item']) {
      if (input[field] !== undefined && input[field] !== '' && input[field] !== null) {
        return failed(400, { error: 'bad_request', detail: `私有线不带 ${field}` });
      }
    }
    store.thread.create.run(
      String(name), String(owner), 'idea', 'private', '',
      String(goal), String(next), prev || null, '', '', null, String(holder || ''),
    );
    return { ok: true, row: store.thread.get.get(name), hint: HINTS.create_private };
  }

  // Public: kind omitted means main; a branch is born building under its main.
  // A main may open without a project — it is discussing, and promote is where
  // the project becomes required. Blank means none, the same as missing.
  const resolvedKind = kind === undefined || kind === '' ? 'main' : kind;
  const wantedProject = String(project || '').trim();
  const metadataError = metadata.validate({
    store, config, project: wantedProject, kind: resolvedKind, parent, map_item, holder,
  });
  if (metadataError) return failed(400, metadataError);
  const resolvedProject = wantedProject || (resolvedKind === 'branch' ? store.thread.get.get(parent)?.project : '');
  store.thread.create.run(
    String(name), String(owner), resolvedKind === 'branch' ? 'building' : 'discussing',
    'public', resolvedKind, String(goal || ''), String(next || ''), prev || null,
    String(resolvedProject), resolvedKind === 'branch' ? String(parent) : '',
    map_item === '' ? null : Number(map_item), String(holder || ''),
  );
  return {
    ok: true,
    row: store.thread.get.get(name),
    hint: resolvedKind === 'main'
      ? (resolvedProject ? HINTS.create_public : HINTS.create_public_no_project) : null,
  };
}

module.exports = { createThread };
