#!/usr/bin/env bash
#
# mutation-check.sh — prove the tests are load-bearing.
#
# A green suite says the decisions are right. It does not say a handler still asks for one.
# Delete an enforcement point and a suite made only of unit tests stays green with the gate
# wide open — that is not hypothetical, it is how the audit that produced this file found
# a delivery rule could be removed from the route with 79/79 still passing.
#
# So: for every rule this project claims to enforce, there is a mutation here that breaks
# it. Each one MUST turn the suite red. A mutation that survives means the rule is
# unguarded — the assertion covering it, if any, is decoration.
#
#   ./scripts/mutation-check.sh          run them all
#   ./scripts/mutation-check.sh --list   just show what would run
#   ./scripts/mutation-check.sh --self-test   check that this checker can still fail
#
# Exits non-zero if any mutation survives, so this can gate a merge.
#
# ⚠️ Run this where you develop, not on a box that is doing real work. It is the whole
# suite times the number of mutations — a sustained load spike, not a check. Run it on a
# server hosting something live and you may find out the hard way: the box that hosted this
# project's own crew cut the ssh session mid-run. Nothing broke, and that was closer to
# luck than to design.
#
# The portability signal you actually want from another machine is `npm test` — a couple of
# seconds, and it is the only place a different tool version can show you a bug your own
# machine structurally cannot.
#
# Nothing is applied to your working tree. Every mutation runs in a throwaway copy —
# an earlier version of this check edited the real tree, timed out mid-run, and left a
# security gate deleted on disk. Do not "simplify" that away.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

# Run the suite in $WORK and report a one-line summary, or the literal TIMEOUT.
#
# Two things this must not do, both found by pointing the "make it fail once" rule at
# this script itself:
#
#   1. Read only pass/fail. A test the runner cancels reports `fail 0 cancelled 1`, so
#      grepping for fail=0 alone calls a stuck suite healthy. On the baseline check that
#      is the expensive direction: every mutation afterwards runs against a suite that was
#      never actually green.
#   2. Wait forever. A test file that leaves a live handle never exits at all — the
#      per-test timeout does not help, because nothing timed out; the process simply has
#      something left to do. Without a wall clock here, the whole check hangs, which is
#      indistinguishable from "still working".
SUITE_TIMEOUT_S="${SUITE_TIMEOUT_S:-180}"

kill_tree() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done
  kill -9 "$pid" 2>/dev/null
}

