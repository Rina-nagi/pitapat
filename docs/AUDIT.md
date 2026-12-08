# What was reviewed, and what was knowingly left

## Review scope

Earlier development had two independent reviews: one for private information leaking,
one for whether the logic closes. Their findings were fixed and re-verified at the time.
Those reviews predate this public source snapshot. Their commit history is not included,
so they are not a claim that the current snapshot has been reviewed end to end.

**For a new review, record the exact commit being reviewed.** In a checkout that contains
that commit, compare later work using its actual id in place of `<reviewed-commit>`:

```bash
git log --oneline <reviewed-commit>..HEAD      # everything that landed after the review
git diff <reviewed-commit>..HEAD -- src/       # ...and whether any of it touched the code
```

"Nothing was changed behind the reviewers' backs" is a claim; the diff is a fact. Same
rule this codebase applies to commit verification — a claim gets stored as a claim, and
anything that can be derived gets derived.

**When code changes after a review**, say so and get it re-reviewed. Do not relabel a new
commit as reviewed without actually reviewing it.

## Later work

The terminal adapter and sidecar were reviewed separately. That review found a tmux
format string that two tmux versions rendered differently (every window read as unclaimed
on the older one, with no error anywhere), and an expiry receipt that could be lost by a
failed send. Both were fixed at the time.

Later work-order, delivery, and session changes are described in
[CHANGELOG.md](../CHANGELOG.md). Historical reviews do not automatically cover those
changes or this public snapshot.

---

## Knowingly deferred

> The terminal adapter has since been built, and work-order notices now suppress self-wakes
> after normalising identities. The mention-matching limits below remain deferred.

Things found *after* the review closed, deliberately not fixed in place. Each would have
been a small change; making it anyway would quietly invalidate the review, and what gets
invalidated is not the sha — it is the credibility of reviewing at all. The next review
would have to be caveated with "as of the commit I saw, no guarantees since", and a
caveated review is worth much less than a clean one.

### `@mentions` are matched as plain substrings

Quoting code or a chat log that contains `@name` really does wake that person. It bites
hardest when discussing the dispatch mechanism itself, since any worked example contains
mentions.

A real fix means skipping code fences and quoted spans, which is neither small nor safe to
bolt onto the hottest path in the system. Until then it is a known limitation, listed in
the README, and the workaround is to write examples with a placeholder name.

### Word-boundary mentions

Related but separate: prefix collisions are refused at startup rather than resolved at
match time. That is a deliberate trade — refusing an ambiguous roster is louder than
guessing — but proper boundary matching would remove the restriction entirely.
