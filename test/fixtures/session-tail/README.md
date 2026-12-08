# Session-tail recordings

`recorded/` is the canonical fixture set. It is reduced from real local CLI runs by `record-session-tail.js`; the tests compare reader output with captured provider request messages, not hand-written expected transcripts. Each case also has `recorded/inputs/`, the session file snapshot from before that case's probe prompt. The input snapshot is what proves endpoint selection; the completed probe session is not used as a substitute for it.

## Source runs

- Pi `0.87.0`: the real `/opt/homebrew/bin/pi` CLI in RPC mode, with temporary `HOME`, `PI_CODING_AGENT_DIR`, `TMPDIR`, a localhost fake upstream, and a fake `ANTHROPIC_API_KEY`.
- Claude Code `2.1.304`: the real `/opt/homebrew/bin/claude` CLI, with temporary `HOME`, `CLAUDE_CONFIG_DIR`, `TMPDIR`, a localhost fake upstream, a Stop hook, and a second invocation using `--resume`.
- `record-session-tail-runtime.js` creates the controlled `input.txt`, starts `fake-upstream.js` on `127.0.0.1`, runs both real CLIs, and writes only under the requested evidence directory. It records Pi `custom_message` rows (`wake-context` and `mousecrew-background`) plus `context_edit`, Claude `system/stop_hook_summary` rows, and three real ToolSearch → deferred-tool call round trips.
- The child processes receive a minimal environment equivalent to `env -i`; no login files, real provider token, or real upstream are involved. The fake key is only `mou259-fake-key`.

Run the controlled shell-shaped recording from the repository root with:

```sh
OUT="$(mktemp -d /tmp/mou259-runtime.XXXXXX)"
mkdir -p "$OUT/home" "$OUT/tmp"
env -i HOME="$OUT/home" TMPDIR="$OUT/tmp" \
  PATH=/opt/homebrew/bin:/usr/bin:/bin:/opt/homebrew/sbin:/usr/sbin:/sbin \
  LANG=C.UTF-8 /opt/homebrew/bin/node \
  test/fixtures/session-tail/record-session-tail-runtime.js \
  --output "$OUT" \
  --recorded-output test/fixtures/session-tail/recorded
```

The output contains the isolated session files, fake-upstream request log, a generated source manifest, and `runtime-summary.json`. The summary reports versions, row-type/subtype counts, reader result, and read/write/read round-trip matches; it does not print private session text. Pi's round trip reopens the forged file with the installed Pi package and compares native projected messages. The Claude run generates fresh UUIDs, records all 23 cases through the real CLI, discovers request numbers from the current run, and passes the source manifest to the same reducer used for `recorded/`. The controlled seeds include a queued user/assistant pair physically written after `last-prompt`, and an interrupted-user shape with a persisted `model=<synthetic>` assistant row; both are resumed by the real CLI against the fake upstream. The reducer copies the required rows and complete `messages` snapshots, preserves `timestamp` and `last-prompt` endpoint fields in `recorded/inputs/`, then normalizes user-home and temporary paths to fixture paths. It never reads a real daily session as an audit input.

The controlled Claude run also creates the writer-produced preserved-segment cases, invokes real `/compact`, records parallel tools through the localhost fake upstream, and uses a real Stop hook that emits a `systemMessage` recorded as `system/stop_hook_summary`. The queued-after-last-prompt case ends its controlled input with a `cost-state` row, then resumes it with the real CLI so endpoint selection is checked against the emitted provider request. The parallel cases always emit calls A then B; an immediate `Read` and delayed `Bash` produce both A→B and B→A result orderings. For each ordering, the harness reads the source, writes a new session, resumes it with real `claude --resume`, and requires its two calls and two results to equal the native resume request. The deferred-tool cases make real Claude execute ToolSearch and the loaded tools: one retains one record, one puts an unretained search before an 88,000-byte filler and retains two later records, and one repeats the same search after the filler while its only record remains before the retained cut. All three compare the native and writer-produced resume exchanges block for block and require zero removed-reference placeholders. `s6-compact` is source-only because `/compact` itself has no provider request; its resumed companion is recorded separately as `s6b-resume-after-selfcompact`.

## Cases and comparison rules

- Pi cases are `direct`, `compaction`, and `branch`; the branch case keeps the active `/tree` branch and its matching fake-upstream request.
- Claude cases are the 23 cases listed in `recorded/recordings.json`, including abandoned branches, a descendant written after `last-prompt`, a persisted synthetic interruption row, full compaction boundaries, preserved segments, both physical parallel-result orders, the real Stop hook recording, and the three deferred-tool round trips.
- `s6-compact` is `sourceOnly`: Claude's `/compact` run has no provider request. `s6b-resume-after-selfcompact` is the real resumed request for that state.
- `recorded/recordings.json` stores the CLI versions, request number/path, complete provider `messages`, the matching pre-probe `input`, and the probe marker. Claude's manifest also records how many trailing assistant rows belong to the probe response; split thinking/text responses therefore do not become expected history.
- Test normalization removes provider system-reminder/summary wrappers, ignores the synthetic text after a `MARK-probe-*` marker, and drops only `No response requested.` messages that were generated by the current resume and were not already persisted in that case's input file. Persisted synthetic assistant rows remain message separators. It also merges split assistant rows by `message.id` and adjacent user rows that are not separated by a retained assistant. It does not rewrite the retained session payloads or IDs.

The focused regression is:

```sh
node --test test/session-tail.test.js
```