run_suite() {
  local out="$WORK/.suite-out"
  rm -f "$out"
  # exec: the subshell is replaced by node, so $! is node's own pid and can be killed.
  (cd "$WORK" && exec node --require ./test/clean-caller-env.js --test --test-timeout=20000 test/*.test.js > "$out" 2>&1) &
  local pid=$! waited=0
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt "$SUITE_TIMEOUT_S" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill_tree "$pid"
    wait "$pid" 2>/dev/null
    echo "TIMEOUT(${SUITE_TIMEOUT_S}s)"
    return
  fi
  wait "$pid" 2>/dev/null
  awk '$1 == "ℹ" && ($2 == "pass" || $2 == "fail" || $2 == "cancelled") && $3 ~ /^[0-9]+$/ { print $2"="$3 }' "$out" | tr '\n' ' '
}

# A suite counts as green only if nothing failed AND nothing was cancelled AND it finished.
healthy() {
  case "$1" in *TIMEOUT*) return 1 ;; esac
  case "$1" in *"fail=0"*) ;; *) return 1 ;; esac
  case "$1" in *"cancelled=0"*) return 0 ;; *) return 1 ;; esac
}

# name|file|python snippet that mutates it
MUTATIONS=(
"submitted claim ignores the copied reviewer|src/lib/order-roles.js|
s = s.replace(\"  if (role === 'reviewer') return roleDecision(identity, order, role, actor, kind, 400, 'accept');\",
              \"  if (role === 'reviewer') return { ok: true, actor, role };\", 1)
"
"pending restart ignores the copied merger|src/lib/order-roles.js|
s = s.replace(\"  if (from === 'accepted') return roleDecision\",
              \"  if (from === 'accepted' && to === 'pending_restart') return { ok: true, actor };\n  if (from === 'accepted') return roleDecision\", 1)
"
"user review accepts a scoped identity|src/lib/order-roles.js|
s = s.replace('    return isUserAuth(kind)', \"    return isUserAuth(kind) || kind === 'scoped'\", 1)
"
"submitted ownership goes to the assignee|src/lib/wake-freshness.js|
s = s.replace(\"  if (status === 'submitted' || status === 'auditing')\", \"  if (status === 'submitted') return order.assignee;\n  if (status === 'auditing')\", 1)
"
"accepted exits ignore the frozen revision|src/lib/audit-freeze.js|
s = s.replace('    if (!merging && !reviewing) return { ok: true };', '    if (!reviewing) return { ok: true };', 1)
"
"submission never checks the delivery header|src/routes/orders.js|
s = s.replace(\"    const deliveryGate = to_status === 'submitted' && identity.sameMouse(actor, o.assignee);\",
              '    const deliveryGate = false;', 1)
"
"ownership check removed from create|src/routes/orders.js|
old = \"\"\"    const checked = assignee ? assignment.validate(assignee, { repo, thread: link.thread }) : null;
    if (checked?.status) return res.status(checked.status).json(checked.body);\"\"\"
new = \"\"\"    const checked = assignee ? { target: identity.workTargetOf(assignee) } : null;\"\"\"
s = s.replace(old, new, 1)
"
"workspace names stop delegating to identity|src/lib/order-assignment.js|
s = s.replace('    return identity.workTargetOf(name) || {',
              \"    return (workspace.hasWorkspace(name) ? { kind: 'workspace', id: name, workspaceId: name } : null) || {\", 1)
"
"workspace assignment always stores the workspace id|src/lib/identity.js|
s = s.replace('        id: workspaceOwners.get(stableWorkspace) || stableWorkspace,',
              '        id: stableWorkspace,', 1)
s = s.replace('      id: workspaceOwners.get(workspaces[0]) || workspaces[0],',
              '      id: workspaces[0],', 1)
"
"workspace canWork bypasses its window repo owner|src/lib/workspace.js|
old = \"\"\"  canWork(agentId, repo) {
    const a = this.workConfig(agentId);\"\"\"
s = s.replace(old, \"\"\"  canWork(agentId, repo) {
    const a = this.hasWorkspace(agentId) ? { id: agentId } : this.workConfig(agentId);\"\"\", 1)
"
"no-main workspace accepts unthreaded work|src/lib/order-assignment.js|
old = \"\"\"    if (target.kind === 'workspace' && !thread && !workspace.mainWindow(target.workspaceId)) {
      return { status: 400, body: { error: UNTHREADED_WORKSPACE } };
    }\"\"\"
s = s.replace(old, '', 1)
old = \"\"\"    if (target.kind === 'workspace' && !order.thread && !workspace.mainWindow(target.workspaceId)) {
      return { status: 400, body: { error: UNTHREADED_WORKSPACE } };
    }\"\"\"
s = s.replace(old, '', 1)
"
"wrong-line side keeps the notice instead of routing by workspace|src/lib/wake-freshness.js|
old = \"\"\"  if (window?.side && order?.thread && window.side.parentThread !== order.thread) {
    const workspaceId = window.workspace || window.workspaceIdentity?.id;
    return workspaceId ? identity.normalizeAgentId(workspaceId) : recipientId;
  }
\"\"\"
s = s.replace(old, '', 1)
"
"explicit to is treated like a mouse target|src/lib/dispatch.js|
s = s.replace('      const mouseTarget = explicit ? false : names.length > 0',
              '      const mouseTarget = explicit ? true : names.length > 0', 1)
"
"workspace routing falls back to a recent side before resolving the order line|src/lib/side-dispatch.js|
old = '        const out = await routeWorkspaceOrder(fakeRecord, workspaceId, null, () => false, message);'
new = \"\"\"        const fallback = rosterStore.roster.find((row) => row.workspace === workspaceId && row.side)?.id || null;
        if (fallback) return { type: 'window', id: fallback };
        const out = await routeWorkspaceOrder(fakeRecord, workspaceId, null, () => false, message);\"\"\"
s = s.replace(old, new, 1)
"
"workspace routing failure falls back to another side|src/lib/side-dispatch.js|
old = \"\"\"        await failMessage(message, {
          type: 'fail', error, step: error?.step, code: error?.code,
          destination: error?.destination, workspace: workspaceId,
        });
        return { id: null };\"\"\"
new = \"\"\"        const fallback = rosterStore.roster.find((row) => row.workspace === workspaceId && row.side)?.id || null;
        if (fallback) {
          enqueue(fallback);
          return { id: fallback };
        }
        await failMessage(message, {
          type: 'fail', error, step: error?.step, code: error?.code,
          destination: error?.destination, workspace: workspaceId,
        });
        return { id: null };\"\"\"
s = s.replace(old, new, 1)
"
"wake freshness compares recipient spelling instead of mouse identity|src/lib/wake-freshness.js|
old = \"\"\"      const sameRecipient = identity
        ? identity.sameMouse(currentOwner, recipient)
        : currentOwner === recipient;\"\"\"
s = s.replace(old, '      const sameRecipient = currentOwner === recipient;', 1)
"
"group to ignores side windows when a workspace has no main|src/routes/group.js|
old = \"\"\"      manager.list().filter(window => window.workspace === id || window.workspaceIdentity?.id === id),\"\"\"
new = \"\"\"      manager.list().filter(window => !window.side
        && (window.workspace === id || window.workspaceIdentity?.id === id)),\"\"\"
s = s.replace(old, new, 1)
"
"restart queue left ungated|src/routes/orders.js|
s = s.replace('    if (isAgent && !isGate && waiting.length && !waiting.some(isDispatcher)) {',
              '    if (false) {', 1)
s = s.replace('      if (isAgent && !isGate && !isDispatcher(o)) {',
              '      if (false) {', 1)
"
"token guard fails OPEN when the token file is unreadable|src/lib/require-token.js|
i = s.index('} catch (e) {')
j = s.index('return false;', i)
s = s[:j] + 'return true;' + s[j + len('return false;'):]
"
"staleness no longer checked on local dispatch|src/lib/dispatch.js|
s = s.replace('    const options = { source, freshness };', '    const options = { source };', 1)
"
"staleness no longer checked on remote dispatch|src/lib/dispatch.js|
s = s.replace(\"      if (isStale(freshness, id)) return '';\n\n      const remote\", '      const remote', 1)
s = s.replace(\"      if (isStale(freshness, id)) return '';\n      if (back\", '      if (back', 1)
"
"self-dispatch guard removed (an agent can wake itself)|src/lib/identity.js|
s = s.replace(\"      const candidates = trigger.ids.filter((id) => id !== senderId);\",
              '      const candidates = trigger.ids;', 1)
"
"sidecar stops normalising the sender (an agent gets its own messages)|src/lib/sidecar-core.js|
s = s.replace('const senderId = identity.normalizeAgentId(sender);', 'const senderId = sender;', 1)
"
"sidecar stops taking a baseline (a restart replays the whole backlog)|src/lib/sidecar.js|
s = s.replace('      if (bootstrapping) continue;', '      // baseline removed', 1)
"
"sidecar stops checking whether the window is busy|src/lib/sidecar.js|
s = s.replace(\"    return { busy: core.isBusy(screen, pattern), source: 'screen', recordedAt: null };\",
              \"    return { busy: false, source: 'screen', recordedAt: null };\", 1)
"
"an expired direct message is no longer reported back|src/lib/sidecar.js|
i = s.index('    for (const item of expired) {')
j = s.index('    return expired;', i)
seg = s[i:j]
seg2 = seg.replace(\"      this._queueAcksFor(item, 'expired');\\n\", '', 1)
assert seg != seg2
s = s[:i] + seg2 + s[j:]
"
"two windows claiming one identity is silently guessed|src/lib/sidecar-core.js|
s = s.replace('if (claimed.length > 1) {', 'if (false) {', 1)
s = s.replace('const claimed = windows.filter((w) => w.identity === identityName);', 'const claimed = windows.filter((w) => w.identity === identityName).slice(0, 1);', 1)
"
"tmux accepts a mangled pane line instead of refusing it|adapters/terminal/tmux.js|
i = s.index('  if (parts.length < 3 || !REF_RE.test(parts[0])) {')
j = s.index('  }', s.index('  );', i)) + len('  }')
s = s[:i] + s[j:]
"
"an undeliverable receipt is dropped instead of retried|src/lib/sidecar.js|
old = \"    this.state.acks.push({ dmId, agent, status, queuedAt: new Date(this.now()).toISOString() });\"
assert old in s
s = s.replace(old, '    this.client.ack(agent, dmId, status).catch(() => {}); return;', 1)
"
"mention collisions no longer refused at startup|src/config.js|
i = s.index('      for (const owner of owners) {', s.index('// Every name a human might type'))
j = s.index('      owners.push(', i)
s = s[:i] + s[j:]
"
)

if [ "${1:-}" = "--list" ]; then
  printf 'mutations (%d):\n' "${#MUTATIONS[@]}"
  for m in "${MUTATIONS[@]}"; do printf '  - %s\n' "${m%%|*}"; done
  exit 0
fi

# --self-test: point the "make it fail once" rule at this script.
#
# A mutation checker that cannot fail is exactly the thing it exists to catch. These
# probes drive the real run_suite/healthy functions — not copies of them — against test
# files whose outcome is known in advance.
if [ "${1:-}" = "--self-test" ]; then
  fails=0
  probe() {   # probe <name> <expect-healthy:yes|no> <heredoc body written to test file>
    local name="$1" expect="$2"
    export WORK="$(mktemp -d)"
    mkdir -p "$WORK/test"
    : > "$WORK/test/clean-caller-env.js"
    cat > "$WORK/test/probe.test.js"
    local out; out="$(SUITE_TIMEOUT_S=20 run_suite)"
    local got=no
    healthy "$out" && got=yes
    if [ "$got" = "$expect" ]; then
      printf '  ok       %-42s (%s)\n' "$name" "$out"
    else
      printf '  BROKEN   %-42s expected healthy=%s got=%s (%s)\n' "$name" "$expect" "$got" "$out"
      fails=$((fails + 1))
    fi
    rm -rf "$WORK"
  }

  echo "self-test: does this checker actually notice things?"
  probe "a clean suite reads as green" yes <<'PROBE'
const test = require('node:test');
test('fine', () => {});
PROBE

  # fail 0 / cancelled 1 — the shape that used to read as healthy.
  probe "a cancelled test is NOT green" no <<'PROBE'
const test = require('node:test');
test('never resolves', () => new Promise(() => {}));
test('fine', () => {});
PROBE

  # The runner never exits: nothing failed, nothing was cancelled, it just never ends.
  probe "a suite that never finishes is NOT green" no <<'PROBE'
const test = require('node:test');
setInterval(() => {}, 1000);          // a live handle nobody cleans up
test('fine', () => {});
PROBE

  # A mutation snippet that fails for ANY reason must announce itself. A crashing snippet
  # leaves the source untouched, and an untouched source always passes.
  export WORK="$(mktemp -d)"; mkdir -p "$WORK/src"
  echo "const a = 1;" > "$WORK/src/x.js"
  MUT_FILE="src/x.js" MUT_SNIPPET="raise RuntimeError('snippet is broken')" python3 - <<'PY3' >/dev/null 2>&1
import io, os, sys
p = os.path.join(os.environ['WORK'], os.environ['MUT_FILE'])
s = io.open(p, encoding='utf-8').read()
before = s
exec(os.environ['MUT_SNIPPET'])
if s == before:
    sys.exit(3)
io.open(p, 'w', encoding='utf-8').write(s)
PY3
  if [ $? -ne 0 ]; then
    printf '  ok       %-42s (non-zero exit)\n' "a crashing mutation is not a survivor"
  else
    printf '  BROKEN   %-42s a broken snippet reported success\n' "a crashing mutation is not a survivor"
    fails=$((fails + 1))
  fi
  rm -rf "$WORK"

  # A mutation whose pattern has drifted must announce itself, not pass silently.
  export WORK="$(mktemp -d)"; mkdir -p "$WORK/src"
  echo "const a = 1;" > "$WORK/src/x.js"
  MUT_FILE="src/x.js" MUT_SNIPPET="s = s.replace('this text is not in the file', 'y', 1)" python3 - <<'PY2' >/dev/null 2>&1
import io, os, sys
p = os.path.join(os.environ['WORK'], os.environ['MUT_FILE'])
s = io.open(p, encoding='utf-8').read()
before = s
exec(os.environ['MUT_SNIPPET'])
if s == before:
    sys.exit(3)
io.open(p, 'w', encoding='utf-8').write(s)
PY2
  if [ $? -eq 3 ]; then
    printf '  ok       %-42s (exit 3)\n' "a drifted mutation reports itself"
  else
    printf '  BROKEN   %-42s a stale pattern passed silently\n' "a drifted mutation reports itself"
    fails=$((fails + 1))
  fi
  rm -rf "$WORK"

  echo ""
  if [ "$fails" -gt 0 ]; then
    echo "$fails self-test(s) BROKEN — this checker cannot be trusted until they pass."
    exit 1
  fi
  echo "self-test passed: the checker notices failure, cancellation, hanging, and its own drift."
  exit 0
fi

WORK_ROOT="$(mktemp -d)"
WORK_ROOT="$(cd "$WORK_ROOT" && pwd -P)"
export WORK="$WORK_ROOT/repo"   # exported: the mutation snippets read it
git clone --quiet --no-hardlinks "$ROOT" "$WORK"
trap 'rm -rf "$WORK_ROOT"' EXIT
cp -R src test scripts adapters "$WORK"/   # overlay uncommitted candidate code and test anchors
ln -s "$ROOT/node_modules" "$WORK/node_modules"
ln -s "$ROOT/desktop/node_modules" "$WORK/desktop/node_modules"

restore() { cp -R "$ROOT/src" "$ROOT/adapters" "$WORK"/; }

echo "baseline (must be fail=0 cancelled=0, and must finish):"
BASE="$(run_suite)"
echo "  $BASE"
if ! healthy "$BASE"; then
  grep -E -A20 -B2 '^✖ ' "$WORK/.suite-out" | tail -80
  echo "the suite is not green before mutating — fix that first."
  echo "(a cancelled test or a run that never finishes counts as not green: every mutation"
  echo " after this point would be measured against a suite that was already broken)"
  exit 2
fi

survivors=0
echo ""
for entry in "${MUTATIONS[@]}"; do
  name="${entry%%|*}"; rest="${entry#*|}"
  file="${rest%%|*}"; snippet="${rest#*|}"

  MUT_FILE="$file" MUT_SNIPPET="$snippet" python3 - <<'PY' >/dev/null 2>&1
import io, os, sys
p = os.path.join(os.environ['WORK'], os.environ['MUT_FILE'])
s = io.open(p, encoding='utf-8').read()
before = s
exec(os.environ['MUT_SNIPPET'])
if s == before:
    sys.exit(3)          # the snippet no longer matches the source
io.open(p, 'w', encoding='utf-8').write(s)
PY
  rc=$?
  # ANY non-zero exit means the mutation did not land: 3 is the deliberate "pattern no
  # longer matches", and anything else is the snippet itself failing. Both leave the source
  # unchanged, so running the suite afterwards measures nothing and reports SURVIVED — a
  # green rule looking like an unguarded one, which sends someone off to write a test that
  # already exists.
  #
  # Found the honest way: a function was renamed, a mutation kept the old name, its internal
  # assertion threw with status 1, and this script called it a survivor.
  if [ $rc -ne 0 ]; then
    echo "  SKIPPED  $name"
    echo "           (the mutation did not apply — exit $rc. Update it, or this check is lying.)"
    survivors=$((survivors + 1))
    restore
    continue
  fi

  result="$(run_suite)"
  if healthy "$result"; then
    echo "  SURVIVED $name"
    echo "           $result  <-- nothing failed. This rule is unguarded."
    survivors=$((survivors + 1))
  else
    echo "  killed   $name  ($result)"
  fi
  restore
done

echo ""
if [ "$survivors" -gt 0 ]; then
  echo "$survivors mutation(s) survived — every one is a rule with no test holding it down."
  exit 1
fi
echo "all ${#MUTATIONS[@]} mutations killed. The gates are load-bearing."
