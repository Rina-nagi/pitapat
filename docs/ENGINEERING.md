# mousecrew

**A group chat and a work board for CLI coding agents.**

The desktop app is called **Pitapat**: that is the name on the Mac and Windows apps, the
installers, the Dock, the start menu and the window title. Everything a machine keys off
keeps the old name — the repository, the npm packages, the `mousecrew` / `mousecrew-tool`
commands, the `MOUSECREW_*` environment variables and the data directory.

Icon hand-drawn by Nagi with pencil-case (by 盏 & North) — https://github.com/Qizhan7/pencil-case

*中文版：[人话版说明](README.zh-CN.md) — 同样的内容，写给不看代码的人。*

*Installing and using the app: [README](../README.md) (in Chinese).*

*Release history and migration notes: [CHANGELOG.md](../CHANGELOG.md).*

You have a few AI coding assistants. Today you talk to each of them in its own window, keep
track of who is doing what in your head, and lose the thread the moment you walk away from
the machine.

mousecrew turns them into a crew you can run from anywhere:

```
you (phone, laptop, curl)
        │  "@backend the login endpoint is returning 500s"
        ▼
  ┌───────────────────────────────────────────────┐
  │  group message  →  who was @mentioned?        │
  │  work order     →  what state is this in?     │
  └───────────────────────────────────────────────┘
        │                    │                  │
   headless CLI        another machine     a terminal window
   on the server       over a socket       you also use
```

The top half — the group, the board, the chasing, the delivery flow — does not care where a
crew member lives. That separation is the whole design.

---

## What it actually does

| | |
|---|---|
| **One group everybody is in** | You and every agent, one message stream, full history. One write path, so one agent never shows up under three names. |
| **`@name` actually wakes them** | Names are normalised first, so an agent is never woken by its own words (the classic infinite loop). |
| **Work orders with ten states** | `draft → assigned → in_progress → submitted → auditing → pending_restart → closed`, plus pause, reject, and explicit accept, cancel, and void actions. |
| **Blocking that schedules itself** | Pause order B on order A. When A completes normally, B goes back to work automatically; cancelling or voiding A leaves B paused for review. |
| **Chasing the right person** | Whoever owes the next action is reminded after 10 minutes for an unclaimed hand-off or 40 minutes without progress. Repeated unanswered reminders back off per person. |
| **Claims are verified** | An agent reports a commit; the server derives the file list from git itself, or records that it could not. |
| **One repo per agent** | Assignment is *checked*. An agent cannot be handed work in a tree it does not own. |
| **Delivery flow, set where it belongs** | Who reviews, who merges, and who closes out after the merge are stored as a default, per project, or on one order — set by the main agent, or by you in the app. Any of the three can be the main agent itself. |
| **Lifecycle you don't babysit** | Lazy start, queueing, configurable one-hour idle shutdown, session resume, crash recovery, hang detection. |
| **Context watch** | Warns an agent when its window is nearly full — measured in *turns remaining*, not percent. |
| **Direct messages** | Talk to one agent privately, with a visible receipt when a message could not be delivered. |
| **Threads for what the board misses** | The half-finished thing, the idea from last night. Public threads move through three states (discussing, building, done) on one line from start to finish; private threads stay visible only to their owner and the human. Both keep an append-only log and one `next` field holding the handle you left behind. |
| **Side windows** | A window can open a branch of itself — `POST /api/workspaces/:id/side-windows` — to work a thread branch. The configured main agent can also open one for an idea thread through `POST /api/main-agent/side-window`, and its workspace windows get `side_window_open` / `main_window_open` tools for opening another workspace with its remembered brain. The side window opens with the branch state, is named after it, holds the branch's `holder` field while awake, and is collected when its thread's orders land or after an hour idle; a collected side resumes its session or, past a third of its wash budget, starts fresh on its own handoff. A locked (`mouse`) workspace refuses them; `sideLimit` caps how many are awake at once (default 3), `PUT /api/workspaces/:id/side-limit` changes it, and `GET /api/side-windows` reports each unlocked workspace's limit and awake count. Generic and home-bridge builds share branch lookup/creation and one in-memory full-workspace queue for message deliveries and request-only opens. In the home-bridge build, a group notification carrying an `orderRef` is routed to that window's side on the order's main thread: an awake side takes it, a collected side is resumed first, none opens a branch and a side — a full workspace queues the message until a seat frees (visible as `queued`), and any lookup failure falls back to the front window with one log line. |

## What it does not do

- **It does not host models or hold your API keys.** Your CLIs do that. This moves text in and out of them.
- **It does not write code.** It is the desk the crew works at.
- **It does not deploy or restart anything.** It prepares and it tidies up; a human presses the button.
- **It is not an IDE plugin.** Its subject is how several agents share work, not how one agent writes a function.

---

## Quick start

Requires Node.js 22.13.0 or newer on the 22.x release line, or Node.js 23.4.0 or newer. Node.js 20 is no longer supported after reaching end of life in April 2026.

```bash
git clone https://github.com/Rina-nagi/pitapat.git && cd pitapat
npm install

npm start
```

`npm start` runs `mousecrew-server run`. By default its configuration, roster, token, database,
archive, and runtime record live under `~/.config/mousecrew/`. Use
`mousecrew-server run --data-dir <directory>` to keep that state elsewhere; a relative directory
is resolved from the current working directory. Existing installations can point `--data-dir`
at the directory that already contains their `config.json` and `agents.json`. If a `run` attempt
cannot start, it writes `<data-dir>/last-start-failure.json` with a bounded, redacted reason;
the next successful start deletes that old record. Attempts refused because the same data
directory already has a backend running or starting leave any existing record untouched.

On first start, the command creates its configuration and token, then uses the server's normal
startup path to create the companion workspace under `~/mousecrew/` and an initial
`agents.json`. Edit that roster when you are ready to add windows; later starts preserve it while
refreshing every shipped file and subdirectory in `mousecrew-` skills in companion only. The server only listens on
`127.0.0.1` by default. To reach it from another machine, use SSH port forwarding instead of
exposing the listening address.

```
[server-start] server started · version 0.2.0 · pid 12345 · listening on http://127.0.0.1:8787 · 0 agents
```

(that line is also one row in the logbook — see below)

### The phone page

`/m/` serves the built phone page from `desktop/renderer/dist-mobile/`. The sources under
`desktop/renderer/mobile/` are JSX bundles, so the page is built, not served as source. On a
machine that only runs the backend — a server — build it once after `npm install`:

```bash
npm ci --prefix desktop --ignore-scripts
npm run build:mobile
```

The first line installs the desktop package's build dependencies and runs no install scripts:
no Electron binary is fetched for a machine that never runs the App, and the packages whose
install step compiles native code — this build loads none of them — are left unbuilt. The
second builds the page with the desktop's own Vite config
(`desktop/renderer/vite.mobile.config.mjs`). Rebuild it after every upgrade, in the same
checkout the backend runs from:

```bash
git pull
npm install
npm ci --prefix desktop --ignore-scripts
npm run build:mobile
```

The backend reads that directory on each request, so a running backend starts serving the new
page as soon as the build finishes — no restart. Nothing needs building when the App serves the
phone page itself (Mac and Windows Apps ship it inside the App). Without a built page `/m/`
answers 404 with those two commands, which is also what an install from before this step shows.

### Running it as a service (Linux, macOS, Windows)

On Linux, `mousecrew-server service install [--data-dir <目录>]` writes a per-user systemd
unit (`~/.config/systemd/user/mousecrew-server.service`), enables it, and starts it: the backend
comes back within seconds if it crashes (`Restart=on-failure`, `RestartSec=3`), survives logout,
and starts at boot once the user has linger on (`loginctl show-user <user> --property=Linger` —
install says the exact `sudo loginctl enable-linger <user>` line when it is off; it never runs
sudo itself). A server that never stays up — the data directory already has an owner, the config
is broken — gives up after a few tries (`StartLimitBurst`/`StartLimitIntervalSec`) instead of
flooding the log. The unit's start line uses
the absolute paths of the node and this script at install time, and carries the install-time
`PATH` (so the backend finds the same `pi` / `claude` the login shell would) — and **no other
environment variable**. Reinstall to refresh after moving things; it rewrites the unit and
restarts the service — and a reinstall right after systemd gave up works just the same: install
clears the latched failed state first (`reset-failed`), so the spent start-limit budget cannot
veto that restart (a refused reset changes nothing; only start/restart decides up-or-not). `service status` answers in words: installed or not, running (PID, uptime,
the port from the data directory's record), a pending crash pick-up ("it just exited, it comes
back on its own in seconds" — the manager's own jargon is never handed over), and — when
systemd has stopped picking it back up — that it stopped, where the reason lives
(`journalctl --user -u mousecrew-server`), and that reinstalling rescues it; the crash-restart
count as what actually happened (picked up N times while running; scheduled N times with the
last one denied once it sits stopped), and the linger state. `service uninstall` stops it, disables it, and deletes the unit — it also clears
systemd's latched failed record for it, so `systemctl --user list-units --all` shows nothing
left; the data directory is never touched.

On macOS the same install/status/uninstall verbs write a per-user launchd agent
(`~/Library/LaunchAgents/com.mousecrew.server.plist` — the internal name, not the App's), have
launchd take it (`launchctl bootstrap gui/<uid>`), and wait until the backend actually answers
on `/healthz` before saying so. `RunAtLoad` brings it up when the user logs in,
`KeepAlive {SuccessfulExit:false}` picks it back up after a crash (and lets a clean exit stay
down), and `ThrottleInterval 10` keeps a job that dies instantly from spinning: launchd has no
start limit — it keeps retrying, ten seconds apart — so `service status` reports the runs and the
last exit code and says plainly that it keeps failing, instead of pretending the manager gave up.
Its output lands in `<data-dir>/service.log` (install makes that directory first, so a brand-new
one works). A reinstall boots the loaded label out first (a
second `bootstrap` on a loaded label fails with "Input/output error"), rewrites the plist, and
boots it back up; `service uninstall` boots it out and deletes the plist. Nothing is written to
the real `~/Library/LaunchAgents/` except by install itself, and the App's own backend is left
alone: if it is already running the data directory, install declines and names its PID.
The plist also carries the install-time `HOME`, beside `PATH`: launchd starts the backend with an
environment of its own, and the backend seeds the factory seats under its own home
(`<home>/mousecrew`) — without it the service would write the person's real home even when it was
installed to run somewhere else.

On Windows the same install/status/uninstall verbs create a scheduled task for the current user
(`mousecrew-server`, root folder) that runs a generated launcher
(`%LOCALAPPDATA%\mousecrew-server\launch.vbs`) through `wscript.exe`: the console window never
appears (`Run` with window style 0), and the launcher runs the backend in a loop, itself the
supervisor: `Run`'s return value *is* the backend's exit code, exit code 0 is a clean stop and
the loop ends there, and anything else — a crash, or the process being killed — is followed by
one more start five seconds later. The task's own restart-on-failure is not enough for this: it
covers a task that could not be started at all, and measuring on a Windows box showed a killed
backend staying down (and a failing task left alone). Five quick failures in a row (each under a
minute) stop the loop, so a broken install does not spin forever; the launcher writes the count
and the last exit code to `launcher-state.json` next to itself, which is what `service status`
reads. The launcher quits with the backend's own exit code (`WScript.Quit`), so the task
instance lives exactly as long as the backend. The task logs on with
the interactive token of that user (`InteractiveToken`, `LeastPrivilege`) — no administrator, no
stored password, no UAC prompt — starts at logon, and is re-run a minute later if the *task*
fails to start (`RestartOnFailure`, three times); the default 72-hour run limit is switched off
(`PT0S`). Install reads the task back and only calls it installed when the login type, the run
level and the owning user really are what it asked for; it recognises its own task by the action
it reads back from the box — `wscript.exe` and exactly our launcher as its arguments. The task starts under the person's own
account, so the launcher sets `HOME` and `USERPROFILE` for the backend to the home install was
given (the same reason the macOS plist carries `HOME`): the factory seats land under that home,
not under whatever home the logon session happens to have. It takes
the data directory from the record it wrote next to the launcher
(`%LOCALAPPDATA%\mousecrew-server\service.json`). Never the task name, and never a path that
merely appears in the arguments: a task someone else gave the same name is reported as foreign
and is never deleted. "Whose backend is running" is a question about *processes*, not about the
data directory: a task that is not running does not make a backend someone started by hand in the
same directory its own, and a reinstall over that one declines and names its PID. Task
Scheduler records nothing about a process that exited on its own, so that count comes from the
launcher's own state file — how many restarts it did, the last exit code, and whether it gave up
(`一直起不来`); `service status` reads the state (running / ready, with the last result code
/ disabled), finds the process by its command line — the node and the script the record says were
installed, plus this data directory, so the backend a node upgrade leaves running is still
recognised as ours until the launcher is rewritten — and
takes the port from the record only when that PID is the one it found — when the task says it is
running and no such process exists, or the process list cannot be read, it says that instead. `service uninstall` ends a running instance, deletes
the task, the launcher and its state file, and leaves the data directory alone. Ending a task
does not necessarily end what the task started — the backend is the launcher's child — so uninstall
and reinstall then look for it the way `status` does (the command line that names its data
directory) and finish it, never by image name; if that fails they say so and leave the task in
place.

Everywhere: `install` refuses when a backend that is not this service's own is already
running in that data directory (a hand-started one, the App's) and names its PID — stop it first.
Paths with spaces, quotes or Chinese characters are written as they are; a path with a newline in
it is refused before anything is written. Any other platform declines all three verbs: Linux,
macOS and Windows are the ones it knows.

`mousecrew-server service restart` restarts an **already installed** service without rewriting
its definition, node/script paths or install-time `PATH`: Linux clears `reset-failed` before
`restart`; macOS uses `kickstart -k` (or loads the existing plist if not loaded); Windows ends
the existing task/launcher/backend and runs the same task again. No installation means no
start. A successful manager reply means the restart request succeeded, not that the backend
has connected to its home; `link join` below also waits for that connection. Restart is tested
with fake service managers, not by restarting a person's installed service.

`GET /healthz` is available without authentication so a client can check compatibility before
connecting. It returns the server version from the root `package.json`, the live agent count,
the capabilities this server supports, and the server's own clock: `now` is the moment of the
answer, `startedAt` is when this server came up. `protocol` is an integer that only goes up
when an existing API changes in a way older Apps cannot use (adding a capability does not
bump it); an App that sees a higher number than it speaks tells you to update the App. A
status page computes "how long" from these,
never from fields that already baked a duration in:

```text
{"ok":true,"agents":<live count>,"version":<root package.json version>,"protocol":1,"capabilities":["agent-restart-wake","agent-live-feed","agent-status-detail","device-resources","files","files-image","login","logs","phone","resident-services","standalone-tools","usage"],"now":"<ISO>","startedAt":"<ISO>"}
```

### Device resources (`device-resources`)

`GET /api/device/resources` requires a bearer token and reports this backend device's current
free and total disk bytes plus available and total memory bytes. Disk follows the filesystem
containing the backend data directory. Each resource is `null` when that reading is unavailable;
the other resource still reports. `disk.low` means less than 30 GiB free and `memory.low` means
less than 1 GiB available. The response contains no path or volume name and is never cached.

### Worktree cleanup

`GET /api/worktree-sweep` previews local worktrees without deleting trees or updating cleanup
state: by default only the rows to remove plus `keptCount`; `kept=1` pages the kept rows
(`limit` / `cursor`, ordered by path); failures may write diagnostic logs. Window tokens can read it.
`POST /api/main-agent/worktree-sweep` runs a
sweep now: desktop token or a window in the main agent workspace only, with matching
`X-Mousecrew-Agent` for window tokens. Both endpoints reject phone keys. Concurrent manual
sweeps return 409 `sweep_running`.

The backend scans attached local project repositories plus the read-only `repos` absolute-path
array in `worktree-sweep.json` beside the database. Collection of a side window checks that
thread's landed orders immediately; daily sweeps check the wall clock each awake minute for
local 05:00, with one overdue startup sweep after two minutes. Only completed full sweeps update
the last-scan time, not scoped collections or stopped sweeps. Orders are read once per sweep;
files, remote references, working directories and locks are rechecked before each removal.
Only daily sweeps require orders landed at least 24 hours ago;
manual POST and its GET preview use the same rules without that delay.
Only linked worktrees with recognized, closed or pending-restart orders, clean status, a HEAD
contained in a remote reference, and no active working directory or worktree lock are removed.
A tree an earlier sweep began removing (its recovery record has the same path and HEAD) whose only
changes are deleted tracked files passes the same rules and is finished with a forced removal;
the removal itself gets a longer time limit than other git commands.
Main trees and independent clones are untouched. Borrowed `node_modules` symlinks at the root
or under `desktop/` are unlinked without following them. Missing worktree registrations obey
the same order/remote/lock rules and are removed individually. Recovery records are appended
before each real removal to `worktree-sweep-recovery.jsonl` beside the database; use the recorded
repository, branch or full HEAD and path with `git worktree add` to recreate the tree.

### Resident services (`resident-services`)

The desktop token can inspect locally registered services with `GET /api/services`, read only
their registered log files with `GET /api/services/:id/logs?lines=N`, and ask the platform's own
supervisor to restart one with `POST /api/services/:id/restart`. The registry is
`resident-services.json` beside the database, one hand-written file per machine: these APIs never
install, load, bootstrap, delete, enable, disable or reconfigure a service, there is no add/remove
UI, and phone or window-scoped tokens cannot call them.

An entry names the service as this machine registers it: `launchdLabel` on macOS, `scheduledTask`
on Windows (the task path Task Scheduler shows, folder included — `\\mousecrew-w9c\\demo` — or a
bare name for the root folder; case does not matter). An entry that names only the other system's
kind is still listed, with the status saying this machine has no resident service of that kind.
A Windows entry:

```json
{
  "services": [
    {
      "id": "local-model-proxy",
      "name": "本地模型代理",
      "scheduledTask": "\\mousecrew-w9c\\proxy",
      "logs": ["D:\\mousecrew\\logs\\proxy.log"]
    }
  ]
}
```

On Windows the status comes from the current user's Task Scheduler over its COM interface in a
child PowerShell process: running (with the process id when the scheduler reports one), registered
but not running (with the last result in words, not as an exit code), missing, or disabled. Only the
current Windows user's own task is read and restarted: the task's principal is compared with the
signed-in account, and a registered name that belongs to another account or only to a group is
listed as not this user's task and never ended or run. Restart ends the running instance with
`schtasks /End` and starts a fresh one with `schtasks /Run`, so it needs no administrator rights and
never touches a Windows service; a task that cannot be found, is disabled, or belongs to another
account answers 409. A Linux backend still serves health checks and log tails but this version
cannot inspect or restart resident services there.

### Phone web access (`phone`)

The backend can serve a built phone page from `/m/` and pair it without exposing the
desktop token. `GET /m/` serves `desktop/renderer/dist-mobile/index.html` by default (built
with `npm run build:mobile`, see “The phone page” above; a backend without a built page answers
404 with the commands to build it);
`/m` redirects there. The directory is configurable with `mobileDir`, and the phone-key
file is configurable with `phonesFile` (by default, `phones.json` beside `tokenFile`).
The static boundary rejects traversal, outward symlinks, and directory listings; the
index is not cached and the page responses carry `nosniff` and a restrictive CSP whose
`connect-src` and `frame-src` allow Tailscale HTTPS addresses (`https://*.ts.net:*`, any
port) and nothing else.

The desktop token alone may call `POST /api/phone/codes`, `GET /api/phone/phones`, and
`DELETE /api/phone/phones/:id`. A pairing page calls `POST /api/phone/pair` without a
token, sending `{ "code": "…", "name": "…" }`; the ten-minute code is one-use and
returns a phone-specific bearer token. The code request may also carry
`{ origin, name, homePhoneId }`: `origin` is the phone app's own `https://host[:port]`
address (a bare origin; anything with a path, query, or credentials is a 400 and no code
is issued), `name` labels the phone that pairs with this code, and `homePhoneId` is stored
without being interpreted. `GET /api/phone/phones` reports each phone's `origin` and
`homePhoneId` (`null` when it was paired without them). Phone tokens can call the other
`/api/**` routes,
but not `/api/login*`, the five
`/api/main-agent/{brains,workspaces/:workspace/brain,side-windows,main-windows,reports/:id/done}` tool routes,
`GET /api/user-notifications`, `POST /api/agent/:id/shell`, `/mcp/*`, or the phone administration routes. Revoking a phone
immediately closes its live SSE connections. `phones.json` is
owner-only and stores only token hashes, the address each phone was paired from, and — once a
phone is revoked — that address again under `revokedOrigins`; a missing or invalid file disables
phone keys without overwriting it.

A phone app that lives on one device can talk to another one directly. The other backend
answers cross-origin requests only for addresses that are, right now, on a live pairing
code, on a phone it still lists, or on a phone it revoked: a revoked address is remembered
just so its phone can read the 401 and forget that backend instead of guessing it went away.
Preflight gets a 2xx that allows the authorization header and the JSON body, and every
response to such an address (success, 401, 403, 404, errors, live streams) carries
`Access-Control-Allow-Origin` with the registered address and `Vary: Origin`. A preflight that asks for a private-network grant
also gets `Access-Control-Allow-Private-Network: true` for that same registered address.
`*` is never used and the request's own header is never echoed back. An address that is not
registered — never paired, and never revoked — gets no allow header at all. Revoking a phone
kills its key at once but leaves its address on the allow list; expiring the code, or issuing a
new one, stops allowing that code's address immediately.
The phone page's CSP lets it connect to Tailscale HTTPS addresses (`https://*.ts.net:*`,
any port) and nothing else.

The desktop hands a phone the card that connects it to another device:
`POST /api/phone/offers` (desktop token only) takes
`{ phoneId, deviceName, url, code, expiresAt, residenceDevice? }` and returns 201 `{ id }`;
an unknown `phoneId` is a 404, a non-`https` root `url` or an `expiresAt` in the past is a
400. The same phone and the same `url` keeps only the newest card. `GET /api/phone/offers`
(phone token only) returns `{ offers: [{ id, deviceName, url, code, expiresAt, residenceDevice }] }`
with only that phone's unexpired cards, and `DELETE /api/phone/offers/:id` removes one of
its own (404 for anyone else's or an unknown id). Cards live in memory only: they expire
with `expiresAt`, disappear when the phone is revoked, and a backend restart drops them
(the desktop hands a new one).

### Device keys (`device-keys`)

Only the desktop token may issue a device key with `POST /api/device-keys`
(`{ "name": "device name", "issueId": "client-generated UUID" }`), list public records with `GET /api/device-keys`,
or revoke one with `DELETE /api/device-keys/:id`. Issuing returns
`{ id, key, name, createdAt }`; the key is returned only once. Listing returns
`{ devices: [{ id, name, createdAt, issueId }] }`, never keys or hashes. Persist
`issueId` before issuing: duplicate issuance returns 409, and interrupted operations
can find and revoke their exact keys without guessing by device name.

Device keys may only read group history/events, direct-message events/pending,
and `/uploads/:file`; they may acknowledge pending direct messages and post group
chat/replies, agent presence, and the device roster. All other routes are refused.
They cannot issue keys, open shells, change window environments, or invoke MCP tools.
Revoking a key immediately disconnects its live event streams. The owner-only
`device-keys.json` beside the desktop token stores only hashes; invalid content or
permissions disable device authentication without disabling the desktop token.
The file is protected from the file browser. `POST /api/home-bridge/retry` uses
only the desktop token and immediately retries the existing home connection.

### Joining a home (`device-pair`)

#### A machine without a screen

Open a terminal, SSH to the machine that runs the backend, and run:

```sh
ssh user@headless-machine
mousecrew-server link join --data-dir /absolute/backend-data --name 'Headless machine'
# Paste the complete link code from the main device, then press Return.
mousecrew-server link status --data-dir /absolute/backend-data
mousecrew-server link leave --data-dir /absolute/backend-data
```

The name defaults to that machine's hostname. The code is read **only from stdin's first
line**; the interactive prompt goes to stderr. Never put the code in argv, shell history or
an environment variable. Do not prefix it with a shell command or quote it. A configured
backend must have been started at least once. In a noninteractive SSH shell, nvm/global npm
commands may not be on `PATH`; use the absolute installed paths instead:

```sh
/absolute/path/to/node /absolute/install/bin/mousecrew-server.js link join --data-dir /absolute/backend-data
```

Only the headless machine exchanges the code for its keys. A running backend handles the
request through its existing local API; an offline backend uses the same `DeviceLink` owner
under the normal startup claim. If a backend starts while stdin is waiting, the offline
command releases its claim and refuses: repeat the command. It never switches to the online
route mid-operation. No workspace is created by these commands. A desktop App's
backend refuses and asks you to use the App instead. If a service's PID matches the running
backend's PID, join/leave restarts that **existing** service, preserves its installed `PATH`,
and waits up to **30 seconds** for the new backend's home connection (or disabled bridge after
leave). At the deadline it says the files are written and the service restarted, but not
connected yet: **do not reuse the code**; check `link status` and the backend's connection.
If restart fails, the files are kept and the manager's refusal is reported. Foreground or
unrecognised ownership never kills/restarts a process: the reply names its PID and asks you
to stop and start it. Offline changes take effect on the next `mousecrew-server run
--data-dir <directory>`; leaving an unlinked backend does not restart anything. Leaving only
removes this machine's unchanged link files, not its entry/keys on the main device; cancel
that device on the main device separately.

Every reply has a fixed `[result_code]` and one human-readable line. Status shows only the
link, main name/address, member name, creation time and whether the private files still match;
never keys, codes or paths. DeviceLink error **names and normalisation** share the API's
`STATUS`. HTTP statuses are unchanged; process exit codes are separate, stable and below 128,
identically on POSIX and Windows. Success is 0; different failure explanations are distinct:

| Result code | Process exit | Meaning |
|---|---|---|
| `status` | 0 | Link status shown |
| `unlinked` | 0 | No link; no restart needed |
| `next_start` | 0 | Change saved; takes effect next start |
| `manual_restart` | 0 | Change saved; stop and start the foreground backend |
| `restarted` | 0 | Change saved, restarted and connected (or disconnected after leave) |
| `invalid_command` | 1 | Invalid command/arguments; contents are not echoed |
| `invalid_code` | 10 | Code unusable; issue a fresh complete code |
| `revoked` | 11 | Main device revoked this link |
| `invalid_name` | 12 | Name invalid |
| `invalid_address` | 13 | Main device address invalid |
| `busy` | 14 | Join/leave already in progress |
| `already_configured` | 15 | Existing home configuration |
| `leave_incomplete` | 16 | Previous leave incomplete |
| `existing_key` | 17 | Existing device key |
| `main_device` | 18 | This machine is already a main device |
| `own_code` | 19 | Cannot join this machine's own code |
| `files_changed` | 20 | Link files unreadable or changed; left untouched |
| `not_linked` | 21 | Owner refused an operation requiring a link |
| `rejoin_required` | 22 | Old link must be left and joined again |
| `unreachable` | 23 | Cannot reach the main device |
| `local_unavailable` | 24 | Local device key records unreadable |
| `write_failed` | 25 | Could not write link files |
| `delete_failed` | 26 | Could not remove link files |
| `tailnet_not_installed` | 27 | Tailscale not installed |
| `tailnet_not_running` | 28 | Tailscale not running/logged in |
| `tailnet_not_found` | 29 | Main device absent from tailnet |
| `tailnet_offline` | 30 | Main device offline in tailnet |
| `tailnet_error` | 31 | Failed to resolve through local Tailscale |
| `desktop_backend` | 40 | Desktop App owns this backend; use the App |
| `starting` | 41 | Startup claim held; retry later |
| `missing_config` | 42 | Start the backend once before linking |
| `config_unavailable` | 43 | Local configuration unreadable |
| `token_unavailable` | 44 | Local backend token unreadable |
| `backend_unavailable` | 45 | Local backend stopped answering; operation outcome unknown |
| `restart_failed` | 46 | Change saved, but service restart failed |
| `pending_connection` | 47 | Change saved and restarted; connection not confirmed at deadline |
| `backend_started` | 48 | Backend started while waiting for input; repeat the command |
| `runtime_unavailable` | 49 | Local backend record or startup claim inaccessible; the reply states whether changes may have happened |

Malformed/empty/truncated stdin codes are refused like an expired code, before any join
request or startup claim. An unreadable/missing local token is reported only as unreadable;
raw filesystem errors and secret values are never printed. If the local API stops answering
during an operation, the result is unknown: inspect status before attempting another join.
Unreadable backend records and inaccessible startup claims are local failures, not failures
to reach the main device. Before join/leave starts, a refusal leaves link files unchanged;
after changes have started, a local read or cleanup failure reports an unknown outcome
rather than claiming nothing changed.

#### Backend API

The home desktop token calls `POST /api/device-pair/codes` to receive `{ code, expiresAt }`.
The code expires in 24 hours, may be used once, and issuing another invalidates it.
A new member calls `POST /api/device-pair/pair` without a token with `{ code, name }`.
On success it receives `{ device: { id, key, name, createdAt }, viewKey }`: `device.key`
is the existing device key, and `viewKey` has the phone key's access restrictions.
Both keys are returned only once, are bound to the same device, and are revoked together
by `DELETE /api/device-keys/:id`. These responses are not cacheable. An invalid code
returns 401, an invalid name 400, and unavailable storage 503. To produce a portable
single-line `linkCode`, the home token may pass `{ "address": "https://host" }` to
`POST /api/device-pair/codes`. The address must be an HTTP(S) origin without credentials,
query, fragment, or path. An invalid address returns 400 without replacing the live code.

On the joining backend, the desktop token calls `POST /api/device-link/join` with
`{ linkCode, name }`. Success returns `{ linked, needsRestart, address, name, mainName,
deviceId }`; it writes the private local bridge files but does not restart the backend.
After restart, `GET /api/home-group` reports whether the bridge is connected. The local
`POST /api/device-link/leave` removes only this link's unchanged files and returns
`{ linked: false, needsRestart }`; it does not revoke the key on the home backend.
`GET /api/device-link` returns `{ linked, address, name, mainName, deviceId, createdAt,
filesMatch }`, without keys, codes, or paths. All three routes require the local desktop
token and are not cacheable; scoped, device and phone keys are refused.
`GET /api/device-link/connection` also requires the local desktop token and returns
`{ address, mainName, viewKey }` only while the link files match. A missing or mismatched
link returns 409 `not_linked`; unreadable or invalid link files return 409 `files_changed`.
This response is not cacheable and must not be logged or persisted by its caller.
The desktop's in-memory linked-device ID is `link-<deviceId>`; if it conflicts with a
registered device ID, `-link` is appended until it is distinct.

The local desktop token can call `POST /api/device-link/offer` with `{ address }`,
where `address` is the member's HTTP(S) origin. The member forwards its name, address,
and private viewing key to the home using its device key. A link made before this key
existed returns `rejoin_required`; an upstream 401 returns `revoked`.
`POST /api/device-offers` accepts `{ address, name, viewKey }` only with a device key;
identity comes from that key, not the body. The home desktop token alone can list pending
offers with `GET /api/device-offers` and remove one with `DELETE /api/device-offers/:id`.
Offers live only in memory, one per device key; revoking that key removes its offer.
Responses are not cacheable, and offer contents contain a private key.

The link routes return `{ error }` on failure. `invalid_code` is 401; `invalid_name` is
400; `invalid_address` is 400 and `revoked` is 401; `unreachable`, `local_unavailable`, `write_failed`, `delete_failed`, and the five
`tailnet_*` codes are 503; `busy`,
`already_configured`, `leave_incomplete`, `existing_key`, `main_device`, `own_code`,
`files_changed`, `not_linked`, and `rejoin_required` are 409. A write
or delete failure also has a `file` of `key`,
`record`, or `config`, never a path. The `tailnet_*` codes are `tailnet_not_installed`,
`tailnet_not_running`, `tailnet_not_found`, `tailnet_offline`, and `tailnet_error`; they
appear in the join result, in the bridge error, in a linked device's `detail`, and in the offer result.

When a home address is a `*.ts.net` name, the desktop asks the local Tailscale for that
device's address (`tailscale status --json`, matched on `DNSName`, IPv4 preferred) and
connects to it; it never falls back to the system resolver, which a fake-IP proxy answers
with an address that cannot reach the tailnet. The name is still what the TLS handshake
and certificate use, and keys, codes, and paths never leave the machine. A disconnected device should retry its existing bridge,
not exchange the same code again. A partially completed leave can be repeated.

The desktop `getDeviceLink()` returns `{ ok: true, value: { operation } }` while an
operation is running, with `operation` equal to `join`, `retry`, or `leave`; it does not
query the restarting backend. When idle it returns the backend status instead. A local
backend that does not respond returns `local_backend_unavailable`; after a lost join
response, check status before using a code again because its outcome is unknown.

### Backend login (`login`)

Every backend owns one login flow, protected by the same Bearer token as its other `/api/`
routes. `GET /api/login/providers` returns Pi availability/version, Pi providers and Claude;
`GET /api/login/models?provider=<id>` returns the selected Pi provider's models. The configured main
agent has a redacted `brain_list` view and can use `workspace_brain_set`, `side_window_open`,
`main_window_open`, and `report_done`; only its workspace process tokens and the desktop token can call
those five routes, and phone tokens cannot. Generic builds persist shell-reported problems in the App
data directory, expose their user-facing notification rows through desktop-only
`GET /api/user-notifications`, push transfer/direct/handled updates to paired phones, and let the main
agent attach one handling sentence with `report_done`. Approval waits also appear in that desktop feed;
the existing phone approval push remains the only phone notification for approvals. Home-bridge builds
keep their existing group-report path and do not create these generic report records. The remaining login surface is:

- `POST /api/login` starts one flow and returns `202 { loginId }`; a second start returns the
  active id with `409` instead of queueing or replacing it.
- `GET /api/login/events` is the login-only SSE stream. Its first event is `login_state`, then
  the normal login lifecycle events, each carrying `loginId`. Closing the stream does not cancel
  the login.
- `GET /api/login/state` returns `{ active, last, links }`, including open prompt questions but
  never their answers. This is the reconnect snapshot when an event connection was absent.
- `POST /api/login/prompts/:promptId` answers an open prompt with `{ value }`, and
  `DELETE /api/login/prompts/:promptId` cancels that prompt.
- `DELETE /api/login/:loginId` cancels only the matching active flow; a stale id cannot cancel a
  newer login.

The capability manifest advertises this surface as `login`. A successful ordinary flow creates a window
or replaces its mouse by calling this same backend's existing loopback window endpoint with its
own token; login has no second roster writer. Prompt answers, keys, and raw Claude output are not
included in events, snapshots, the logbook, errors, or console output. Pi `secret` answers are
stored literally (`$` and a leading `!` are escaped for Pi's credential resolver); `text`
answers are unchanged. If the backend's first Pi package lookup finds nothing, that missing result
is retained until the backend restarts.

A Pi `api_key` login proves the key before storing it: the backend runs one smallest completion
against that provider with the offered key (the login's selected model, capped at 20 seconds) and
classifies the outcome by HTTP status alone — provider error text is never read back, since it
can quote a piece of the key. A wrong key (401/403) is not stored; the flow asks again with the
reason in the question. Any other failure offers three choices — retry, store anyway unchecked,
or cancel. Passing `replace: true` in the `POST /api/login` body re-asks and re-checks a key for
an already logged-in provider; the previous credential is only overwritten once the new key has
passed (or she chose to store it unchecked), and replacing an environment-sourced key adds a
notice that the stored key wins from now on. Running windows pick up the replaced key on their
next request because Pi re-reads its credential file whenever it changes. OAuth and Claude
logins are never probed.

The optional `login-key-only` capability adds device-scoped key replacement without touching
windows. `POST /api/login` accepts exactly
`{ "provider": "example", "authType": "api_key", "keyOnly": true }`, with no workspace,
window, display name, model, or launch options. The provider must support API keys; Claude,
OAuth requests, unknown providers, and extra window options return HTTP 400 before starting.
The existing single-flow lock still returns 409 while a login is active, including when two
asynchronous provider checks finish together. The same prompts, events, reconnect state,
and cancellation endpoints apply. Active state and `login_started` include `keyOnly:true`
instead of a workspace; success emits
`{ type:"login_completed", loginId, ok:true, keyOnly:true, provider }`, with no window id.
It forces the existing Pi `replace:true` flow: check before storing (or explicitly choose
store unchecked), preserve the old credential on rejection/cancellation before storage, and
never create, replace, or restart a window. Old requests without `keyOnly` keep their window
behavior. Clients must gate this action on `login-key-only`, not on the older `login` capability.

The optional `login-custom-providers` capability adds device-local Pi API provider management.
`POST /api/login/providers` creates one provider, `PUT /api/login/providers/:providerId` updates
one created here without changing its id or stored key, and `DELETE` removes it and its stored key;
built-in providers keep their catalog entry and lose only their stored key. Deletion returns 409
with the matching window ids and names while any ordinary or locked-workspace Pi window uses the
provider. `POST /api/login/models/probe` makes one bounded, no-redirect model-list request using
either explicit endpoint settings and a key or one provider's stored key. Provider responses and
keys never appear in errors. These routes remain desktop-token-only under `/api/login/`.

With this capability, every provider row also includes `credential`: `key` for a stored API
key, `oauth` for a stored OAuth credential, `environment` for environment-sourced auth, or
`null` when no supported credential kind is known. Claude's row is always `claude` (its
existing installed/loggedIn flags still describe availability). `authSource` remains unchanged,
and environmental `authLabel` still names the variable. Pi's own `listCredentials()` supplies
only provider/type metadata; this API does not resolve keys or read credentials itself, and
never returns key or token values.

There are two Pi sources. An App-started backend receives the App's bundled Pi module and CLI plus
`<userData>/pi-agent`; windows created from it use the same Electron command and private
credentials. These handoff values use Mousecrew-only environment names:
the backend itself does not receive `PI_CODING_AGENT_DIR` or `ELECTRON_RUN_AS_NODE`. A
`mousecrew-server run` backend ignores inherited App handoff values, finds `pi` on its own `PATH`,
resolves the package through that executable's symlink, and uses Pi's normal agent directory; its
created window therefore keeps the default `pi` command and environment.

Standalone startup uses the Claude login already available to the account that starts the
backend. If `CLAUDE_CONFIG_DIR` is set externally, that value is preserved; otherwise the
backend leaves the variable unset and Claude uses its normal default configuration directory.
App-started backends do not change this value. To log in with another Claude account, send
`claudeAccountId: "new"` in the Claude login request. The backend creates an owner-only
`<data-dir>/claude-accounts/<account-id>/` directory, uses it for status and login, and gives
windows created by that flow the matching explicit `claudeHome`. Existing account ids can be
sent again to reuse an account; `GET /api/login/providers` lists them under Claude's `accounts`
field with login status and safe status metadata such as email or organization. The account
directory is not named from the email address.

The old `<data-dir>/claude/` directory is not migrated or reused. If an older standalone version
stored a login there, an upgrade uses the normal default login instead; use “another account” to
log in there again if that account is still wanted. Claude discovery checks the backend `PATH`,
then an available configured login shell, then the fixed user-local/Homebrew paths.

### The status detail (`agent-status-detail`)

`GET /api/agents/status` still answers idle / busy / waiting for approval / error / stopped.
On top of that, a local window (and only a local one) reports what it is doing right now:

- `activity` — the step the current turn is on: `waking_up` (queued at the head, process not
  up yet), `waiting_model`, `thinking`, `tool` (with `tool` set to the tool's name and nothing
  else), `retrying` (with `attempt` and `maxAttempts` when the runner layer reported them),
  or `waiting_approval`. `since` is when the step began. `null` when no turn is running.
  With several tools running at once the step stays `tool` until the last one ends — one
  tool finishing never ends the step for the others — and `tool` names the one that started
  most recently and is still running (no count, just the name).
- `turn` — `{ startedAt, lastActivityAt }` for the current turn, including turns no window
  shows (group messages, work orders, heartbeats, background continuations). `lastActivityAt`
  moves only when the runner layer says something; while the turn waits on an approval it
  stays parked at the moment the request arrived. `null` when no turn is running.
- `process` — `null` while the process is alive. When it is away, why: `never-started`,
  `one-shot` (this kind of window spawns per turn by design; do not read it as a dead
  process), `idle-shutdown` (it stood itself down; a message wakes it), `config-change`
  (stopped for a config restart), `requested-restart` (someone asked for a restart; the
  replacement starts once the old one is truly gone), or `error` (crashed, with
  `restartAttempt` and `nextRestartAt` for a scheduled retry). In the generic build, a process
  that exits three times before its ready handshake stops retrying and reports
  `{ reason: 'error', restartAttempt: 3 }` without `nextRestartAt`; a new message or an explicit
  wake can start another round. A configured home bridge reports once after three pre-handshake
  failures but keeps the existing unlimited backoff, capped at 30 seconds; a repaired window
  comes back on its own. Both reports include the last two nonempty stderr lines from that
  outage, with secrets and the local home directory redacted and each line capped at 200 characters.
  A successful ready handshake clears the outage's report marker and stderr tail.
  The fallback is `stopped`: the process is stopped, but no path recorded why. `at` is when it
  went away, where the server knows it (`stopped` and the by-design reasons carry `null`).

A local agent nobody has ever spoken to (`state: 'unspawned'`) reports the same three
fields: `activity` and `turn` are `null`, and `process` is the reason a fresh runtime
would give — `never-started`, or `one-shot` for a per-turn runner.

Status carries names, counts and timestamps only: tool arguments, command lines, paths and
error bodies never enter it — the crew board tool feeds this table back into other agents'
context. Errors are in the logbook for the UI to read.

### One live feed for every window (`agent-live-feed`)

`GET /api/agents/events` is one SSE stream for every window on this backend. Each event is
written as `id: <seq>` plus `data:` JSON that is the same event the per-window stream carries,
with two fields added: `windowId` (the window id — not `window`, because a `context` event
already carries `window` for the model's context size) and `seq` (one counter for the whole
backend, starting at 1). Text that keeps arriving for the same turn — consecutive `chunk` events with one
`turnId`, consecutive `thinking` events with `phase: "delta"` and one `id` — is held for 50 ms and
written as a single event whose `text` is the concatenation and whose `ts` is the first piece's.
Any other event for that window, and every connect, first writes what was being held.

A connection starts with an unnamed `{"type":"hello","server":<healthz startedAt>,"seq":N,"reset":true|false}`.
`seq` is the last number handed out at the instant the connection joined. `reset` is true for a
fresh connection (no query), a different `server`, or a `since` ahead of the current sequence;
after a reset the stream sends one `{"type":"turn","windowId":<id>,"turn":<versioned turn
record>}` for every window that is running a visible turn right now, and then only events newer
than the `hello`. The record has the same version, id and ordered items as the final
`reply.turn`; a running snapshot has no whole-turn `durationMs` or `incomplete`.

A reconnect sends `?server=<hello server>&since=<last seq it applied>`. With that server and
`reset:false`, every buffered event for a window is replayed in sequence order from `since + 1`;
a window whose events after `since` have already been evicted from the buffer gets one
`{"type":"stale","windowId":<id>,"turn":<snapshot or null>}` instead and nothing else of its old
events, and the App re-reads that window's recent history. Replay, `stale` and later events never
lose or repeat an event. The backend keeps the newest 20,000 events or 8 MB, whichever comes
first, and evicts even a single event larger than that. A connection whose next event has
already been evicted is dropped; it reconnects with `since` and gets `stale` for the window it
fell behind on.

One event kind exists only on this stream: `{"type":"message:stored","windowId":<id>,"message":{...}}`
carries one `user` row that another entry point just wrote into that window — `id`, `role`,
`content`, `ts` and `metadata`, the same row `history` returns for it — and is sent again with the
finished `metadata` once delivery persists the session on the row. A client merges it into what it
already shows, so switching to a window with unread entries needs no history read.

Device keys and a window's own scoped token are refused (403) by the existing gates; the desktop
token, phone keys and a linked device may connect. The per-window `GET /api/agent/:id/events`
and `GET /api/agent/:id/turn` endpoints, together with the `agent-turn-snapshot` capability, are
gone; this feed is the only stream a client opens.

### The logbook (`logs`)

The server keeps a logbook on disk: agent process lifecycles, the server's own
lifecycle, and everything the server used to print straight to the console — one
complete JSON object per line. Where it lives depends on how the server was started:

- **Started by the App**: next to the database — `<config 数据目录>/server-log.jsonl`
  (the directory of `dbPath` in the App's server config).
- **Started with `mousecrew-server run --data-dir X`**: `X/data/server-log.jsonl`.
  While the backend is running, `X/server.json` carries its absolute `logFile` path for the App.

When a standalone `run` attempt fails, `X/last-start-failure.json` records the time, version,
error code and a bounded redacted message/stack; a successful start removes it. Remote Apps read
only the default `~/.config/mousecrew/last-start-failure.json`, so a backend started with
`--data-dir` elsewhere still needs that directory inspected directly. The `X/data` directory is
`700`; the logbook, runtime record and failure record are `600`. Over SSH, the App reads the last 60
log lines when a live runtime record names the logbook, and reads the failure record
independently when the backend never came up.

Everything recorded is **also printed to the console** (the book's mirror, the only
place in `src/` allowed to touch it): a CLI-launched server keeps saying everything
out loud on the original stream (info → stdout, warn → console.warn, error →
console.error), and the console shows each utterance exactly once. The only
exception is **when no logbook can exist**: `startup refused` in `src/server.js`
fires when the config cannot even be read, so there is no book to hold anything —
it and anything said before it stay on the screen. Warnings from the factory-seat
step run right before that boundary: they print once when they happen, and once the
book exists (a normal boot) each is written into it as a `warn` line of kind
`seats`, silently, stamped with the moment it was first said.

Each line is:

```json
{"seq":123,"ts":"2026-10-13T10:00:00.000Z","level":"info","agent":"kimi","kind":"turn-start","text":"turn started (source dm)"}
```

- `seq` climbs forever. Restarting the server continues the sequence; trimming old
  lines never renumbers. A gap between `oldest` and a remembered `seq` means lines
  were dropped, not lost mid-write.
- `ts` is the server's own clock, ISO 8601.
- `level` is `info` | `warn` | `error`. Errors, non-zero exits, kills and repeated
  crashes are `error`; retries, stderr and extension diagnostics are `warn`; the
  rest is `info`.
- `agent` is the agent id, or `null` for the server's own lines.
- `kind` says which block is speaking. Agent-side values: `runtime` (process and
  queue diagnostics), `stderr`, `turn-start`, `turn-end`, `extension`, the flow
  kinds (`process-error`, `retry`, `recovered`, `error`), `log`. Server-side values:
  `server`, `server-start`, `server-stop`, `fatal`, `archive`, `conversation-archive`,
  `auth`, `bridge`, `dispatch`, `group`, `lifetick`, `manager`, `meeting`, `notify`, `nudge`, `seats`,
  `request-error`, `telegram`.
- `text` is what the process or system actually said, capped at 500 characters.
  The old `[bracket]` block prefixes now live in `kind`/`agent`, not in the text.
  Chat text, tool arguments, tokens and keys are never written here.

The file is capped at **8 MB** (a constant in `src/lib/logbook.js`, deliberately not
a config knob — about 40k typical lines); past the cap the oldest lines are dropped.
Writes are synchronous, so everything recorded before a `kill -9` survives it.

Read it back through one endpoint (token required, same as the other `/api/` routes):

```text
GET /api/logs?limit=200&after=<seq>&agent=<id>&level=warn&q=<word>
→ { "entries": [ ...ascending by seq... ], "oldest": <seq|null>, "newest": <seq|null> }
```

`limit` defaults to 200 and is capped at 500. `after` pages forward from a sequence
number (the interface's polling mode — answered from the in-memory index and tail
cache; older pages or text searches read those lines by offset, never by re-reading
the whole file); `before` pages backward; they cannot be combined. `agent=<id>` keeps one agent, `server=1` keeps
the server's own lines, `level=warn|error` keeps that level and heavier, `q=<word>`
matches literally (case-insensitive, never a regex). Unknown parameter values get a
`400` with a Chinese message. One honest limitation: a `q` search over lines no
longer in memory reads them back one by one, synchronously — fine for a human
rummaging, not for a hot loop; the UI page should poll with `after` instead.

### How much did we use

Every model call lands as one row in `usage_rows` (append-only, like the thread log):
when, which agent, provider, model (the one that actually answered), tokens in /
cache-read / cache-written / out / reasoning, the turn id, and how the turn was
called. Numbers and names only — never message text, tool payloads, or tokens.
Pi's own compaction call (automatic, overflow retry or manual; a split turn's two
calls arrive as one merged usage) is a row too, with `caller` `compaction` and the
turn id of the turn it happened in (null between turns). Pi names no model for it:
the row carries the model of the window's last reply, or the configured one before
any reply. A compaction an extension answered on its own (the agent-written block)
made no call and records nothing; Codex server-side compaction hands back its
call's usage and records like any other.
`list_price_usd` is pi's own price-list arithmetic for the call. **With a
subscription login nothing was actually charged** — treat it as "what this would
have cost at list price", never as money spent. Claude calls carry token counts
but no per-call price, so their `list_price_usd` is empty and summaries say how
many rows had none. A call cut off by a restart or a process exit is still
settled — with the last counts the model reported (the output column is the
start-of-call snapshot when no final delta ever arrived). Claude subagent (Task
tool) calls are not in this table: nothing settleable reaches the stream for
them (one assistant event with the start-of-call snapshot at most), and the
subagent-inclusive figure exists only as a whole-process cumulative in
`result.modelUsage`, which this version does not read. Turn sums reconcile
against the main line's `result.usage` exactly.

```text
GET /api/usage?from=<iso>&to=<iso>&by=agent|model|day        (token required)
→ { "from": …, "to": …, "by": "agent",
    "groups": [ { "key": "kimi", "calls": 12, "input": …, "cacheRead": …,
                  "cacheWrite": …, "output": …, "reasoning": …,
                  "listPriceUsd": 1.23, "withoutListPrice": 0 } ] }
```

```text
GET /api/usage/rows?from&to&agent&billing&cursor&limit        (token required)
→ { "rows": [ { "ts": …, "agent": "kimi", "provider": "kimi-coding", "model": "k3",
                "billing": "subscription", "caller": "dm",
                "input": …, "cacheRead": …, "cacheWrite": …, "output": …,
                "reasoning": …, "listPriceUsd": 0.0123 } ],
    "nextCursor": 8461 }
```

Individual calls, newest first. `cursor` continues with the next older page and
is a row id from `nextCursor`, never a timestamp — calls sharing one
millisecond appear exactly once each across pages. `limit` defaults to 50
(1~200). `caller` says who woke the turn up: `dm` / `dm:telegram` / `group` /
`group:bridge` / `order:wake` / `order:nudge` / `meeting` / `heartbeat` /
`heartbeat:bridge` / `wash` / `self-wake`, `compaction` for pi's own compaction
call, and null outside any turn.

The window is `[from, to)`, defaulting to the last 7 days; `by` defaults to
`agent`. Unknown `by` values or an inverted window get a `400` with a Chinese
message. `by=agent` groups also list the providers that agent used in the
window. `billing=subscription|metered|unknown` restricts the sums: every row
carries a billing judgement — for a pi window, one `pi auth check --json
--no-refresh` at process start (kimi-coding is always a subscription;
Anthropic is always metered, as pi itself warns; other oauth providers follow
pi's own isSubscription marks); for a Claude window, the init event's
`apiKeySource` — where only `ANTHROPIC_API_KEY` is unambiguous (metered),
since `none` is reported by both a claude.ai login and an `ANTHROPIC_AUTH_TOKEN`,
so it stays `unknown`. Rows from before this column existed count as `unknown`.

Capability names and their descriptions have one registry in `src/lib/server-manifest.js`.
Published names are permanent because older clients may rely on them: do not rename or remove an
entry. Add a new capability by adding one registry entry with a lowercase hyphenated name and a
one-sentence description; the names returned by `/healthz` are sorted and cannot be duplicated.

Then drive it:

```bash
node bin/mousecrew.js projects
node bin/mousecrew.js create -p app --title "fix the login endpoint" --assignee backend --repo server --thread "登录" -s me
node bin/mousecrew.js say --as me "@backend see APP-001 when you get a chance"
node bin/mousecrew.js list -p app
node bin/mousecrew.js status
```

### Desktop app (development)

The desktop shell is a separate Electron package; its display name is Pitapat. Install the root and desktop
dependencies, then build the renderer and start Electron:

```bash
npm ci
npm --prefix desktop ci
npm run desktop
```

For renderer development, run two terminals from the repository root:

```bash
# Terminal 1: Vite, bound to loopback port 5173
npm run desktop:dev
# Terminal 2: Electron (macOS / Linux shell)
MOUSECREW_RENDERER_URL=http://127.0.0.1:5173 npm --prefix desktop start
```

In PowerShell, set `$env:MOUSECREW_RENDERER_URL="http://127.0.0.1:5173"` before
`npm --prefix desktop start`. Without that variable, Electron loads only the built
`desktop/renderer/dist/index.html`; there is no source-page fallback.

The app starts the same server in an Electron utility process, stores its database and
authentication files in Electron's user-data directory, and connects only through the
preload-provided loopback address and bearer token. Tokens stay in request headers,
including streaming requests. The renderer has no Node or Electron imports.

If the main window's renderer crashes, the app automatically reloads it at most once per
10 minutes; repeated crashes, failed loads, and a 30-second recovery timeout or unresponsive
wait bring up a native dialog instead, with a manual “服务 → 重新加载界面” menu entry.
Recovery does not restart the backend, but closes embedded terminals; it does not catch React
rendering errors or fix the underlying renderer crash.
Recovery events are appended to `main-window-log.jsonl` in Electron's user-data directory,
with one `.1` backup rotated when the file exceeds 1 MiB; no page URLs or chat text are logged.

The first preparation creates only the companion workspace and a roster with no windows.
Companion receives `SYSTEM.md` from the shipped personality template, plus the App's
`mousecrew-` skills in `.agents/skills`, exposed to Claude Code through `.claude/skills`.
No role skills, hats, `AGENTS.md`, or `CLAUDE.md` pointer are installed. Existing installations
keep their roster, former role directories, instruction files, and installed skills untouched;
former role workspaces no longer receive App skill refreshes. Role skills already in companion
are also retained without being refreshed.

Companion's `SYSTEM.md` is seeded once: a successful seeding is recorded in its own
`.mousecrew/factory-seeded.json`, and a recorded file is never written again, so a person who
empties or deletes it keeps it that way on every later launch. Existing content or a link counts
as seeded as well. Without a record, an absent or empty plain `SYSTEM.md` is seeded from the
template. An unreadable or malformed record counts as no record and logs one warning.
Every shipped file inside companion's `mousecrew-` skills is refreshed recursively. Refresh preserves shipped executable modes,
does not remove files absent
from the current factory version, and refuses to write through file or directory symlinks. Unix
uses a symbolic link; Windows requests a directory junction. A pre-workspace desktop roster is
backed up once and migrated in place: an unassigned seat becomes an empty workspace, while an
occupied seat becomes a same-id workspace plus same-id window. Re-running preparation does not
rewrite the roster or migrate instruction files already present in a workspace.

Workspace instructions stay local to the seat. On every process launch, the Claude runner
generates and passes one replacement system prompt: the fixed opening line, non-empty workspace
`SYSTEM.md`, non-empty `USER.md`, non-empty `BASE-PROMPT.md` or the shared working habits when
that file is absent or empty, the App manual, and the legacy per-window `systemPromptFile` when
configured. Workspace `AGENTS.md` and `CLAUDE.md` never enter that replacement. The runner passes
exactly one `--system-prompt-file` and one `--settings` value.
That setting configures `cc-plugin-agents-md@builtin` with
`instructionFiles: claude-md-and-agents-md`, so Claude Code reads both workspace files itself
without reading a `CLAUDE.md` import twice. Strict ancestor `CLAUDE.md`, `CLAUDE.local.md`,
`AGENTS.md`, and `.claude/AGENTS.md` files remain excluded using literal and real absolute
paths; the workspace's own two files and `~/.claude/CLAUDE.md` remain enabled. These settings
share the same value with MCP settings. This behavior has been verified with Claude Code
**2.1.314**; older versions are not verified and the app does not enforce a minimum Claude
version. The built-in plugin also depends on Claude Code's remote feature flag; verification
with a real login happens after merge.

The bundled Pi **1.4.0** runner disables automatic `AGENTS.md` / `CLAUDE.md` discovery,
including context files in its agent directory. It receives one App-generated
`--system-prompt` containing the opening line, non-empty workspace `SYSTEM.md`, non-empty
`USER.md`, and non-empty `BASE-PROMPT.md` or the shared working habits when that file is absent
or empty. It then explicitly appends the App manual, non-empty `AGENTS.md`, and non-empty
user-authored `CLAUDE.md`, in that order. A `CLAUDE.md` whose exact
bytes are `@AGENTS.md\n`, or whose symlink resolves to the workspace `AGENTS.md`, is a pointer
and is not appended; extra bytes make it ordinary user content. Missing and empty workspace
files are allowed, while unreadable, dangling, or non-file sources selected for Pi fail before
spawn. The explicit manual append suppresses automatic `APPEND_SYSTEM.md`, and the replacement
suppresses `.pi/SYSTEM.md`; explicit `--append-system-prompt` entries in configured `pi.args`
remain additive, while a configured `--system-prompt` is rejected.

This controls automatic instruction loading, not filesystem access or conversation history. Pi
uses the new prompt and append list on its next process launch. Claude Code snapshots the system
prompt per conversation, so `--resume` keeps the system prompt that conversation started with;
a conversation created under the old build can therefore retain the old `AGENTS.md` personality
inside its system prompt until the window starts a new conversation. The app does not reset,
fork, migrate, or erase existing conversations for this change.

Login is owned by each selected device's [backend](#backend-login-login). The App talks to that
backend for providers, models, prompts, cancellation, and completion; the desktop preload keeps
only the host-only pieces: `openDeviceLoginLink(deviceId, url)` opens a verified link in this
computer's browser, and `pickLoginDirectory(defaultPath)` lets the user select a folder on this
computer. When a Pi login omits the model, the backend prefers `gpt-5.5` for OpenAI Codex or
`kimi-for-coding` for Kimi when advertised, then falls back to that provider's first model.
Claude omits the model and uses Claude Code's own default.

`openDeviceLoginLink(deviceId, url)` opens a login link for a selected device. The main
process first verifies that the request came from the main window, validates the device and
HTTP(S) URL, then reads that device's authenticated `/api/login/state` and requires an exact
match in `links` before opening the system browser. The fixed official Claude Code installation
page is the only link that does not require a backend check. Its promise resolves to the main
process reply: `{ ok: true }` after opening, or `{ ok: false, error: { code, message } }` without
opening when validation fails.

`installKimiCu()` is the only KimiCU installation bridge. On macOS it opens Terminal and runs
Kimi's official `setup_macos.sh` command visibly, so password and system-permission prompts
stay with the user; on Windows it opens a visible PowerShell window running Kimi's official
`setup_windows.ps1` command. It does not download or run the installer in the Electron
background.

The App's browser panel is one `WebContentsView` backed by the isolated persistent
`persist:mousecrew-browser` partition. It does not share cookies or storage with the App
renderer or the user's normal browser, and it does not enable a remote-debugging port. The
main process owns its view, bounds, visibility, URL/title state, CDP connection, accessibility
snapshot refs, and operations. Each snapshot replaces the previous ref table with fresh identifiers;
navigation makes older refs fail instead of applying them to a different page, and a snapshot that
started before navigation cannot restore them. Ref-based actions also stop their remaining input if
navigation or another snapshot invalidates the ref while a CDP command is pending. The controller supports
HTTP(S) navigation, back, accessibility snapshots with clickable refs, click, fill, type,
key presses, PNG screenshots, and current state; it exposes no arbitrary-JavaScript command.

The renderer-facing `window.mousecrew` API is `getBrowserState()`, `showBrowser()`,
`hideBrowser()`, `setBrowserBounds({ x, y, width, height })`, `navigateBrowser(url)`,
`goBackBrowser()`, and `onBrowserState(callback)`. The subscription returns an unsubscribe
function. State is `{ visible, bounds, url, title, canGoBack }`. The panel UI is a separate
consumer of this contract. When the server runs as the App's Electron utility process, it also
serves an authenticated Streamable HTTP MCP endpoint at `/mcp/browser`. The endpoint exposes
`navigate`, `back`, `snapshot`, `click`, `fill`, `type`, `press`, `screenshot`, and `state`, and
forwards each operation to this same controller over the utility-process parent channel. A
standalone `npm start` has no parent channel, so it neither injects nor serves this App-only MCP.

The App injects the endpoint into Claude and Pi as `mousecrew_browser`. Each running local window
gets a random process-scoped Bearer token bound to its window id. The token and matching caller
header exist only in a generated MCP config under the backend data directory; neither is placed
in the workspace, runner arguments, logs, or events. The config directory is owner-only and is
deleted, and the in-memory token revoked, when that process stops. The first browser tool used in a mouse turn leases the one
panel to that mouse. Another mouse receives `Browser is being used by X` immediately instead of
waiting or stealing the panel. The lease ends after the owning runtime reaches idle, error, or
stopped and every browser command it started has returned. This keeps an old main-process
operation from overlapping the next mouse after failure, abort, or timeout. `snapshot`,
`screenshot`, and `state` are read-only and do not ask for approval;
`navigate`, `back`, `click`, `fill`, `type`, and `press` use the existing approval path.
`allow_session` remains scoped by the actual `mousecrew_browser` server and tool.
Each lease acquisition and release publishes one `browser_owner` event on the existing
`GET /api/group/events` stream, with `agent` set to the window id or `null` and `displayName`
when one is available. Repeated tools from the same owner do not publish another event.
`GET /api/browser/owner` reads the same `BrowserMcp` state for reconnect reconciliation and
returns `owner`, optional `displayName`, and `releasePending`; `available` is false when the
server is running outside the App and has no browser channel.

The App also injects an authenticated `mousecrew_image` MCP server into both Claude and Pi.
Its `generate_image(prompt, size?)` tool uses the ChatGPT / Codex subscription already stored
in the App's private Pi authentication directory; it does not use an API key or read the
user's default Pi directory. Credential lookup and refresh are delegated to that same Pi CLI,
so the image service never writes or rotates OAuth credentials. A missing or unusable login is
reported by the tool with a sign-in instruction. Bearer tokens stay in the provider request
header and never enter tool output, events, or logs. The request mirrors Pi's current private
ChatGPT Codex Responses contract, which can change independently of mousecrew.

Generated PNGs are saved under `<workDir>/generated-images/` with a prompt-derived short name,
UTC timestamp, and collision suffix. The tool returns the absolute path, provider
`revised_prompt`, and dimensions read from the returned PNG; the actual dimensions can differ
from the requested `auto`, `1024x1024`, `1536x1024`, or `1024x1536` size. The provider request
has a two-minute timeout. Non-200 responses, a completed stream without an image, invalid
base64, and invalid PNG data return explicit tool errors with a stable local error code and,
when a provider response exists, its HTTP status. `generated-images` must be a plain directory
inside the canonical workspace and cannot redirect writes through a symbolic link.

Image generation spends subscription quota, so it is deliberately absent from every safe-tool
allowlist. In `ask` mode, both runners use the existing approval card; `allow_session` remains
scoped to `mousecrew_image` plus `generate_image`. A standalone `npm start` neither injects nor
serves this App-only MCP.

The App also injects `mousecrew_reply_attachment` into local Claude and Pi windows. Its
`attach_reply_file(paths)` tool attaches one or more workspace files to the reply turn that calls
it; paths may be absolute or relative to the window workspace. It works for direct messages and
visible background replies, including Pi's background-completion follow-up and replies with
attachments but no text. Hidden background turns and group turns cannot attach files. Files must resolve inside the
canonical workspace and are copied into the existing per-window DM attachment store under its
existing count and byte limits. PNG, JPEG, GIF, and WebP content is shown as images and sent to
Telegram with `sendPhoto`; other content is shown as file cards and sent with `sendDocument`.
The tool is pre-approved for both runners because it can only read workspace files and return
them to that window's owner. A standalone `npm start` injects and serves this MCP the same way.

The App also injects `mousecrew_crew` into every Claude and Pi window. Most tools mirror the
existing `mousecrew` CLI verbs, including `order_restart_done`, for orders, threads, project map
items (`map_show`, `map_add`, `map_edit`, `map_delete`), projects (`project_list`,
`project_create`, `project_add_repo`), meeting requests and endings, and `status`. `thread_ask` and `thread_close` are
App MCP operations backed by the local asks API, not CLI verbs. Each call
uses the same authenticated HTTP API as the CLI; the MCP layer does not write board state or run
a second state machine. The backend derives identity from the process token, checks the generated
`X-Mousecrew-Agent` header against it, and uses a separate short-lived delegated credential for
the internal API call. The delegated credential inherits that process token's lifetime, so process
exit or restart prevents a multi-request tool from starting another API request. That identity
becomes the order actor, thread owner/log author, or meeting
requester/sender. Identity fields are not accepted as tool arguments, and a mismatched header fails.
`thread_ask` records one decision request on a named thread and may link an order; `thread_close`
records the decision and resumes a linked order. The App derives their caller identity from the
window: generic mode uses its workspace mouse, while the home bridge uses its configured home
identity. Neither tool accepts a caller-supplied identity, and both are available in either mode.
All crew tools are pre-approved for both runners because they only operate on the visible,
reversible crew board. A standalone `npm start` injects and serves this MCP the same way.

The App also injects `mousecrew_todo` into Claude and Pi. Its `todo_list` tool reads or replaces
the current window session's complete list; omitting `todos` reads, an empty array clears, and a
non-empty array replaces it. Items use `pending`, `in_progress`, or `done`, with at most one
`in_progress` item and a non-empty title. The list is stored alongside the existing window
session map, so reopening the App restores the same session's list while a new session starts
empty. After ten completed mouse turns without a write, the next non-meeting message carries a
gentle reminder and the current list; another reminder requires ten more completed turns. The
same update is published to the window event stream for the user-visible status area. Claude's
built-in `TaskCreate`, `TaskGet`, `TaskList`, and `TaskUpdate` tools are disabled so one window
does not expose two independent todo lists; `TaskStop` remains available. `todo_list` is
pre-approved for both runners, and standalone mode injects and serves this MCP the same way.

`mousecrew_memory` is available to Claude, Pi and ACP windows in companion and work+companion
modes; a handoff prewrite gets only `memory_search`. A wash takes the handoff's memory entries
from the prewrite; when no prewrite supplied them (a manual switch, a failed prewrite, or a brain
that cannot prewrite), the window writes them in the foreground after the opening, and a failed
write is logged as an unwritten handoff product. `memory_add` writes one entry through the memory library,
checking the user's quote and trigger words. `memory_search` finds up to five current entries
in the caller's workspace and does not return their quotes. The endpoint accepts only an
active window process token and only accesses memory stored on this device. Editing, deleting,
and approving entries on the Memory page use the same local-archive boundary.

The desktop main process discovers Claude Code only for local import compression. It first asks
`$SHELL -ilc 'command -v claude'` with a timeout, then checks `~/.local/bin/claude`,
`/opt/homebrew/bin/claude`, and `/usr/local/bin/claude` in that order. Login discovery and
`claude auth login` belong to the selected device's backend. Windows discovery and installations
where the discovered command is a script with additional runtime requirements have not been
verified.

The same boundary also exposes multi-file export selection (`.json`, `.jsonl`, `.md`,
`.markdown`, `.txt`), cursor-paged web and CLI session lists, local import planning, and
conversation import. `listCliSessions(source, windowId, cursor)` and
`listWebConversations(filePaths, cursor)` take `null` for the first page and return `items` with
`nextCursor`; each web item carries the `filePath` it came from, and planning and import read that
file. When any selected file is in no recognized format the whole list is refused with
`code: 'unsupported'`. Planning and import all target a real window id. The chosen window is only
the import target: local Claude Code listing reads every Claude home configured on this device's
Claude windows plus the default one, local Pi listing every Pi session directory plus the terminal
default, and Codex listing the Codex home. Web exports can be written for Pi or Claude and then
adopted by the local server. Oversized Claude plans and imports without `compress: true`
return the compressed/retained message counts and `compressCalls` without running a model
or writing a file. With explicit consent, the main process groups the compressed prefix into
half-context chunks and rolls each Claude Code summary into the next call. Claude runs with
`--no-session-persistence`, no tools, the target window's Claude home, and the fixed
`<userData>/compress-cwd`; Claude Code can still create one empty `memory/` directory for
that fixed project. Like the normal Claude runner, compression sets `CLAUDE_CONFIG_DIR`
only when the window has an explicitly configured Claude home. Explicitly setting the default
directory can select a different credential scope than leaving the variable unset.
`onImportEvent(callback)` reports each chunk start and completion, and
`cancelImportCompression()` kills the active child process. Only one compressed import can
run at a time. Codex conversion remains separate future work.

The React renderer reads `/api/workspaces` and renders each workspace as one heading with all
of its current windows beneath it. Window ids remain the selection and message target; they
are not used as workspace ids. It also provides group chat, streamed window replies,
collapsible tool input/output, interruption, model-session selection,
orders and thread readers, and measured context/quota indicators. Missing measurements
show a dash; quota window labels follow the provider's returned duration. Subscription
quotas restore from backend snapshots without requiring a new turn; metered providers show
“按量计费”. Samples older than a minute show their age in minutes, hours or days, using the
backend clock rather than assuming the device and display clocks agree. Only the active
window and group hold streaming connections; other window states are polled every five seconds
to leave browser connections available for ordinary API requests. Order events refresh
the affected card. List and card reads share a request sequence: a late older list
preserves newer cards (including newly created cards), and an older card cannot undo a
newer list. The open thread panel polls every ten seconds.
Codex subscription windows also show the account's reset cards and can redeem one card.
Cards belong to the ChatGPT account signed into the local `codex` CLI; that account is not
compared with the window's login. Cards are hidden when the local CLI is missing or not logged in.

For a visible private turn, runtime owns the live phase and queue position. Its `activity`,
`thinking`, `tool`, and `queue:update` events let the renderer distinguish process startup,
model wait, Pi thinking, tools, retries, response text, approval wait, and queued turns without
inferring them from the process-wide busy state. Pi thinking deltas append exactly; Pi tool
updates are cumulative snapshots and replace the previous live output.
While a persistent Pi or Claude window is already in a visible private turn, an App direct
message is written straight into that process instead of joining the runtime queue. A hidden
background turn or a group turn keeps the direct message queued for its own private turn. Until
the active turn's opening user message is replayed by the runner, new direct messages also stay
queued. Until the runner reports that the message reached the model, `queue:update.messages` includes
`{ id: clientMessageId, interjection: true }`; delivery removes it. The original user history
row moves through `metadata.interjection=pending|delivered`. If the process is lost first, that
same message is put at the front of the ordinary runtime queue and the metadata becomes
`requeued`. Telegram, group and lifetick input keep their ordinary queued behavior.
Every delivery line (group, lifetick, watch, `收到后台消息`) names the turn it opens when it is
written: the stored row has `metadata.executionTurnId` (the same field her own line carries) and
the live `delivery` event has `turnId`. For a line that joined a running turn that is the running
turn; for a Claude interjection answered in its own followup turn it is that followup turn. Rows
written before a turn record exists carry neither.
Background task rows (`放出去` / `交回来了`), compaction rows, a side window's `这一轮的回话不转送`
line and the `这句回在群里了` line carry the same `metadata.executionTurnId` / live `turnId`. A
background task belongs to the turn running when the window first recorded it, and its finish
copies that turn rather than the one running when the task returned; a compaction belongs to the
turn running when it began, and its end copies the start. The two relay opening lines
(`收到一条副窗递话`, `主窗回话`) are written before the turn that answers them exists. When that turn
starts in the window the line was written in, the stored row gains `metadata.executionTurnId` and the
line is streamed once more under the same flow `id` and original `ts`, now with `turnId`; a reply that
falls back to the main window, or a turn that never starts, leaves the line without one. The main
window's relay lines already name their turn in `mainWindowMessage.mainTurnId`.
A turn woken from the group (an @mention, a work order, or a nudge) is visible in the private
conversation like a heartbeat turn: its text, thoughts, tools, and progress lines stream with
the turn id, the opening delivery line carries who called and the first 80 or so characters of
what they said, and when the turn closes its reply is still posted to the group while one copy
is filed into the window — marked by a system line saying it was answered in the group, with the
turn's exact caller (`group` / `order:wake` / `order:nudge`) so it stays out of the workspace
archive, and never forwarded to Telegram. A turn cut short by process exit or a requested
restart after partial output completes the same way: the partial is posted to the group once
and filed into the window once through the same done listener, marked incomplete. Hidden
background turns do not publish thought or rolling-output events to the private conversation.
Queue labels and local send-failure rows are renderer-only. When a turn closes, its canonical
record stores thought text and only the final output from a tool end event; a tool that
never ends keeps its incomplete status without persisting rolling output snapshots. A restart
before the server closes the turn removes locally observed live state.

The Claude adapter maps Claude Code's `api_retry` events to the same retry and recovered flow
used by Pi; recovery begins only when a real assistant block arrives. Thinking block start,
delta, and stop events use the shared thinking lifecycle, and every completed assistant text
block emits the shared text boundary so text remains ordered around thoughts and tools. When
Claude delivers a whole text block without deltas, the adapter first sends that text through
the shared delta path so a later failure retains it; blocks already streamed are not appended
again. A
terminal result with `is_error` rejects the turn through the shared failure path, except
when the App sent an interrupt for that turn; a user abort keeps completed text and tools
regardless of Claude Code's terminal-reason wording. Synthetic API
error assistant messages are not reply text. These stream shapes were verified with Claude
Code **2.1.295**; older versions are not verified and the app does not enforce a minimum.

Claude task notifications reserve the next CLI-initiated `init` as a visible background turn
with caller `self-wake`; queued direct, group, and order input stays out of stdin until that turn
finishes. A notification received during another turn waits for a later `init` instead of joining
the active turn, and each additional notification reserves another follow-up. The terminal
`result.origin` confirms the notification run; a missing or mismatched origin is logged while the
already visible turn still closes normally. If no follow-up starts within 30 seconds after the
runtime becomes idle, the reservation is logged and released so queued input can continue.
Process and session teardown clear the reservation. An `init` received with no active turn,
reservation, or waiting interjection also opens a `self-wake` turn: Monitor events can wake
Claude without announcing a task notification first. This turn holds queued input and uses
the same turn timers and completion path; its visible record starts at its first text,
thought, or tool, not usage or process diagnostics. Until then, any ending (interrupt,
empty result, failure, process exit or replacement, window stop, or turn timeout) leaves
only an informational diagnostic: no turn start, ending, or conversation record. An
interrupt still reaches Claude, timeout recovery still runs, and queued input resumes
through the existing lifecycle. Content arriving after an interrupt cannot reveal that
unseen turn. Visible reserved and interjection turns keep their normal ending behavior.
An empty, zero-model-turn result with `task-notification` origin never closes an App-owned
turn, and closes an unreserved content-free turn without a start, ending, or conversation
record. Model-run notification results and reserved follow-ups keep their normal completion
behavior. Model-run results with neither an active turn nor a preceding `init` remain unsolicited.
At every Claude process start the runner declares `perTaskStopAffordance: true`, so interrupt
stops the current turn without silently stopping its background subagents.

Automatic session wash is configured per window through `PATCH /api/agents/:id/settings`:
`autoWash: { enabled, by: 'tokens' | 'compactions', limit }`, with a positive integer limit.
New windows default to off. Seat and status reads expose `autoWash`, the read-only
`washRule: { modes, fixedLimit, hintTokens, hintOnlyWhenOff }`, and `autoWashActive`.
Model changes retain the saved rule; incompatible rules report inactive and cannot trigger.
Explicit incompatible edits return 400 with a reason. An unchanged inactive rule can still
be switched off. Settings/model PATCH replies and events carry the derived wash fields.

| Window | Modes | Fixed limit | Hint |
| --- | --- | --- | --- |
| Claude, explicit `[1m]` model suffix | tokens | none | 800000 tokens, regardless of switch |
| Other Claude model spelling | tokens | 150000 | 150000 tokens, only when inactive |
| Pi, `openai-codex` | compactions | none | none |
| Pi, any other provider | tokens or compactions | none | none |
| Other runners or non-local windows | none | none | none |

The Claude split is an App wash policy, **not a claim about the CLI's actual capacity**.
The suffix is case-insensitive and outer whitespace is ignored; whitespace inside `[1m]`
is not accepted. Native 1M models and aliases without that explicit suffix conservatively
keep the fixed 150000 policy. Stored fixed-tier limits are read back and evaluated as 150000
without rewriting the roster. Neither account entitlements nor `contextLimit` infer the tier.

The manager checks measured runtime usage after lifecycle notifications settle. Existing
queued messages, background work and native compaction finish first; an idle window uses the same `washSession`
reservation and handoff path as manual wash. Each original session persists an attempt
marker before automatic work starts; switching back or restarting does not retry it.
If persistence fails, no automatic work starts. Automatic progress has `auto:true`; a failed
automatic attempt emits `wash/skipped` with a reason and retains the original session.
Manual failure still opens an empty replacement session. The fixed 150000 Claude wash line
does not change any CLI context limit. Unknown measurements never trigger.

For a Pi window that washes by tokens, the same idle checkpoint starts one isolated handoff
fork when measured usage reaches `limit - 30000` but has not reached `limit`. The fork uses
the window runner's normal prompts, extensions, tools, provider and model, while its session,
background ledger and logs, wake state, self-compaction files, MCP config and unfinished
handoff stay under a private temporary directory. Its first extension blocks every tool except
read/search/list and writing that one temporary handoff. At the wash line (or a manual new
session), a completed fork is adopted only if the session id and compaction count are unchanged;
the new session receives that handoff plus every native Pi entry written after the fork point.
An unfinished fork is awaited within the existing ten-minute wash deadline. Failure, timeout,
session change or compaction discards it and uses the normal foreground handoff path. A failed
prewrite does not consume the session's one automatic-wash claim, and a foreground process
restart alone does not invalidate it.

Claude token-based windows use the same shared prewrite lifecycle at `limit - 30000`. Their
isolated Claude Code process resumes the current session with `--fork-session` and a new
`--session-id`, while a PreToolUse hook permits only Read/Grep/Glob/LS and writing the one
temporary handoff. The fork sends the handoff request immediately after initialization rather
than waiting for `ready`; its private session file, MCP config and temporary directory are
removed on use, invalidation, failure or shutdown. At the wash line, the new session keeps every
visible native Claude message after the recorded fork entry. A missing fork entry or a Claude
compact boundary after it discards the prewrite and uses the existing foreground handoff path.

For a Pi window that washes by compaction count, the same fork becomes eligible after
`limit - 1` compactions when measured usage is within 100000 tokens of Pi's own compaction
line (`context window - DEFAULT_COMPACTION_SETTINGS.reserveTokens`). The reserve comes from
the Pi package used by that window. A completed, still-valid handoff rotates at the next idle
checkpoint without waiting for the final compaction; completion schedules that check when the
window is already idle. A foreground compaction before completion invalidates the fork and the
existing foreground handoff path runs at `limit`. The fork's first guard cancels compaction only
inside that private fork; foreground Pi compaction and token-based wash behavior are unchanged.

Compaction rules read the same persisted runtime `compactions` counter exposed in status;
the helper does not maintain its own count. Completion rechecks the threshold even when
the window was already idle. Failed/aborted compactions do not increment the count;
compaction during a wash cannot start another wash. Before notifying completion (including
an abort), runtime invalidates and persists the old token/byte measurements and emits an
unknown context. Token rules wait for fresh Pi usage; the confirmed compaction count can
trigger independently. Estimated post-compaction tokens are display-only, never a wash
threshold source. Pi 0.87 context usage includes cached tokens
(native totalTokens, otherwise input + output + cacheRead + cacheWrite), and is unknown
after compaction until there is usable post-compaction usage.

The conversation header shows an editable portrait with its state badge at the bottom
right. The default group is labelled 工单群, with a horizontally scrollable strip of 24px portraits immediately to the right of
the group name in the 44px titlebar. Names and states are available on hover and to
assistive technology. Equal names have compact model badges; equal name/model pairs also
show a short window ID, with the full model/ID in the badge tooltip. Names are read from the existing seat endpoint because status
snapshots do not include them; late name reads cannot restore a removed window. Window rows
and the private header use fetched window avatars when present, falling back to the existing
approved local artwork by known ID/display name and then the companion portrait. Message portraits are 32px; the message identity has no divider
line and an 8px gap before the body, while titlebar portraits stay 24px. Avatar saving remains the explicit disconnected callback described below.

Group history renders text messages and typed work-order cards only. Tool records and
empty messages are omitted; ordinary text mentioning tools remains visible. Cards require
explicit `metadata.type=order_card` and a valid payload, and retain the event's title, state,
owner and comment rather than rewriting history with today's order state. Cards follow
the compact native desktop proportions: left-aligned, 280px maximum width, 10px padding, 6px
content gaps, 12px title and 10px details. Comments show two lines with the full text on
hover; timestamps are in the card tooltip. Malformed card
records show a short failure message. Existing SSE events trigger history refresh, and a
reload reconstructs the same cards. This change adds no workspace creation or window editing flow.

Room history includes all model sessions, limited to the latest 200 messages by the
current API. Switching sessions inserts a persisted divider; it is not a session-filtered
history. Streams reconnect and reload persisted history. A completed private turn stores one
versioned `metadata.turn` record on its assistant row. The record has a stable turn id, total
duration, incomplete flag, and ordered `items`: assistant text segments, thoughts, tools and
flow rows. Text items retain the original speech boundaries while the row's `content` remains
the same concatenated reply consumed by group delivery, Telegram and older clients. A failed
turn still writes an assistant row, including an empty `content` when no text arrived. Process
rows outside a turn are persisted as system messages with `metadata.type=conversation-flow`.
Old assistant rows without `metadata.turn` render as ordinary messages.

A reconnecting client is replayed whatever the live feed still buffers; a window whose frames
fell out of that buffer gets a `stale` record instead, and a client meeting a restarted backend
gets a snapshot (`reset:true`) with one `turn` record per running window. Pi `text:end`
marks an assistant message boundary without ending the turn; the final `reply` carries the same
canonical turn record that history returns. Completed gaps between text segments collapse into one summary,
while retry, error and process rows remain visible. Running thoughts and tools stay expanded
with their latest six output lines visible. Approval waits do not end the turn; later events
with the same turn id resume the existing row, and history reconciliation removes any duplicate
live fragments for that id. Leaving or losing the stream before the server finishes a turn can
still retain only the locally observed partial until history is available.

The Dashboard import dialog uses the real preload import service. Choose an occupied
room (Pi or Claude), then web chat exports or a local CLI source. Web exports are recognized
by content (ChatGPT, Claude, DeepSeek, Grok, or a generic JSONL / JSON-array / Markdown or
plain-text dialogue); several files can be chosen at once in the native dialog, which shows
the first filename and the file count. If any chosen file is not recognized, nothing is listed
and the dialog names that file as unsupported. Lists load ten entries at a time; CLI entries
show file size rather than an unavailable message count. Unreadable CLI files are reported
separately.

Web conversations can be selected together and are imported serially in displayed order;
each result is independent and a failure does not stop later selections. The last successful
web import becomes current and earlier imports remain in session history. Local Claude Code
is single-select: success prepares a fork, and the first message sent in that room creates
the new session. The dialog explains this pending state and offers Open room without sending
a message automatically. Busy errors cover both active work and a pending imported fork.
Session history is refreshed from the server, never synthesized from import results.
Oversized Claude conversations pause the queue for explicit, unchecked consent. The dialog
shows the service's compression/keep counts, model call count and Claude quota warning.
Agreeing retries the same conversation with compression enabled; skipping continues the queue.
Progress follows main-process chunk events. Cancellation stops the remaining queue and waits
for the authoritative import result before claiming that nothing was written. Earlier successful
imports remain. Closing during compression asks to cancel first; window-close/navigation is
blocked until the user cancels and exits the import dialog. A completion that wins the cancel
race stays visible as success. Compression failures display the main-process error unchanged.
Codex sessions can be listed, but conversion remains unsupported. Errors are displayed
per conversation; uncertain failures are not retried automatically.

Login first selects a workspace, then a new window (optional name, defaulting to the workspace
name) or one of that workspace's existing windows. Replacing a window explains that switching
between Claude and Pi clears the current session. The workspace plus optional window ID or
new name are passed to the selected backend's `POST /api/login`. A removed replacement target requires another explicit
choice rather than silently creating a new window. Import lists specific windows grouped by
workspace; an empty workspace says to log in and open a window first and cannot be selected.
The workspace heading's plus button opens Login for that workspace.

The Dashboard Login dialog uses the real workspace list and selected backend login service: Workspace,
Provider, Model, then Authorize. It creates or replaces the explicitly selected window within
the chosen workspace. Claude appears first, reports installation and
sign-in status, and skips model selection. Other providers retain API order and load their
model catalog before authentication. Providers supporting both methods offer API key or
browser sign-in. Authorization URLs, copyable device codes, informational/progress messages,
and text/password/select/manual-code prompts are displayed as requested by the service.
Progress messages retain actionable links and device codes. Password input is local component
state, cleared on submission/closure, and never echoed into page text, storage, or logs.
Closing the dialog cancels an active login and waits for it to settle before allowing another
flow. Prompt-close events remove their matching input. Already configured providers can
finish immediately; successful login opens the returned window without sending a message.
Safe login errors are displayed from the service.
When the selected workspace has `lockedMouse` and no window, the dialog skips provider, command,
model, and authorization choices and creates directly from the workspace-owned configuration.
An occupied locked workspace instead uses the existing replacement login flow: the workspace keeps
its name, working directory, wake memory, permissions, and lifestyle settings while runner,
provider, model, effort, and other brain launch options are replaced on the workspace-owned config.
Workspace wake memory is retained when switching between Pi and Claude; runners without wake-memory support remain unavailable until it is cleared.

Mobile setup, new workspace, and Forge remain explicit previews. Attachments are disabled until there is an upload contract. Model
and effort are read-only, using optional status fields; the current server omits these fields,
so they display a dash. Console is intentionally empty. The remaining previews do not
authenticate or send files, and the order/thread panels do not mutate tickets.

The approved private prototype artwork and three display fonts are restored under
`desktop/renderer/public/assets`: names use the light serif face, section headings use
the handwritten face, and the original script face remains available through its variable.
The sidebar/user portrait, room portraits, board owners, and dashboard mascot use the
prototype images. Unknown names use the companion portrait in the same visual style.
Display names come from live data; the local identity is loaded from the persisted user profile.
The original colors, spacing, rounded surfaces, thin dashboard icons, and active tab
highlight are retained. Login/import dialogs retain their real workflows and result states.
These assets are for the private prototype; font licensing remains separate work before public distribution. No packaging is included
in this change.

Profile storage is exposed through `getProfile()`, `setProfileName(name)`,
`setProfileAvatar(pngBytes)`, and `clearProfileAvatar()`. The name lives in
`<userData>/profile.json`; the optional PNG lives in `<userData>/avatar.png` and reads back as
a data URL. Reads also include a stable content `version`, which changes when the name or
avatar changes. Profile and window avatars use the same PNG signature, 1024 × 1024, and 1 MB
validation. Profile controls save through the preload profile service and survive App restarts: the header, sidebar, conversation, and board avatars share
one hover/focus pencil and file-picker editor. PNG/JPEG/WebP/AVIF/GIF/BMP/HEIC/HEIF/TIFF input
(up to 50 MB; GIF uses its first frame) can be dragged or zoomed inside a circular frame; an image
whose longest edge exceeds 2048 is first scaled down proportionally to 2048, and smaller images
are used at their own size. HEIC/HEIF/TIFF conversion uses
macOS's built-in `sips` and is available only on Mac, including when viewing a remote device;
the save callback receives a 512 × 512 PNG Blob with transparent
corners. The header name edits in place; the window context menu opens a rename dialog
(Enter to submit, Escape to cancel; IME composition does not submit). The sidebar places the avatar on the left and the status
dot immediately before its status text on the right. `WindowRow.model` supports a small
badge after the name for future same-name windows.

The window context menu opens beside the pointer, stays inside the viewport, and
contains only 重命名 / 归档. Keyboard opening places it below the row. Archive first explains that all of
that window's sessions and configuration will go to its workspace archive and the window
will leave the list; chat messages stay in the database and remain searchable in their original
workspace, without a separate `messages.jsonl` export. Only confirmation invokes its callback. Busy windows cannot archive.
Window names save with PATCH and avatars with a binary PNG PUT. One useCrew identity read
updates the sidebar, private header, group members, and existing group messages by stable
sender ID. Server rename failures (including conflict details) stay visible in the editor.
Archive POST failures with HTTP 409 preserve the window and ask the user to wait; successful
archive removes that window, shows its returned archive path and takes an open conversation
back to Dashboard. The workspace and its other windows remain. Unknown/archived message
senders retain their historical labels and default portraits without an editable target.
Keyboard focus also reveals pencils so these actions remain accessible without a mouse.

Production CSP retains self-hosted scripts/styles, permits images only from self, `blob:`, and
`data:`, and permits only the local backend for connections. Window avatars are fetched with
the bearer token and converted to object URLs. A shared per-window cache survives chat
navigation, coalesces reads, invalidates after avatar saves, and revokes URLs when replaced,
when a window leaves the roster, or when the App unmounts. Late reads cannot restore removed
avatars. A missing avatar uses the bundled portrait.
Development adds the configured Vite origin, its WebSocket origin, and a CSS nonce for
Vite's injected styles, without `unsafe-inline` or `unsafe-eval`. In unpackaged development
only, the window adds CORS response headers for its own requests to the exact backend
origin and `/api/` path. It allows only the configured Vite origin, Authorization and
Content-Type headers, and GET/POST/PUT/DELETE; OPTIONS preflights receive 204. Packaged
builds ignore the development URL entirely. The Electron sandbox,
context isolation, and preload boundary are unchanged.

Checks: `npm test`, `npm --prefix desktop run test:renderer`, and
`npm --prefix desktop run build`. Desktop acceptance used the actual Mac Electron app and
real isolated backend with a synthetic pi executable: group/room traffic, tools, context,
quota, abort, session changes, order refresh, server reconnection, and Vite hot updates.
Import acceptance additionally used the native Mac file picker, two synthetic web
conversations imported into a real Pi room, and a synthetic session created by the real
Claude CLI and forked into a Claude room. Both rooms correctly recalled an imported-only
fact in response to a question that omitted the answer. Web import ordering and server
history were checked before continuation; Claude history was empty until the first message,
then contained a new fork session. Renderer tests cover the actual dialog and flow using
preload fakes, including pagination, serial mixed outcomes, compression, unsupported
windows, stale responses, and pending-fork wording. Earlier login acceptance used the real Mac app:
a Claude window connected using the existing Claude Code sign-in and answered a private
message; no Claude login command was run. Kimi OAuth reached a visible device code, then
cancelled successfully and allowed the dialog to reopen. Its final account authorization
remains user acceptance. A fresh application authentication directory returned model catalogs
before sign-in. Login renderer tests cover four notifications, four prompts, secret handling,
cancellation, immediate completion, missing Claude installation, and stale model responses.
Main-process tests cover explicit model validation and the exact issued-link boundary.
Only Mac was tested; Windows and packaging/signing were not. A packaged build must sign and
thin `pi-mcp-adapter`'s native `@napi-rs/keyring` and `recheck` files for each target
architecture; this source task verifies only `npm run desktop`.

Projects live in the SQLite project registry. `config.projects` is an import source at startup:
a missing id is added, while an existing id keeps the database name and prefix. Direct child
folders of `projectsDir` are also merged: case-insensitive cleaned name/id matches bind an
unbound project, and unmatched folders become projects. Every remaining project, including an
archived one, gets an empty folder named from its cleaned project name; if that name is already
bound, startup uses `name-id`, and a second collision rolls the merge back. The whole startup merge
is atomic and idempotent; a failure is logged and does not prevent the server from starting. Change names,
prefixes, descriptions, and archive state through the project API rather than editing an
existing config row. Config may still add a new project id.

Project candidates always include live workspace and window working directories. Until the user records `{ "allow": true }`, no Claude or Codex directories are listed; `{ "allow": false }` keeps them disabled. Consent is written only to `project-discovery.json` beside the database by default (`projectDiscoveryFile` may override it). Claude discovery resolves encoded project-directory names without opening conversation files, on Windows from the drive named at the start of the encoded name and without regard to case; Codex reads at most the first 256 KiB line from the newest 500 sessions and retains only `session_meta.payload.cwd` and its timestamp. Candidates are folded to their main Git repository, while App-owned directories and repositories already attached to any project are omitted.

`GET /api/projects/folder-scan?root=<absolute path>` scans a chosen folder up to three levels deep for Git repositories and returns `{ root, rootIsRepo, candidates, attachedCount, unreadableCount, truncated }`. A directory carrying `.git` (file or directory) counts and is never descended further; symlinks, dot-directories, and `node_modules`/`Library`/`Applications`/`Movies`/`Music`/`Pictures`/`Public`/`vendor`/`Pods`/`dist`/`build`/`target` are skipped. `candidates` share the `{repo,name,dirs,sources,lastActiveAt}` shape with `sources` empty, sorted newest first; worktrees of the same main repository merge into one entry. Attached repositories are counted in `attachedCount` and omitted, unreadable subdirectories are skipped into `unreadableCount`, and hitting the deadline or the 5000-directory walk limit returns what was found with `truncated: true`. When `root` itself sits inside a repository the response is `rootIsRepo: true` with only that repository as a candidate. A non-absolute or non-string `root` is `400 invalid_root`, a missing root `404 root_not_found`, a non-directory `400 root_not_directory`, an unreadable root `403 root_unreadable`, and a missing git binary returns empty candidates with `skipped` carrying `no-git`. Errors expose only the error code — no system messages or paths. The route answers desktop tokens only: window tokens and phone keys get `403`, and the self-serve surface keeps its `409`.

Every active project has one unique 2–5 letter uppercase prefix. If omitted, initials from two
or more English words are used; otherwise the base is `PJ`. Collisions add `A` through
`ZZZ`, trimming the end of a five-letter base to leave suffix room; exhausting that space returns
`prefix_unavailable`. Cleaned project names are compared case-insensitively. Orders are
numbered independently per prefix from the greatest existing suffix, so `APP-001` and
`DOC-001` can coexist and deleting an older row does not reuse its number. A project is
optional: ungrouped orders use `orderPrefix` (or `WO`). Unknown projects return 404 and
archived projects return `409 project_archived`.

### Commit and deployment verification

`verifyRepos` maps each order `repo` name to the local clones that may contain submitted
commits. A missing key means the repo has not been configured; an explicit empty list means
this machine is known not to have a clone. `deployTrees` optionally maps a repo to the git
working tree that actually runs in production:

```json
{
  "verifyRepos": {
    "server": ["~/worktrees/server-dev", "~/worktrees/server-audit"],
    "desktop": []
  },
  "deployTrees": { "server": "~/services/server" }
}
```

交付校验认仓时，订单的 `repo` 若在 `verifyRepos` 有配置就只看那组路径；否则读取该项目在
本机挂载的仓。一个仓没有任何 Git 远端时，提交仍会解析成完整 SHA 和真实文件清单，但结果
明确记成未核过、原因是 `no-remote`；命令行也照实说明，不冒充远端校验通过。

负责人交自己的单时，抬头走交审参数不再写在 note 里（note 只写正文）：MCP 工具
`order_advance` 带 `tier` / `types` / `handled_to` / `repos` / `bug` / `samples`，命令行
`mousecrew advance` 对应 `--tier` / `--type`（可多次）/ `--handled-to` /
`--repo name:base:head[:tree]`（可多次）/ `--bug` / `--samples`。认得出仓时必须带提交号，
且 `repos` 里要有一项的 `head` 是 7～40 位并和提交号对上。校验问题一次返回、按参数名点名，
订单状态和交付字段都不写；过了以后后台照原六行格式把参数写回交付说明最前面。
确需先放行时传非空字符串 `force_reason`，理由和当时的问题会一起写进 timeline。审计冻结
版本前，负责人或人可以用 `mousecrew delivery <id> -s <负责人> --commit <提交号> "原因"`
（MCP 工具 `order_delivery`）替换候选；冻结或封口后拒绝替换。刷新候选会写审计日志，但不发
交审卡片，也不叫验收人。

Before `restart-done` closes an order whose repo has a deployment tree, mousecrew verifies
that the recorded commit is an ancestor of that tree's `HEAD`. Orders that fail are named
and left open while independent orders still close. Repos without a deployment-tree mapping
still close but are reported as unchecked, and orders without a recorded commit are called
out separately. Passing order ids closes only those pending orders. This is verification,
not deployment: mousecrew still does not pull, deploy, or restart anything.

`bin/mousecrew.js` 不带参数会列出全部命令。`advance` 接受 `--force "理由"`，只有
`--force` 没有理由会当场报错。`delivery` 必须带 `-s`、`--commit` 和原因，可选
`--branch`，也可带有值的 `--force`。

### Session rotation and context watch

For a session-aware local agent, `mousecrew rotate <agent>` waits for the current turn,
queued messages, approvals, and background work to finish, then uses the same session-wash
path as the App. It writes or consumes a prepared handoff, switches to the forged session,
and sends the normal opening reminder. An empty session takes the plain new-session path
and needs no reminder. Status is `pending confirmation` while the wash runs, then `verified`
or `failed`; failures include a reason and leave the old session current. The command only
says whether rotation started or was queued, so check `mousecrew status` for the result.
`POST /api/agents/:id/session/new` is the App wash endpoint and returns 409 while the agent
is busy; it does not interrupt a running turn.

`mousecrew rotate <agent> --force` (`POST session/rotate` with `{"force": true}`) is the
emergency exit for a window that cannot write its own handoff — the model times out, every
turn gets risk-gated, or the wash is locked after two failed handoff writes. It opens an
empty session immediately instead of asking the model: no handoff is written and no opening
reminder is sent, so whatever the window was doing has to be handed over by the person who
forced it. The old session stays on disk. Queued messages survive and drain into the new
session, and a wash lock dies with the old session's ledger. It refuses with 409 while a
turn, an approval, or any session change (wash, rotation) is in flight, and a collected
side window is refused like before. `status` shows `rotationStatus: verified` with
`lastRotate.forced: true` and no `reason`. Use it when the window is stuck — it costs the
handoff, not when you merely want a faster rotation.

Session history belongs to the runner that created it. A local session id is allocated
before the CLI reports its own id, and both ids are stored on the same history entry.
Direct-message metadata uses the local id, history may be filtered by `localSessionId`, and
switching uses that local id. Older entries without one remain unknown and are not backfilled.
History entries identify their `runner` as `pi` or `claude`. Replacing a mouse with the same runner preserves the current
session; changing runners clears only the current session and retains both histories.
Switching to a session owned by the other runner is refused with `session_runner_mismatch`.

Direct-message originals live only in the database. Searches include every human message in the
App or Telegram, plus direct, self-wake, explicitly posted and heartbeat agent replies. Heartbeat
results are labelled as such. Group, meeting, wash, order, system, tool, result and thinking traffic
is excluded by one shared policy at read time; replies whose historical source cannot be established
are skipped. Results carry time, speaker, window and source, with attachments represented only by
file names. Content is capped at 50,000 Unicode characters and marked `truncated` when clipped.
Historical workspace/device ownership stays with each message when a window or workspace is archived
or restored. After a successful daily backup, startup imports missing old archive entries without
changing existing message rows; reused ids are kept as separate new rows. The import is idempotent
and logs per-workspace counts without original text. Old `<data-dir>/archive/` files stay in place
and are never appended or deleted. A failed import does not switch reads to a partial database;
the backend reports the failure and retains the old archive read until a later startup succeeds.

Inside a local Pi or Claude window, `mousecrew-recall <term>` asks the local backend to search that
window's workspace originals in the database as literal, case-insensitive text and prints
`time · speaker · excerpt`. A member whose DM lives at home uses that backend to ask home; the CLI
never opens the database or falls back to local archive files. `--mine` keeps
only that window's speech and words addressed to it. `--record` instead searches that window's
complete Pi/Claude JSONL history. Results show at most eight excerpts plus the total count and never
exceed 6,000 characters. A workspace without an archive reports that it is empty and exits
successfully.
`mousecrew-recall <term> <file-or-directory>...` instead searches only those paths. Directories are
recursive; `.git`, `node_modules`, binary-looking files, and symlinks are skipped. Hits from different
files are listed newest modification first. An explicit scan keeps the newest files up to 2,000 files
or 500 MB and says that its results are partial. Readable paths still produce
results when another supplied path is missing, with a bounded unread-path list; if none are readable,
the command fails. Each explicit-scope hit includes its file path, line, and a complete open command
using that file alone and the hit's number within that file. Paging commands keep the same single-file
scope, so a copied command opens the same occurrence without repeating an arbitrarily long input list.
No match is a successful result and reports how many files were searched. Missing arguments, launch
context, or default record directories fail with a reason. Successful output and errors share the same
6,000-character bound; omitted hits or unread paths are counted instead of truncating a command. Pi's
default searches only its per-window session directory.
Claude's default searches only session IDs retained by that window runtime, never the whole project
directory; history from both runners remains in scope after a runner change. The runtime writes this
default scope, the command directory, and the current Node/Electron executable into the child
environment once at launch. The command does not call the server or write a manifest, log, or result
file. It uses only Node built-ins; JSON text escaped as `\\uXXXX` is not decoded before matching. In
`ask` permission mode, invoking the shell command follows the runner's existing Bash approval
behavior.

App-owned workflow commands live once under `kit/tools/`. A root-level `<name>.py` is a command;
`kit/tools/lib/` is shared code and is never directly invokable. Local Pi and Claude windows run
one through `mousecrew-tool <name> [arguments]`, because the existing App `bin/` directory is already
first on their `PATH`; tools are not copied into workspaces. The launcher and tools require Python
3.9 or newer and install no Python packages. `mousecrew-tool selfcheck` reports the interpreter,
tool directory, Git, window-token presence, and the authenticated App window id without printing
the token. `mousecrew-tool wt-sweep` prints the rows the App would remove plus a kept-tree count (`--kept`
pages out why the kept trees stay); `--yes` asks `/api/windows/self` for the window id and then
requests a main-agent sweep, reporting the removed count and recovery file path. POST waits up
to 600 seconds; GET keeps its 15-second timeout.
`mousecrew-tool scrub-scan [<base>] [--words <file> ...]` (or `--all` before a base exists) scans added
lines and touched filenames for key shapes, home-directory paths, internal network ranges, and the
user's word lists (`--words` can repeat; default `~/mousecrew/scrub-words.txt`; one entry per line,
case-insensitive, lines starting with `re:` are regular expressions). A word list given with `--words`
that is missing or unreadable, or a broken `re:` line, exits 2 instead of reporting 0 hits.
`mousecrew-tool contract-check <contract.md> <repo> [<commit>]` checks a dispatch contract against
the real code (line references, backticked names, template rule disclosures, allowed files).
`mousecrew-tool codemap <repo> [--who <file>|--top N|--cycles]` maps JS/TS file size, exports,
imports, and reverse references. `mousecrew-tool mutate <file> --from <old> --to <new> -- <test...>`
applies one mutation and restores the exact prior bytes.
`mousecrew-tool timeout <seconds> <command...>` bounds one command and its descendant tree;
`mousecrew-tool test-run [--secs N] [--env NAME=VALUE ...] [--real-home] -- <command...>` runs with
a minimal environment, per-run home and log, queueing, timeout, and recognized test summaries.
`mousecrew-tool orphan-tests [--min minutes] [--brief]` lists detached `node --test` processes without
killing them or printing their environments. `mousecrew-tool affected-tests [<repo>] [--base <commit>]`
picks the JS/TS tests reachable from the change (two lines: relative imports and path literals) and prints
ready-to-run `test-run` commands; changes it cannot map — non-JS code, a repo with no JS/TS tests, or global
files — answer "run the full suite" with exit 3.
`mousecrew-tool clg <word...> [--file <changelog>]` searches a project changelog by dated blocks, newest
first; `mousecrew-tool clg-add <entry-file> [--file <changelog>]` prepends one entry — stamping `@now`,
refusing empty entries, malformed first lines, future-dated titles and duplicates, and re-reading the
written file to verify line counts before an atomic replace. When each tool applies and how to read its
output is written in the shipped `mousecrew-workflow` skill installed into every factory seat.
Windows execution has not been verified.
Packaged builds must place `kit/tools/` at a
real path readable by the external Python process rather than only inside Electron ASAR.

The seat endpoint exposes the normalized paths and model settings an importer needs without
returning Pi command or environment settings. Claude seats also say whether their normalized
home was explicitly configured, so child processes preserve the runner's environment
override behavior. Session adoption can switch directly to a
newly written import or fork a CLI-owned source on first start. A fork records only the new
session id reported by the runner; later starts resume that id instead of forking again.
For Claude, a fork source is its session id. For Pi, an id works only when the source is
already discoverable inside the target window's `pi.sessionDir`; an importer must pass the
scan result's absolute `path` as `sessionId` when the source is in another directory. Pi
receives that locator unchanged through `--fork` and writes the fork under the target
session directory without modifying the source file.

Rotation has no separate fresh-session signpost. The wash path puts the handoff summary and
its file locations into the new session itself, so the first real task is not prefixed with
an independently discovered handoff pointer.

Context watch still estimates turns remaining because percentage alone hides how quickly a
window is growing. You may also set `contextWatch.thresholdTokens` to an absolute token
count; either threshold triggers the warning. It is unset by default, preserving the
turns-only rule. An absolute limit is useful for very large windows where quality and cost
can degrade well before the turns estimate becomes urgent.

### Internal edition: home bridge

> **This is the author's own setup** — it connects the app to a self-hosted home server.
> You most likely do not need it. It is kept in the source as a reference for wiring
> Pitapat to a server of your own.

The internal edition receives home messages, durably queues them for explicitly claimed
windows, and reports those seats' presence. Put `home-bridge.json` beside the backend database (`dirname(dbPath)`):

```json
{
  "privateUrl": "http://home.internal:8443",
  "publicUrl": "https://home.example",
  "tokenFile": "./home-token.json"
}
```

These three fields and optional `senderNames` / `orderPrefixes` / `group` / `replyHints` are accepted. `replyHints` can provide `dm` (private-message reply instructions), `group` (side-window group reply instructions), and `notGroupTurn` (off-turn recipient-selection guidance); each is an optional non-empty single-line string of at most 300 characters. In `dm` and `group`, every `{name}` is replaced with the mouse's home name and every `{as}` with its speaking identity (the private-message recipient or the side-window name); other braces stay literal. Without a hint, no reply instructions are added. These hints apply only to external homes. `senderNames` maps sender ids
to display-name strings; malformed maps are rejected without echoing their contents. On
DM intake, a configured name wins over the event's display name, then the raw sender id;
missing names become `?`, never an assumed person. Order prefixes are read from the home's
projects (`GET /api/projects`, each row's `prefix`) on connect/reconnect and refreshed on the
presence-report tick; a notice naming an order whose prefix is not known yet asks for the
list once more before it is routed. For an external home, `orderPrefixes` (each 2–8
uppercase letters, read at bridge startup) adds prefixes that are not projects, such as an
order track; they are recognized beside the read ones and stay when a read fails. With
`kind: "mousecrew"`, `orderPrefixes` is ignored. Failed reads keep the last prefixes.
Invalid configured arrays are rejected without echoing their contents.
Addresses must be HTTP(S) origins without credentials,
paths, queries, or fragments. Relative token paths resolve against this data directory; the
owner-only (0600) token file contains `{ "token": "..." }`. The bridge reads the token for
every request, never stores it in configuration or logs, and never follows redirects.
A missing bridge file leaves the backend unchanged. The bridge file is read at startup;
adding, changing addresses, or removing it takes effect on the next backend start.
With a bridge configured, the backend forwards the decision-request ask/list/reply/close APIs
upstream; without a bridge it serves the same routes from its own `thread_asks` table. The
`thread-asks` capability is advertised in both modes.

An optional `home-heartbeat.json` beside the database gives the bridge a separate
three-hour schedule. It is used only when `home-bridge.json` is also present:

```json
{
  "schedule": { "example-mouse": [2, 5, 8, 11, 14, 17, 20, 23] },
  "template": "./home-heartbeat.example.txt"
}
```

Each key is a home identity id and its value is a list of distinct hours from 0 to 23.
The template is plain text; `{time}`, `{sinceBeat}`, `{sinceDm}`, and `{id}` are the only
placeholder names. `sinceBeat` and `sinceDm` may each add a literal missing-value fallback,
for example `{sinceBeat|not recorded yet}`; the fallback is used only until that interval
has a recorded start. A line may start with `[周日]`, `[深夜]` (23:00–05:00), or `[清晨]`
(05:00–08:00); a false condition removes that whole line. Invalid JSON, fields, hours,
conditions, placeholders, or an unreadable template disable only the heartbeat and leave
the rest of the bridge running.

An optional `home-wake.json` beside the database lets the bridge consume local wake files.
It is used only when `home-bridge.json` is also present:

```json
{
  "dir": "./wake-inbox",
  "ids": ["example-mouse"]
}
```

`dir` is required and may be absolute or relative to the database directory; a `~` prefix
is invalid rather than expanded. `ids` is a non-empty list of distinct English home identity
ids. Invalid JSON, extra fields, invalid paths, or invalid ids disable only wake intake and
leave the rest of the bridge running. The bridge scans every two seconds. A directory it
creates is owner-only (0700); an existing directory keeps its permissions. Directories,
FIFOs, symlinks, and files larger than 1 MiB are never followed or read. Files for identities
outside `ids` stay completely untouched. Recognized requests use the same `agent`, `key`,
`content`, and optional `sender` rules as sidecar. An alias is recognized only while a window
claiming that identity is present; otherwise the file remains for another consumer. Accepted
requests and the latest 500 identity-and-key pairs are stored atomically in owner-only
`home-wake-state.json`; merged requests do not enter that attempted set, and source files are
removed only after the required state write succeeds. Delivery waits for an idle claimed
window with no App or home-bridge backlog, never forces after ten minutes, and settles only
when the new turn starts.

One identity must have only one wake consumer at a time. During migration, first make
sidecar yield that identity's wake route, then enable it in `home-wake.json`. Sidecar leaves
such files in place after yielding, so the bridge can collect them after restart without a
loss window. Files for identities not listed in `ids` remain available to sidecar.

Configure a local, non-workspace-locked window through the existing
`PATCH /api/agents/:id/settings` with
  `{ "homeIdentity": { "id": "example-mouse", "aliases": ["example-alias"] } }`.
The English id and aliases must not be claimed by another window. Use `homeIdentity: null`
to clear it; `GET /api/agents/:id/seat` reads the stored identity back. Changes apply to the
next received message without restarting either backend or mouse, and preserve the settings
route's concurrent-change guard. Windows without this explicit identity are ignored, even
if their display names match. Home mentions follow sidecar's case-sensitive `@alias`
substring rule and exclude the sender's own identity; DM targets match the English id.

Receive operations are GETs to `/api/group/events?rooms=all`,
`/api/group/history?room=all&limit=200`, `/api/dm/events`, and `/api/dm/pending`.
Both event streams are supplemented every 15 seconds; pending is also read on DM connect.
The first successful history read marks its rows as seen without replay. History uses its
timestamp plus sender, content, room, order, and attachment identity to avoid rereading the
same row. Group SSE normally has no timestamp or message id: two identical live events are
two occurrences, even if an event happens to include a timestamp. Each receives its own
observation fingerprint; multiple targets of that occurrence share it.

Cross-channel matching uses the same identity without time, one occurrence at a time:
one unmatched live event cancels one history copy, and vice versa. Live occurrences wait
up to 24 hours for history catch-up. History occurrences wait only 5 seconds, because
persistence and broadcast occur in the same synchronous server path. Both durations use
local receive time, not the historical timestamp. Matching survives reconnect: a new live
occurrence identical to a history-only occurrence within those 5 seconds is indistinguishable
from its late live copy and is counted once; after the window, it is counted separately.
Each side retains at most 2,000 unmatched occurrences, and the history/DM seen sets each
retain 2,000 keys. DM ids are deduplicated.

Without a common upstream message id, matching is necessarily bounded: expiry, overflow,
or more than 200 history rows between reads can lose correspondence and misidentify a copy.
Identical occurrences racing within the short matching window can also be ambiguous.
Restart establishes a new group baseline. Still-pending DMs may be observed again, but the
durable queue retains their delivery/expiry identities and never requeues a settled DM.

`home-pending.json` beside the database is the sole durable queue (0600, atomic replacement).
It stores message bodies only while pending, and body-free DM receipts after settlement.
Each window retains at most 200 entries; overflow evicts its oldest entry and records an
`expired` DM receipt in the same write. A batch stays on disk after entering the runtime's
in-memory queue. Only the runtime's synchronous `onStart` removes it and records its
`delivered` receipt atomically. Restart before that callback requeues it; restart afterwards
does not. Receipt identities are retained after acknowledgement to prevent replay of old
pending responses; they currently have no automatic retention limit.

Idle, unspawned or stopped local windows with empty queues receive immediately. Busy,
starting, approval-waiting or queued windows accumulate messages; at ten minutes the oldest
batch may enter the runtime queue without interrupting the current turn. Missing/error/unknown
windows keep their backlog. Groups batch only consecutive entries in the same room, never
across a DM. Mechanical notices for the same structured order/revision/kind collapse to the
last presentation; all original entries settle together. Runtime freshness skips a whole
batch if any entry was evicted, the bridge stopped/disconnected, or the claim changed;
remaining entries are regrouped in their original order, not marked delivered.

Envelopes match sidecar's group and private-message wording, with local receive timestamps.
At flush (before entering the runtime queue, not later at onStart), the bridge reads live
order and audit snapshots for references using configured prefixes. Bodies over 600 characters
are saved as 0600 files under `home-inbox/window-<id>/`; the envelope names the file and
shows the first 600. Full-body files are not automatically pruned in this version.
Only home `/uploads/<filename>` attachments are downloaded, using the home token and no
redirects, with a 32 MiB response ceiling. `home-attachments/` keeps at most 200 regular
files for seven days; cleanup runs on fetch and hourly while the bridge is running, never in sidecar's
directories. Envelopes show local paths or explicit rejected/failed attachment notices,
not executable download commands.

The bridge POSTs DM receipts to `/api/dm/:target/ack` only after durable settlement, retries
failures without repeating the turn, and reports claimed supported identities to
`/api/agents/presence` every 20 seconds (plus request duration, capped at 5 seconds).
Presence distinguishes an idle running seat from stopped/unspawned/unknown seats. No
unclaimed seat is reported. Disconnection holds new deliveries and receipts until reconnect.
When configured, the bridge checks the heartbeat schedule once a minute. A scheduled
identity is queued once per local hour, and the message is built at that moment from the
template. It is delivered only to its claimed local window when that window is idle,
unspawned, or stopped, has an empty App queue, and has no home-bridge backlog. A pending
heartbeat expires after ten minutes without forced delivery; it never enters `home-pending.json`
and does not depend on the home connection. `home-heartbeat-state.json` is the 0600 atomic
state file for hour de-duplication, pending heartbeats, and the two interval timestamps.
There is no automatic reply to home or dispatch into the App's group.
Do not claim a production identity until its existing sidecar route has explicitly yielded;
installation/merge alone does not authorize that migration.

Private addressing is tried first. Failure falls back to public with a log, and private is
probed every 60 seconds until it recovers. Reconnect backs off from 3 to 60 seconds;
unreadable tokens and HTTP 401 use the maximum delay and distinct safe reason codes.
Failure logs occur on attempts 1, 5, and every 20, and when the authentication failure reason
changes. Rotating the token file needs no restart.

`/healthz.homeBridge` reports connectivity, selected route, safe error code, retry delay,
baseline count, received count, last received time, and a heartbeat object containing only
whether the schedule is enabled and the configured identity/hour pairs. Existing logbook entries use
`home-bridge` for connection state and `home-receive` for observations. Each target gets
one row with its window id in `agent`; multiple targets share a fingerprint, and no target
produces one row with empty `agent`. Rows contain only kind, room, sender, body length,
fingerprint, and target, never message bodies or tokens. The existing per-window log filter
works without a UI change.

#### Replacing a mouse's origin with a local workspace (backend only)

`POST /api/mouse-bodies/origin` requires the **backend server token** and exactly
`{ "mouse": "mouse-id", "workspaceId": "local-workspace-id", "device": "source-device" }`.
The workspace must already claim that mouse's home identity. The source must be a
current member, not an already-registered body, and the mouse cannot have another
local workspace registered as its origin. Failed preconditions return `409` without
changing the data; invalid request fields return `400`.

The source's originals, memory entries and recall records become the local
workspace's authoritative data. The workspace's previous originals are preserved
in `conversation_moved_messages`; its memory entries and recall records remain in
an inaccessible backup scope. Normal exports, memory lists and recall do not read
that backup. Historical window metadata, source device ids and import identities
remain unchanged, and old archive files cannot refill the old scopes.

The response contains `mouse` (the public registration), plus `moved` and `imported`,
each with `messages`, `memories` and `recalls` counts. The source becomes a body with
its current device key; existing bodies remain. Registration changes, including
ordinary `POST /api/mouse-bodies` additions, immediately rejudge that mouse's last
pushed windows, including rejected ones; members need not push their roster again.

A durable operation record is stored separately from the registration schema. If
writing fails, the request returns `500`; the data transaction rolls back and the
previous effective registration stays active. The saved registration file may
already describe the new origin. Restart or retry of the same request completes
that pending operation. While pending, other registration changes for that mouse
return `409`. A completed retry returns the saved counts without moving data again.
Startup failures emit a warning but do not stop the backend. This endpoint does not
copy workspace files, modify the chat-history endpoint or provide backup restoration.
Callers own file preparation and synchronization; the copy-workspace operation below
coordinates them with the origin change. Backend updates take effect after its next restart.

#### Copying workspaces between home and a member (backend only)

Both `device` and `direction` are required; unknown query keys return `400`.

- `GET /api/mouse-copy/candidates?device=<member>&direction=to_home` lists that member's workspaces,
  including `mouse`, `displayName`, `companion`, `state`, `clashes`, and `reason`.
  States are `new`, `clash`, `home`, or `blocked`. While awaiting the member it returns
  `202 { "pending": true }`; simultaneous requests share one command and results
  are cached for 30 seconds. The complete response, including clashes, is limited
  to 64 KiB. An oversized member command result or response returns `413` with
  `code: "copy_list_too_large"` and a readable error, never a truncated list.
- `POST /api/mouse-copy` accepts exactly `{ "direction": "to_home", "device": "member",
  "mouse": "mouse-id", "mode": "new", "target": null }` and returns `202 { "job": { ... } }`.
  Modes are `new`, `overwrite`, and `keep_both`; only overwrite takes a local
  workspace id as `target`. Repeating an in-progress request returns the same job;
  different parameters for that mouse return `409`.
- `GET /api/mouse-copy/:id` returns `id`, `direction`, `workspace`, `device`, `mouse`,
  `mode`, `target`, `state` (`running`, `done`, or `failed`), `step`, `error`
  (`{code,message}` or null), and `workspaceId` (the resulting workspace when done).
  `workspace` is null for `to_home`.

The backend token can select any member; a device key can select only its own
member. Phone, linked member-view, and window-scoped tokens are forbidden. A member
backend forwards these same three endpoints to home with its device key and allows
only its own device; a backend without a mousecrew home returns `409`.

Only the five workspace documents and non-`mousecrew-` skills are copied, not project
code. New and keep-both operations create an empty directory under `workspaceRoot`,
using the mouse id and then `-2`, `-3`, etc. if needed, and do not open a window.
New claims the source identity and makes the local workspace its origin; overwrite
claims that identity for the target, backs up replaced or removed files, retires
old handoffs, and starts fresh sessions in every idle local window. Old sessions
and backed-up originals remain available to their existing storage owners. A busy
window fails preconditions without changing the target.

Keep-both creates an unclaimed workspace named `<source name> (1)`, `(2)`, etc.,
without changing the source's identity or origin. Names of newly created workspaces
are trimmed and shortened at Unicode character boundaries to 120 JavaScript string
units, reserving room for each numbered suffix; the member's name is unchanged.
`mouse-copy.json` is atomically updated after each step and resumes unfinished work
on restart without creating another workspace. Member file conflicts, offline or
expired commands, and unsupported member versions fail before workspace creation
or origin replacement. Later write failures preserve completed steps for resumption.

For the reverse direction, `GET /api/mouse-copy/candidates?device=<member>&direction=to_member`
lists home-local workspaces with `workspaceId`, `mouse` (or null), `displayName`,
`companion`, `state`, `clashes`, and `reason`. States are `new`, `clash`, `there`
(already a registered body with that workspace), or `blocked`. It shares the same
30-second member-list cache, pending response, and 64 KiB response bound.
`POST /api/mouse-copy` then accepts exactly `{ "direction": "to_member", "device": "member",
"workspace": "home-workspace-id", "mode": "new", "target": null }`; overwrite uses
a workspace id on the member as `target`. A completed job's `workspaceId` belongs
to that member. New and overwrite claim the home-local source if necessary, register
the member as a body, synchronize the source, and create or adopt the member's workspace.
Overwrite backs up replaced or removed documents and skills, retires handoffs and
starts fresh sessions in idle local windows without transferring old sessions.
Keep-both leaves the source identity and sync baseline unchanged, assigns another
mouse to the member as its origin, and copies source documents into that mouse's
home files before creating `<source name> (1)`, `(2)`, etc. on the member.

The member's `mouse-copy-list` command advertises boolean `workspaceRoot`; a member
without this field is too old for `to_member` and returns `member_outdated` before
changes. `mouse-copy-create` and `mouse-copy-adopt` reuse the existing roster, session,
backup and synchronization owners. Repeating the same running home-workspace/member
request reuses the job and destination workspace id; other parameters return `409`.
An expired, lost or interrupted member command leaves this direction running with
`member_offline`; posting the same request issues a fresh command for the saved
workspace id. Home restart resumes the same persisted ledger; old rows without
`direction` are read as `to_home`. The existing `to_home` failure behavior is unchanged.

#### Home group view API (backend only)

An optional `group` in `home-bridge.json` enables a separate home-group view:

```json
"group": { "room": "sample-room", "name": "Example Crew", "members": ["Pilot", "Builder"] }
```

There are no default room, display name, or members. The object accepts only these three
keys: `room` and `name` are non-empty single-line strings of at most 200 characters;
`members` is an array of at most 200 non-empty names (at most 64 characters, no `@` or line
breaks). Invalid fields reject the whole bridge configuration without echoing their values.
Like other bridge configuration, changes take effect at the next backend start.

All four endpoints require the normal backend bearer token; scoped agent tokens cannot
read or send here. They never use the local group hub or its dispatcher/event stream.

- `GET /api/home-group` returns `{ enabled, connected, name, members, messages }`. `messages` is the newest 200 rows, `older` continues into `/api/home-group/history`.
  Without `group` (or without the bridge), it returns `enabled:false`, `connected:false`,
  `name:null`, and empty arrays. An enabled but disconnected bridge still returns its cache.
- `GET /api/home-group/events` is an independent SSE stream. Its first JSON data frame is
  `{ type:"snapshot", ...the GET response }`, followed by
  `{ type:"message", message }` and `{ type:"connection", connected }` frames. There are
  15-second comment heartbeats. Reconnect replaces the view with the new snapshot; there is
  no replay cursor. Message ids are stable within this backend's cache, not across restart.
- `POST /api/home-group/chat` accepts exactly `{ message, clientMessageId }` (text only).
  `message` must be nonblank, at most 100,000 characters; `clientMessageId` is 1–128 ASCII
  letters/digits/underscores/hyphens. The bridge sends only `{ message, room }` to home's
  `/api/group/chat`, never a sender or client id. Success returns `{ ok:true, clientMessageId }`;
  the matching incoming message carries that same id. A disconnected bridge returns 503;
  an already-pending client id returns 409; 200 unresolved sends fill the limit and return 429.
  Non-2xx home responses preserve their HTTP status and return only `{ error }` when a
  string error was readable from JSON, otherwise `{}`. Only this home endpoint reads error
  bodies: at most 16 KiB, error text at most 300 characters, with the request's token redacted.
  Network/timeout failures return a generic 502 with delivery unconfirmed. Never automatically
  retry an uncertain send: home may already have accepted it.
- `GET /api/home-group/attachment?path=<encoded /uploads/filename>` downloads on demand
  through the existing authenticated home connection. Only a single filename of letters,
  digits, underscores, dots or hyphens is allowed; `..`, query strings, external URLs and
  redirects are rejected. Response limit is 32 MiB. Bytes are returned as an attachment
  with `application/octet-stream`, `nosniff`, sandbox CSP, and no-store; this view does not
  prefetch or write files. This is independent of attachment prefetch for claimed windows.

When disabled, stream/send/attachment endpoints return 409 with `enabled:false`.
Messages are held only in memory, newest 500 in receipt order. The initial home history
(up to 200 across all rooms) seeds the selected room, without dispatching those old rows.
Subsequent rows come exclusively from `HomeInbox` observations after its existing pairing;
the view adds no deduplication. Other rooms and DMs never enter it. A row has
`{ id, sender, displayName, content, time, timeSource, system, attachments, orderRef }`, plus
`clientMessageId` only for the first matching echo. Display names prefer the upstream name,
then `senderNames`, then sender id. Historical `time` is the unchanged upstream `ts` (null
if absent), with `timeSource:"home"`; live time is the local receipt's ISO timestamp with
`timeSource:"local"`. `system` means sender id is `system`. Attachments expose only `name`
and the validated home `url`; order references retain the existing `{ id, revision, kind,
mentions }` shape. Existing message fingerprints do not include the new display fields.

Echo claims are registered before the POST, paired FIFO by exact text within the configured
room, and consumed once. Live matches require role `user` and a non-system sender;
history has no role and requires only a non-system sender. This intentionally cannot distinguish
an assistant's identical historical text after a lost live event. No person's id is hardcoded.
Claims expire after 60 seconds (covering a normal 15-second history poll), using the local clock;
expiry is pruned on intake/send, with at most 200 retained. Explicit HTTP rejection removes
the claim immediately; timeout/disconnect retains it until expiry because acceptance is unknown.
These are bounded correlation hints, not server-side idempotency keys. Restart loses pending
claims as well as the view cache; history repopulates the latter. Sends log only length/fingerprint,
and HTTP rejections only status/length, never body text or tokens. No desktop UI is included here.

#### Home-group interjection settings (backend only)

The bridge stores these settings atomically beside the backend database in
`home-group-settings.json` (0600). `GET /api/home-group/settings` reads the two
group records; `PUT` to the same path updates one record with
`{ "group": "home" | "app", "senders": [...], "fallbackMinutes": <positive integer> | null }`.
The server token can read and write, a phone token can read only, and a scoped
window token cannot access this route. Defaults are an App-group sender of
`human` and an empty home-group sender list, with a ten-minute fallback for both;
`null` disables the fallback.

For home group messages, a listed sender is steered into the visible active Pi or
Claude turn immediately. An unlisted sender is steered only when its configured
fallback has elapsed and a visible Pi or Claude turn is active. Hidden background turns,
approval waits, unavailable processes, and failed steering leave the durable item
pending; ordinary delivery remains unchanged when the fallback is disabled. A
successful steering delivery prepends the fixed reminder in
`kit/seat/home-interjection-message.md` and records only the window, count, mode,
and wait time in the logbook.

The App's own group uses the `app` record through the same runtime steering port.
The ordinary queued group delivery remains authoritative: a delivered interjection makes
that queued copy stale, while rejection, process loss, or an unavailable port leaves it
queued. A pending interjection holds only its correlated queued copy; unrelated work may
pass it, and an unconfirmed copy is released after 30 seconds rather than waiting forever.
Queued records re-read settings at least once a minute. Interjections delivered into an
App-group turn reply through that turn. Interjections delivered into a DM or another
visible turn queue one App-group follow-up per active round using
`kit/seat/app-group-followup-message.md`; an empty reply or `不回群` surrounded only by
whitespace, quotes, or punctuation posts nothing, wakes nobody, and is not filed as a group
reply. App-group attempts use logbook kind `app-group-interjection` and never record message
text. Constructing the dispatcher without the settings owner preserves the previous
queue-only behavior.

### Try it without any AI at all

Point an agent at `/bin/cat` and it becomes an echo bot — enough to watch a message travel
all the way through and an order walk the whole lane:

```json
{ "id": "echo", "transport": "local", "runner": "exec",
  "exec": { "command": "/bin/cat" }, "workDir": "/tmp" }
```

---

## The three kinds of crew member

Set `transport` per agent. Everything above this layer is identical for all three.

**`local`** — a CLI process on this machine, managed for you.
Runs on demand. Persistent runners stand down after one idle hour by default; each window can
turn that off to keep its process running. The session id remains, so the next wake resumes
the same conversation. Empty workspaces have no window entry or placeholder
runner. Three process runners:

`idleTimeoutMs` can replace the one-hour duration with a positive number. Missing, zero, or
negative values use one hour; only `idleShutdown: false` disables idle shutdown.

- `claude`: Claude CLI over newline-delimited JSON. Optional `cliCommand` is a non-empty
  command string for that roster entry; the desktop App persists the absolute executable it
  discovered. When omitted, the runner still invokes the literal `claude`, preserving the
  command-line server's existing PATH-based behavior.
- `pi`: Pi RPC with provider, model, session directory, extensions, and extra arguments. Optional
  `pi.command` selects the executable and fixed leading arguments (default `["pi"]`), while
  `pi.env` supplies string environment overrides to both the agent and Kimi quota processes.
  Without an explicit `sessionDir`, each window uses
  `<workDir>/.mousecrew/sessions/<window-id>/`; a relative explicit path also resolves from
  that window's `workDir`.
- `exec`: any command that reads one prompt on stdin and prints one reply, with no session continuity.

A workspace may store one `env` map for all of its Pi and Claude windows. The desktop-token-only
`GET`/`PUT /api/agents/:id/env` routes read or replace it; changing it restarts live windows after
their current work, while stopped windows use it on their next start. Names use uppercase letters,
digits, and underscores (not starting with a digit). `MOUSECREW_*`, `PI_MCP_CONFIG_MODE`,
`PI_CODING_AGENT_DIR`, `ELECTRON_RUN_AS_NODE`, `CLAUDE_CONFIG_DIR`, and `HOME` are reserved.
Phone and window-process tokens cannot read or write the values. `pi.env` remains the App's own Pi
connection environment and takes precedence over the workspace map.
In the desktop App, edit these variables at the bottom of a local window's settings; values are hidden by default.

Each local window owns `permissions: "ask" | "never"` and `kimiCu: boolean`; old roster
entries default to `ask` and `true`. Replacing the
mouse keeps these window values unless the replacement request explicitly changes them. In
`ask` mode Claude Code uses its stdio permission prompt. Pi automatically loads
the host approval adapter: `read`, `grep`, `find`, and `ls` run directly, while `bash`,
`powershell`, `edit`, `write`, and extension/MCP tools ask. `never` preserves the runners'
unattended behavior and does not load the Pi adapter.

Windows do not read Claude Code's own MCP configuration. A local window carries the App's own
servers, `kimi-cu` (below), and the external MCP entries that are enabled and checked for its
workspace. Claude starts with `--strict-mcp-config` and only the App's `--mcp-config`; whether
that also drops claude.ai account connectors and plugin servers is up to Claude Code. External
entries live in owner-only `external-mcp.json` beside the token file and are edited under
Global settings → MCP (`/api/mcp/external`).

On the first backend start after upgrading, the backend imports once from Claude Code, before
any window starts. Sources are local Claude and Pi windows (main, side, and collected side
windows) whose roster entry did not set the retired `localMcp: false`. For each, it reads the
account's `.claude.json` `mcpServers`, the workspace's `.mcp.json`, and the account's project
entry for that workspace, later sources winning. `${VAR}` and `${VAR:-default}` are expanded
with the window's child environment; unresolved ones are stored as written and logged by
variable name. Each server is checked for the workspaces whose windows carried it: same name
and identical definition becomes one entry, different definitions get `-2`, `-3`, ….
`kimi-cu`, invalid names, unsupported transports, unusable URLs, names already in the list,
servers beyond the list limit, and anything the list itself would refuse after expansion (an
empty command, say) are skipped one by one and logged by name and reason only; an unreadable
source file is skipped by path and error code. Servers the user switched off in Claude Code are
skipped too: names in the project entry's `disabledMcpServers`, and `.mcp.json` servers named in
`disabledMcpjsonServers` of the project entry, the workspace's `.claude/settings.local.json` or
`.claude/settings.json`, or the account's `settings.json`. Unapproved `.mcp.json` servers are
imported, since Claude Code already ran them for the App's non-interactive windows;
`deniedMcpServers` and managed settings are not read. The entries and a `claudeCodeImport`
marker are written in one atomic write, so the import never runs again, even when it found
nothing; if the list file itself is unsafe, nothing is written and the next start retries.
`GET /api/mcp/external` adds `imported: { count }` while a non-zero import is unacknowledged;
`POST /api/mcp/external/import-notice/seen` acknowledges it.

Pi always loads the exact `pi-mcp-adapter` `2.37.0` dependency from an absolute
path and an App-managed, owner-only config under the backend data directory. On the first
backend start after upgrading, files created by the old writer at
`<workDir>/.mousecrew/mcp/<window-id>-{claude,pi}.json` and its interrupted-write temp names
are removed; every other filename in that directory is left alone. The adapter's
peer range for `@earendil-works/pi-ai` is `^0.84.1 || ^0.85.0 || ^0.86.0 || ^0.87.0`, which
includes the desktop's Pi `0.87.0`. Its config runs in exclusive mode, so ambient adapter
config cannot add servers. Adapter approval is disabled; its proxy
and direct tools use the same host approval path described above. The adapter's batch script
tool is disabled because one outer script approval cannot represent each server and tool it calls.

When `/Applications/KimiCU.app/Contents/MacOS/kimi-cu` is executable (Windows: `kimi-cu.exe`
under `%LOCALAPPDATA%\Kimi Computer Use`, the older `%LOCALAPPDATA%\KimiCU`, or the directories
`KIMI_CU_WINDOWS_HOME` / `KIMI_CU_WINDOWS_EXE` point at) and `kimiCu` is on, the
App supplies `kimi-cu` with args `["mcp"]` to both runners, but only when the backend runs in
the account's own home (an isolated backend does not launch the account's KimiCU). Definitions
of it in Claude Code's configuration are not used. The closed-source binary is not bundled;
`GET /api/integrations/kimi-cu` reports `{ installed }` for the renderer.

Pi windows also own `autoCompact: boolean`, off by default. The switch is available when
Pi's model table reports a native context window of at least 1,000,000 tokens; an unknown
capacity is unavailable. Pi compacts a session itself, at a line derived from the model's context
window and Pi's own compaction settings; for a 1M window that line is out of practical
reach. With `autoCompact` on, the App loads a small Pi extension into that window's process
only. On session start and model selection, the extension checks Pi's own model registry
using the same capacity gate as the backend. Eligible models are presented to Pi with a
262,144-token window, so the session behaves like a 256k model under the same Pi settings
and Pi's own compaction does the rest. Smaller or unknown native windows stay unchanged,
including Codex's 272,000-token window, even if a stored switch is still on.
Under Pi's default compaction settings, which the App never changes, that line is 245,760
tokens; if the user has disabled Pi's auto-compaction or changed its reserve, the window
follows those settings exactly as a 256k model would. A session that already holds more than
262,144 tokens when its process starts keeps the model's own window, the process logs one
line saying so, and the switch takes effect from the next session. Nothing is written to the
user's Pi settings, other windows are unaffected, and Pi reports the 262,144 window for that
session. The seat endpoint returns `autoCompact` and a read-only `autoCompactAvailable`;
`PATCH /api/agents/:id/settings` refuses `autoCompact` with `auto_compact_unavailable` on any
other window. Both settings routes read the backend's existing Pi model source, without
saving capacities or migrating window configurations. A stored value survives a model
change and existing enabled Kimi 1M windows keep working; it takes effect only while the
native model window meets the shared threshold.

Every Pi window also asks the working model to write its own in-session compaction block at Pi's compaction hook. The extension reuses the current session context, model, and session id, adds the shipped `mousecrew-compact` instruction as one final user message, and writes a valid response under `<workDir>/.mousecrew/compact/<window-id>/`. Only the text before `## 手上的事·详情` enters the model context; the complete file and current session remain reachable through the appended bounded-recall locations, and Pi's native cut point retains the recent suffix. An overflow, oversized request, model failure, invalid response after three attempts, or file error returns control to Pi's native compaction without cancelling it, and the App shows the fallback as a compact progress row. Windows that explicitly load the Codex server-compaction extension do not load this path.

`PATCH /api/agents/:id/settings` accepts any non-empty subset of `permissions`, `kimiCu`,
`idleShutdown`, and `autoCompact`; the retired `localMcp` is rejected with 400. Changing `idleShutdown` re-arms or cancels the
current idle deadline without restarting the process. Other process-launch settings restart a
live idle process immediately and resume its session; a busy process finishes its current turn, then
restarts before queued work. An unspawned window remains unspawned. Pending requests appear as
`approval` events and in status while the state is `waiting_approval`; answer them through the
approval endpoint with `allow`, `deny`, or `allow_session`. The last choice auto-allows the same
built-in tool, or the same server plus MCP tool, only for that window's current process/session.
Abort cancels pending requests but keeps allowances already granted for the current session.
Exit, process restart, mouse replacement, and session changes cancel pending requests and
clear those session allowances.

Pi windows also load five background-command tools: `background_run`, `background_output`,
`background_input`, `background_list`, and `background_stop`. A run waits for up to 10 seconds
by default (configurable from 0 to 30); commands still running after that return a task id.
Output reads are incremental and include task status, exit code, byte offsets, and a private
log path. Input writes to a pipe rather than a TTY. Each window may run four tasks at once;
logs stop at 10 MiB, and normal session shutdown stops every task process group. Completed
tasks wake an idle Pi exactly once unless their final state was already read. While a task is
active, idle shutdown, settings restart, and graceful session rotation wait for it; the UI
abort action still interrupts only the current agent turn.

In `ask` mode, `background_run` asks for approval, and `background_input` asks with
`allow_session` scoped to that one task id. Reading, listing, and stopping this built-in
extension's tasks do not ask. Tools with the same names from any other extension still use
the normal approval path. Ledger and log files live under
`<workDir>/.mousecrew/background/<window-id>/`; the host claims that ledger and terminates
recorded process groups after an ungraceful Pi exit.

Pi windows also load `fetch_url` and `search_web`. `fetch_url` accepts public HTTP(S) URLs,
resolves and pins their public addresses, rechecks every redirect, extracts the readable body,
and returns Markdown capped at 50,000 characters with an explicit truncation marker. It does
not run page scripts or carry login state; login-only and client-rendered pages need a browser
tool instead. In `ask` mode it requires approval, and `allow_session` covers that tool for the
current process/session. A same-named tool from another extension does not inherit that policy.

`search_web` does not require approval. With `kimi-coding`, it sends the query through the
signed-in subscription and returns titles, source URLs, dates, and snippets. It calls the
undocumented `https://api.kimi.com/coding/v1/search` endpoint used by KimiCLI, but identifies
itself as `mousecrew`; the private contract may change. With `openai-codex`, the extension adds
Codex's provider-side
`web_search` declaration, so the model searches directly and no local `search_web` execution is
shown. Other providers report that the current subscription does not include search; there is
no API-key or third-party fallback. Provider tokens are read from Pi's authentication registry
at call time and are never included in tool output.

### Importing web conversations

`kit/import/` recognizes a web export by its content. Each provider has one descriptor (how
to recognize one conversation, its id, title and times, and how to flatten it), and one generic
reader lists conversations through those descriptors, keeping each one's byte range so a chosen
conversation is re-read alone. Tree-shaped exports (ChatGPT, DeepSeek, Grok) import only the
branch the user last kept. A file no descriptor accepts is read as one generic conversation
(JSONL or JSON-array records with roles, otherwise labeled Markdown or plain-text turns), or
rejected. The desktop main process merges several chosen files into one newest-first, paginated
list with an estimated token count. The Claude flattener preserves text, attachments, and
textual tool records. The selected conversation can be written as either a Pi v3 session
or a Claude Code JSONL session. Both writers take their destination directories explicitly,
preserve exported text as alternating user and assistant messages, and refuse to replace an
existing session file. Import planning compares the estimate with a required context window;
an oversized Claude Code conversation can prepend a compact summary and retain its recent
original messages. Prompt construction is local and does not call a model.
Claude Code and Codex session scanners list local CLI conversations without changing them.
Both scanners read bounded file samples and return newest-first pages with file metadata.

**`remote`** — a CLI on another machine.
Run `bin/mousecrew-worker.js` there; it dials out, so the other machine needs no inbound
port. Use it when the work is physically tied to a box — a build toolchain, a key, a device.

```bash
MOUSECREW_URL=http://server:8787 MOUSECREW_TOKEN=... \
  node bin/mousecrew-worker.js --agents frontend --workdir ~/myapp --cli claude
```

**`terminal`** — an interactive window you are also using.
Messages are typed into the window as if you had typed them. You can watch the work happen
and interrupt mid-thought. Needs [tmux](https://github.com/tmux/tmux),
[cmux](https://cmux.com), or [Paseo](https://github.com/getpaseo/paseo), plus one sidecar
process on that machine:

```bash
node bin/mousecrew.js identity scout   # outside tmux, also pass --window <full-terminal-id>
node bin/mousecrew-sidecar.js          # anywhere on the same machine
```

[docs/TERMINAL.md](TERMINAL.md) covers what a window buys you over headless, how busy
is decided, why messages expire, and what an adapter is and is not responsible for.

| | local / remote | terminal |
|---|---|---|
| Available when your laptop is closed | yes | no |
| Can you interrupt mid-task | no | yes |
| Busy delivery | queued | one forced attempt after 10 minutes, then expires |
| Lifecycle managed by | mousecrew | you |

When a terminal window becomes idle, consecutive group messages for that crew member are
combined into one injection and one response cycle. A direct message normally remains a
separate delivery so its receipt stays unambiguous. The exception is expiry: direct messages
for the same agent that expire together share one forced injection, while each keeps its own
receipt. Set `delivery.batchGroup` to `false` to return group traffic to one message per pass.

By default, a message held back by a busy window for ten minutes gets one forced delivery
attempt. This intentionally interrupts the agent once rather than let a continuously busy
window miss every message. A failed forced attempt is not retried; it expires after the
two-minute `delivery.forcedGraceMs` window. Set `delivery.forceOnExpiry` to `false` for the
previous expire-without-interrupting behaviour.

For a terminal agent using Claude Code, set `terminal.inputBox` to `"claude-code"`. The
sidecar then delays an otherwise-ready delivery while input text is still changing, and
releases it after `delivery.draftQuietMs` (two minutes by default) without changes. Forced
delivery waits at this gate for at most `delivery.forcedDraftHoldMs` (90 seconds by default).
An unrecognised screen layout fails open, so a different CLI or TUI update behaves exactly
as if input-box detection were disabled.

Terminal agents can also opt into activity hooks and session-rotation reminders. Claude
Code `SessionStart`, `UserPromptSubmit`, and `Stop` hooks record the exact window, session
id, transcript, and current busy/idle state in one per-agent record. Matching hook activity
wins; without it, delivery falls back to the configured screen marker. Current Claude Code
does not show a reliable marker throughout streamed output, so install all three hooks for
reliable back-pressure. A `SessionStart` record also enables `terminal.rotation`;
mousecrew never guesses which recent file belongs to a window. Rules can watch the latest
Claude-style context-token usage, count literal marker lines, or use both (either limit
triggers). Reminders keep waiting for an idle, draft-safe window without expiring, forced
delivery, or batching, and the sidecar rechecks the recorded window and session immediately
before injection. They point to today's handoff file but do not rotate the session
automatically. See [the terminal guide](TERMINAL.md#optional-session-rotation-reminders)
for the hook and roster configuration.

Local programs can wake a terminal agent without an API token by setting
`delivery.wakeDir` and atomically moving a small JSON request into that directory. A request
contains `agent`, a deduplication `key`, `content`, and an optional `sender`. It is only a
prompt to look elsewhere, not a data transport: wakes wait for an idle window, never use
forced delivery, and do not produce receipts. The directory is mode `0700`; this mechanism
has no authentication of its own and is suitable only for programs running as the same
local user.

```sh
tmp=$(mktemp ./state/wake/.request.XXXXXX)
printf '%s\n' '{"agent":"scout","key":"build-42","content":"check the local build","sender":"build"}' > "$tmp"
mv "$tmp" ./state/wake/build-42.json
```

Message body text longer than `delivery.inlineLimit` (600 characters by default) is written
to a private `0600` file beside the sidecar state. The terminal receives the first part, the
file path, and an instruction to read the full text before replying. If that file cannot be
written, the sidecar injects the complete text instead of dropping or silently truncating it.

---

## One agent, one repo

The rule that keeps this usable past week one:

1. **One agent, one repo.** Each agent works in its own tree.
2. **One writer.** Frontend work goes to the frontend agent — even when the backend agent
   is free and it is only a one-line change.
3. **One merge per order.** Who reviews and who merges is set on the order's delivery flow —
   one reviewer, one merger, whichever workspace or person that is.
4. **Deployment trees are read-only.** They fast-forward. Nobody writes in them.

Rules 1–3 are enforced by this codebase — a misdirected assignment comes back `409` with a
list of who does own that repo, and a transition by anyone other than the order's copied
reviewer or merger comes back `403`. Rule 4 is yours to keep.

Why this matters is in [docs/OWNERSHIP.md](OWNERSHIP.md); the short version is that a
person editing unfamiliar code hesitates and an agent does not. Two agents in one tree will
each complete their own half of the same file, confidently, and you get to work out which
half is real.

---

## Design notes

Things that look like small details and are not. Each of these replaced a version that
failed quietly rather than loudly.

**One write path for group messages.** Every message goes through a single function that
writes the database, the archive, and the live stream. A previous version had seven write
sites and three spellings of one agent's name — and a reader concluded the system was
running agents that had been retired months earlier. Wrong beliefs about your own topology
cost more than duplicate rows.

**Normalise before you compare.** An agent has an id, a display name and aliases. Compare
raw strings and "don't wake the sender with their own message" silently never fires: the
agent wakes itself, replies, and wakes itself again.

**Prefix collisions are refused at startup.** `@arch` matches inside `@architect`, so a
roster containing both is rejected before the server binds. A crew member that wakes for
messages addressed to someone else reads as flakiness, not as misconfiguration.

**Deliver twice before dropping once.** There is no de-duplication window on dispatch. A
previous "ignore a second mention within 120s" rule swallowed genuinely different messages
in busy discussions, and the sender had no way to know.

**Check the door before doing the work.** Order transitions validate legality *before*
running any git subprocess. The endpoint is reachable by anyone holding the token, and a
synchronous fork stalls the entire event loop, not just that request.

**Never store a claim as a fact.** The commit hash is recorded as claimed; the file list is
derived from git or left null. Storing a self-reported list in a column named
`files_changed` does not make it true — it just moves untrusted data somewhere it looks
official and destroys the only use it had.

**Fail open when you might drop work; fail closed when you might leak.** A wake-up whose
freshness cannot be checked is delivered anyway (waking twice is annoying; silence means
work sits untouched). A request whose token cannot be verified is refused. Same codebase,
opposite defaults, both deliberate.

**Turns remaining, not percent full.** An agent at 60% growing 15k per turn has five turns
left. One at 75% growing 2k has twenty-five. Sorted by percentage you help the wrong one.

**Local time in logs.** A timestamp in a timezone the machine does not use makes a healthy
job look like it died hours ago. That cost an investigation once already.

---

## API

All endpoints require `Authorization: Bearer <token>`. There is no grace mode. The server token
retains access to every endpoint. A local window process receives a separate in-memory token that
can call only its five MCP endpoints and the order, thread, meeting, and status routes used by the
crew tools; every other route returns 403, and a stopped process's token returns 401. The window
environment exposes this scoped token and backend URL for the `mousecrew` CLI, but not
`MOUSECREW_CONFIG`.

| | |
|---|---|
| `GET /api/group/events` | live stream (SSE) |
| `POST /api/phone/codes` | issue one ten-minute, one-use phone pairing code, optionally labelled with the phone app's `origin`, `name`, and `homePhoneId` (desktop token only) |
| `POST /api/phone/pair` | exchange a pairing code for a phone-specific bearer token (no token) |
| `POST /api/device-pair/codes`, `POST /api/device-pair/pair` | issue a home joining code (desktop token); exchange it for device and viewing keys (no token) |
| `POST /api/device-link/join`, `POST /api/device-link/leave`, `GET /api/device-link` | join, leave, and inspect the local device link (desktop token) |
| `GET /api/device-link/connection` | read the matched link's home address, name, and viewing key (desktop token only) |
| `POST /api/device-link/offer` | forward this member's door address and viewing key to its home (desktop token only) |
| `POST /api/device-offers` | submit a member offer (device key only) |
| `GET /api/device-offers`, `DELETE /api/device-offers/:id` | list or delete in-memory member offers (desktop token only) |
| `GET /api/phone/phones`, `DELETE /api/phone/phones/:id` | list (with each phone's `origin`/`homePhoneId`) or revoke phone keys (desktop token only) |
| `POST /api/phone/offers`, `GET /api/phone/offers`, `DELETE /api/phone/offers/:id` | hand a phone the card for another device / read its own cards / drop one of its own |
| `GET /api/browser/owner` | current App browser owner and pending-release state |
| `GET /api/group/history?limit=` | backfill after a gap — how clients recover, not a convenience |
| `POST /api/group/chat` | a human speaks |
| `POST /api/group/post` | an agent replies |
| `GET`, `POST /api/meetings` | list / create meeting rooms; list rows include `nextSpeaker`, `conclusion`, and `closing` |
| `GET`, `POST /api/meeting-requests` | list pending requests / file a request without waking members |
| `GET /api/meeting-requests/resolved?limit=`, `GET /api/meeting-requests/:id` | list recent decisions / read one request from the authoritative request table |
| `POST /api/meeting-requests/:id/approve`, `/reject` | approve into a room / reject and notify the requester |
| `POST /api/meetings/:id/members`, `DELETE /api/meetings/:id/members/:windowId` | add / remove a window |
| `GET /api/meetings/:id/history`, `/events` | room history / live SSE |
| `POST /api/meetings/:id/chat`, `/post` | a human speaks / a member replies |
| `POST /api/meetings/:id/pause`, `/close` | pause ordered turns / select a member to write minutes and end |
| `POST /api/meetings/:id/end`, `/archive` | initiator-only end with a conclusion / append a later archive section |
| `GET`, `POST /api/project-tree/projects` | list / create project-document folders |
| `GET /api/project-tree/projects/:project/documents/:document` | read raw Markdown and its confirmation state |
| `POST /api/project-tree/projects/:project/documents/:document/confirm` | confirm the exact document hash the human viewed |
| `GET/POST /api/orders` | 查询 / 创建；`project_id` 可选，`assignee` 可写窗口 id 或工作区名；写工作区名且该工作区没主窗时必须带 `thread`，明确副窗 id 可不带。查询要么带 `limit`（每页最多 200）按页读、翻页带回包里的 `nextCursor`，要么带 `ids=A-1,B-2`（只回这几张，最多 200 个，不跟别的筛选一起用）、`open=1`（只回没到终态的）或 `thread`（只回一条线的）；别的读法 400 `list_needs_page`。`brief=title` 每行只回 `id`、`title` |
| `GET /api/projects`, `GET /api/projects?archived=all` | list active projects / include archived projects |
| `GET /api/projects/candidates` | return `{consent,candidates,skipped}` for unregistered Git repositories |
| `PUT /api/projects/discovery-consent` | store `{ "allow": true|false }` and return `{consent}` |
| `GET /api/projects/folder-scan?root=` | scan a folder up to 3 levels deep for repositories: `{root,rootIsRepo,candidates,attachedCount,unreadableCount,truncated}` |
| `POST /api/projects` | create through the shared project gate (`name`, optional `prefix`, `folder`, `description`, `repo`) |
| `PATCH /api/projects/:id` | change `name`, `prefix`, and/or `description`; the folder name does not change |
| `POST /api/projects/:id/archive` | archive or restore with `{ "archived": true|false }` |
| `POST`, `DELETE /api/projects/:id/repos` | attach / detach this machine's repository with `{ "path": "..." }`; window tokens may attach with `POST` but may not detach with `DELETE` |
| `GET /api/orders/:id` | one order with timeline, logs, and immutable review snapshots |
| `POST /api/orders/:id/transition` | 跳转状态；可带 `commit_hash`、`git_branch`、有值的 `force_reason`；审计决定带 `audit_revision` |
| `POST /api/orders/:id/delivery` | 用 `actor`、`commit_hash`、`note` 替换未冻结的候选提交/分支；可带有值的 `force_reason` |
| `POST /api/orders/:id/pause` `/resume` `/assign` | 挂起、放回和改派；改派的负责人可写窗口 id 或工作区名 |
| `POST /api/orders/:id/unfreeze` | withdraw a frozen review version and return it for changes |
| `POST /api/orders/:id/logs` | 追加一条工单日志；留言可带 `to: [name, ...]` 点名通知窗口 |
| `POST /api/orders/restart-done` | assert restart completion and close named `ids`, or everything eligible; humans, the order's merger, and its finisher may close the batch, while a dispatcher may close only work it dispatched to another mouse; verify configured deployment trees first |
| `GET/POST /api/threads` | 查询 / 开线；查询须带 `limit`（每页最多 200）/ `cursor`、`thread=`（按名字，可重复）或 `counts=project`，否则 400 `list_needs_page`。翻页带回包的 `nextCursor`；`unassigned=1` 只回没挂项目的线，按页和按名字都认，不能跟 `project` 一起带，计数不认。筛法展开超过 SQLite 的 500 支 UNION 时回 400 `bad_request`，说明支数和收窄方法 |
| `GET /api/threads/:name` | one thread with its plan and log (plus `asks`, the unclosed asks on it) |
| `PATCH /api/threads/:name` | set one field — `plan` and `snapshot` are refused here by design |
| `POST /api/threads/:name/log` | append a line; must declare one intent (`check` with `evidence`, `plan`, or `no_plan_change`) |
| `POST /api/threads/:name/plan` `/plan/:n/uncheck` | rewrite the plan, un-tick |
| `POST /api/threads/:name/plan/:n/check` | refused with `use_log_check`: tick through `POST /log` with `check` and `evidence` |
| `POST /api/threads/:name/promote` `/demote` | public threads: discussing to building (with a design doc or a project and map item, plus a plan), and back with a reason |
| `POST /api/threads/:name/start` `/tick` `/close` | private threads: start, finish this step, mark complete |
| `POST /api/threads/:name/finish` | the only road to `done`; requires a snapshot |
| `POST /api/threads/:name/archive` | soft delete; needs a reason if there is no snapshot |
| `POST /api/threads/:name/asks` | (generic build only) ask her a question — machine token only; pauses the optional order in the same transaction |
| `GET /api/asks` | 查询问话，`state=` 默认 open,replied，另认 `project=`、`thread=`、`include_archived=1`；state 含 closed 须带 `limit` / `cursor` 按页读，否则 400 `list_needs_page`。按 `id=` 读照旧，不带 state 仍只回没收口的 |
| `POST /api/asks/:id/reply` | her reply — server/phone auth only; dms `to` (default asker) and `cc` |
| `POST /api/asks/:id/close` | machine closes; resumes the held order if it is still paused by this ask |
| `GET /api/maps/:project` | 带 `root=1` 看进度、`parent=<id>`（空是根）看一层、`item=<id>` 看一项；不带视图回 400 `map_needs_view`，不再整棵回地图 |
| `GET /api/thread-watches` | `open=1` 看开着的，`ended=1&limit=<n>` 按页看结束的；翻页带 `cursor`，不带视图回 400 `watches_needs_view` |

On the generic build the old `needs_human` column no longer stores anything: the first boot
folds every non-empty line into an open ask (asked_at = that thread's updated day, marked
estimated), empties the column once, and afterwards the field is derived — reads join the
thread's unclosed asks, and `PATCH needs_human` diffs the new value against them (kept lines
untouched, missing lines closed, new lines opened). With a bridge none of this runs — the
column stays the server's business.

`GET /api/main-agent` reads the current main-agent setting and resolves its one non-side
window from the live roster. `PUT /api/main-agent` writes `{ "workspace": "<workspace id>" }`
atomically beside the database; `{ "workspace": null }` clears it. The response distinguishes
`missing`, `invalid`, `unknown_workspace`, `no_window`, and `ambiguous`. The ask board and
`POST /api/main-agent/side-window` share this owner, so a setting or roster change takes
effect without restart. The side-window endpoint accepts `{ "thread": "<main thread>" }`;
it returns the existing window, resumes a collected one, or creates the generic/local or
self-use/home branch and opens it. A full workspace returns 202 and a request-only row in
`GET /api/side-windows.queued`; it opens from the same FIFO when a seat frees.

| `GET /api/agents/status` | every crew member; local windows include current-session successful Pi `compactions` (Claude stays `0`), `quota` snapshots (below), status detail (`activity`, `turn`, `process` — see the capability `agent-status-detail`), and a stable `avatarRevision` for their window avatar; bridged entries alone add `residence` (`device`, device-key `name` or `null`, `mouse`, `kind`, `thread`, `collected`), resolved from the home's current in-memory roster |
| `GET /api/profile` | read the desktop profile `name`, stable content `version`, and `avatarRevision` (or `null`); server and phone keys may read it, scoped window keys may not; avatar bytes are not included |
| `GET /api/profile/avatar` | read the desktop avatar as `image/png` bytes, or 404 when absent; server and phone keys may read it, scoped window keys may not |
| `GET /api/integrations/kimi-cu` | whether the canonical KimiCU executable is installed |
| `GET /api/files/locations` | live workspace locations plus the configured projects folder |
| `GET /api/files/directory?location=&path=` | list one directory level through a bounded relative path |
| `GET /api/files/file?location=&path=` | read a bounded text or image preview, or binary metadata |
| `GET /api/files/image?location=&path=` | read one image's original bytes (png/jpeg/gif/webp, up to 20 MB) |
| `POST /api/preview` | issue a ten-minute `/preview/<id>` URL for one .html/.htm file (desktop token or phone keys); the address itself is the key — `GET /preview/<id>` needs no token and serves the bytes under a sandboxed CSP |
| `GET /api/workspaces` | workspaces with their current window id lists, `lockedMouse` display name when configured, `companion` (whether the workspace's settings turn the companion switch on) and `defaultCompactKind` (the handoff mode a new main window of that workspace gets) |
| `PATCH /api/workspaces/:id` | update `displayName`, `mouseName`, `conversationRelay`, or boolean `companion`; enabling companion returns 409 without changes for locked workspaces; otherwise, including workspaces with a home identity, it immediately allows multiple main windows and exposes `activeMain` and relay settings. Disabling requires at most one main window, clears that workspace's active-window and Telegram routing memory, and retains stored relay settings without using them. More than one main returns 409: `这个工作区开着 N 扇主窗，先关到只剩一扇再关陪伴。` |
| `GET /api/workspaces/:id/docs` | status for `system`, `user`, `base`, `claude`, and `agents`: file name, presence, empty/bytes, symlink/readability/type/size-limit state, CLAUDE pointer state, and whether the base currently comes from the workspace or App |
| `GET /api/workspaces/:id/docs/:key` | read one complete workspace document; `base?source=app` reads the shipped base prompt; missing, unreadable, non-file, or over-256-KiB files fail without returning a partial body |
| `PUT /api/workspaces/:id/docs/:key` | replace one document from `{ "content": "..." }` (UTF-8, 256 KiB max); non-empty old content is first backed up under `.mousecrew/doc-history/`, then a same-directory temporary file is atomically renamed; phone and scoped window tokens are forbidden |
| `DELETE /api/workspaces/:id/docs/:key` | remove one workspace document (the `base` key thereby restores the App version); non-empty old content is backed up first, missing is an idempotent success, and phone/scoped window tokens are forbidden |
| `POST /api/workspaces/:id/windows` | create a same-workspace window with a server-generated stable id; locked workspaces ignore launch overrides and allow one window |
| `POST /api/agents/:id/session/rotate` | queue a local session wash after current, queued, approval, and background work; inspect status for verified/failed. `{"force": true}` opens an empty session immediately (emergency: no handoff, queued messages carry over, busy/collected refused) |
| `POST /api/agents/:id/session/new` | run the App session wash while idle; busy agents return 409 |
| `GET /api/agents/:id/sessions` | list one local agent's current and previous sessions, newest activity first |
| `POST /api/agents/:id/session/switch` | resume a listed idle session by `localSessionId`; unknown sessions and active turns are refused |
| `GET /api/agents/:id/seat` | read one seat's normalized runner, workspace, context, and session-directory configuration |
| `GET /api/agents/seats` | every window's seat in one request, keyed by window id; each value equals `GET /api/agents/:id/seat` for that window (older backends answer 404) |
| `GET /api/agents/:id/env` | read the window's workspace environment map and validation rules with the desktop token only |
| `PUT /api/agents/:id/env` | replace the workspace environment map and restart that workspace's live windows; phone and window-process tokens are forbidden |
| `PATCH /api/agents/:id` | rename a window without changing its stable id, directory, runtime, or sessions |
| `PUT`, `GET`, `DELETE /api/agents/:id/avatar` | atomically store, read, or clear a token-protected PNG window avatar |
| `POST /api/agents/:id/archive` | verify and archive one idle window, then remove its roster entry and direct-message rows |
| `POST /api/agents/:id/session/adopt` | attach an imported session to an idle matching runner |
| `PUT /api/agents/:id/mouse` | assign or replace a local seat's Pi or Claude brain; locked workspaces update their workspace-owned config while preserving persona settings |
| `PATCH /api/agents/:id/settings` | change `permissions`, `kimiCu`, `idleShutdown`, and/or `autoCompact` for a local window |
| `POST /api/agents/presence` | terminal agents report themselves |
| `POST /api/agent/:id/chat` | direct message to one agent; a busy persistent Pi or Claude window replies `{ ok: true, interjected: true }` when the App message was written into its visible private turn. Hidden background and group turns keep it queued for its own private turn. Local windows also accept `delivery: "group"` or `delivery: "lifetick"` for a visible-reply background turn; those remain queued |
| `GET /api/agent/:id/commands` | current slash commands for a local Claude or Pi window as `{ known, commands }`; reading an unstarted Pi window does not start it |
| `POST /api/agent/:id/command` | send one exact slash command to a local Claude or Pi window; shell-owned session/model commands and Pi extension commands are rejected. Busy Pi prompt/skill/template commands interject into the active turn and settle from their matching Pi prompt response id; busy Claude commands remain queued, and local Claude command output is persisted and streamed as `command-output` rather than an assistant reply |
| `POST /api/agent/:id/shell` / `POST /api/agent/:id/shell/abort` | run or stop one non-interactive `/bin/sh -c` command in a local Claude or Pi window's workspace; output is bounded and streamed as `shell:start`, `shell:output`, and `shell:done`, then raw bounded output is persisted and broadcast as `command-output` while the formatted result is prefixed to the next ordinary direct message |
| `GET /api/agent/:id/todo` | current session todo list, update time, completed-turn count, and last reminder time |
| `GET /api/agent/:id/attachment?path=` | read one file from that window's managed DM upload directory |
| `GET /api/agents/events` | one live stream for every window on this backend: each event is the per-window event plus `windowId` and one machine-wide `seq`, with text that keeps arriving for one turn coalesced every 50 ms; `hello`, `turn` snapshots and `stale` records, and `?server&since` gap replay, are described under [One live feed for every window](#one-live-feed-for-every-window-agent-live-feed) |
| `POST /api/agent/:id/approval/:requestId` | answer a pending tool request with `allow`, `deny`, or `allow_session` |
| `POST /api/agent/:id/abort` | interrupt the current Pi or Claude turn without clearing queued messages |
| `POST /api/agent/:id/restart` | restart one persistent local agent's process (a wedged one included, no waiting on timers): the old process must exit before the new one starts, the session is resumed, and a running turn is settled the process-exit way. Replies `{ ok, interrupted }`; `{ ok: false, reason: 'no-persistent-process' }` (409) for a per-turn runner. The runtime also answers `{ ok: false, reason: 'destroyed' }` when the agent has already been torn down (the route layer 404s first, so this is only seen by in-process callers) |
| `POST /api/agent/:id/wake` | bring a persistent local agent's process up without sending a message or opening a turn; never kills anything. Replies `{ ok: true }`, or `{ ok: false, reason }` with `no-persistent-process` (409), `already-running`, `already-starting`, or `restarting` (a replacement start is owed and the old process has not exited yet); the runtime also answers `destroyed` after teardown (in-process callers only, the route 404s first) |
| `GET /api/dm/events`, `/api/dm/pending`, `POST /api/dm/:id/post`, `/ack` | the DM lane |
| `GET /api/usage?from&to&by=agent\|model\|day` | per-model-call usage sums (see 「How much did we use」 above); the `listPriceUsd` figure is price-list arithmetic, not money charged |
| `WS /ws/bridge?token=` | remote workers |

### Subscription quota snapshots

Both `/api/agents/status` and `/api/agents/:id/status` include `quota` for local windows:
`{ provider, billing, windows, observedAt, now }`. `provider` is `codex`, `claude`, `kimi`,
or null; `billing` is `subscription`, `metered`, or `unknown`. `windows` retains the existing
`{ minutes, usedPercent, resetsAt }` shape. `observedAt` is the backend's ISO time when the
sample was read (null when none exists), and `now` is its current ISO time for clock sampling.
The renderer takes the provider identity from this status, not from a window having spoken.
Older backends without `quota` continue to use the existing stream-only display.

`QuotaStore` is the only durable writer, owning `quota-snapshots.json` beside the backend
database: `{ version: 1, samples: [{ provider, windows, observedAt }] }`. Atomic owner-only
writes preserve the newest sample per provider; older or equal timestamps cannot replace it.
Invalid records and read/write failures are logged without credentials. No database tables
or credentials are added. Claude windows select Claude's sample; Pi `openai-codex` and
`kimi-coding` select Codex and Kimi. Other explicit Pi providers are metered; unspecified
providers remain unknown. All windows for a provider share its saved sample.

Runtime quota events pass through this owner before the existing `quota` SSE event, which
also carries `observedAt` and `now`. Kimi refreshes on backend startup when Kimi windows exist,
without creating runtimes or changing window states, as well as after turns. Startup and
the Pi runner share `getKimiQuota` for command/environment selection and the same source's
60-second request deduplication; cached results retain their original timestamp. Failure
keeps the older sample and its age. Claude and Codex still rely on their existing CLI/header
signals; no new upstream polling or guarantee about their event frequency is introduced.

### Read-only file browser protocol

All `/api/files/*` routes require the normal Bearer token. `GET /api/files/locations` reads the
current workspace roster on every request, so a workspace created while the server is running
appears immediately. It returns opaque location ids rather than filesystem roots:

```json
{"locations":[
  {"id":"workspace:companion","kind":"workspace","workspaceId":"companion","name":"Companion"},
  {"id":"projects","kind":"projects","name":"Projects"}
]}
```

Pass one of those ids as `location`. `path` is a relative path within that location; omit it or
send an empty string to list the root. Absolute paths and any `..` segment are refused. The
server resolves real paths before access: a symlink whose target remains inside the selected
location works, while a symlink outside it returns `403 outside_root`. A workspace root may
itself be a symlink because its resolved directory becomes that location's boundary. The server
also binds each read or listing to the file or directory it actually opened; if the path is
replaced concurrently and no longer names that object, it returns `409 path_changed`.

Two further locations work on the same routes without ever appearing in `locations()`: `disk`
(rooted at `/`) and `home` (rooted at the server process's home directory) — that is how the App
reads a path a mouse sent it anywhere on that machine. Everything else is unchanged: the same
boundaries, symlink resolution, `.mousecrew/` protection, credential filenames (`.credentials.json`
included), and sanitized errors. The server's own secrets — its token file, phone key file,
home-bridge token file, and the whole data directory — answer `403 protected_path` from every
location, symlinks included.

Two more unlisted locations serve attachments: `upload:<window id>` (rooted at that window's
own upload directory) and `upload:group` (the App's own group uploads). They exist so an
attachment card can be opened exactly like a file path: both accept the stored absolute path
(it is converted into a root-relative one) or a relative path. Paths outside the root — `..`
segments, another window's uploads, ordinary files in the work directory, the data directory's
tokens and databases — are refused as before, with errors that never carry absolute paths.
Reading an attachment's absolute path through `disk`, `home` or `workspace:<id>` stays
`403 protected_path`; only these two locations open `.mousecrew/` for their own roots.

For HTML there is also a preview address: `POST /api/preview` with `{ location, path }` (the desktop
token or phone keys — not scoped agent tokens) returns `{ "url": "/preview/<id>", "expiresAt": "<ISO>" }`. The id is 128
random bits and the address is its own key: `GET /preview/<id>` needs no token, works for ten
minutes, and can be opened repeatedly. Every open re-checks the path and re-reads the bytes (so a
file swapped for a protected symlink after issue just 404s), capped at 20 MB, and the bytes come
back under their own CSP (`sandbox allow-scripts`, no network, no framing, no forms, no navigation)
so the page's inline scripts run but it cannot reach anything. Expired or unknown ids return a
plain-text 404 without any path.

`GET /api/files/directory?location=workspace%3Acompanion&path=src` returns one level only:

```json
{
  "location":"workspace:companion",
  "path":"src",
  "entries":[
    {"name":"lib","kind":"directory","size":192,"modifiedAt":"...","restricted":false,"symbolicLink":false},
    {"name":"server.js","kind":"file","size":9301,"modifiedAt":"...","restricted":false,"symbolicLink":false}
  ],
  "total":2,
  "returned":2,
  "truncated":false
}
```

Directories sort before files, then each group sorts by name. Dotfiles are included. A response
contains at most 200 entries, which keeps the Finder-style console view bounded rather than
turning it into a directory-download endpoint; `total`, `returned`, and `truncated` make the
cut visible.

`GET /api/files/file?location=workspace%3Acompanion&path=SYSTEM.md` returns common source,
Markdown, JSON, log, and other UTF-8 text as `type: "text"`, `encoding: "utf8"`, and `content`.
A NUL byte makes a file binary even when its extension looks textual. PNG, JPEG, GIF, and WebP
are recognized from their bytes rather than their names and return `type: "image"`, the detected
`mimeType`, `encoding: "base64"`, and the original bytes in `content`. Other files return
`type: "binary"`, MIME type and metadata without `content`. Reads return at most 256 KiB so one
console view stays responsive; text and image responses include total `size`, `returnedBytes`,
and `truncated`. A truncated image is preview bytes, not a complete decodable image.

`GET /api/files/image?location=workspace%3Acompanion&path=logo.png` serves one image's
original bytes with the detected `Content-Type` (png/jpeg/gif/webp, recognized from the magic
bytes, not the name), `X-Content-Type-Options: nosniff`, and `Content-Security-Policy:
default-src 'none'; sandbox`. The bytes come from the same verified open that passed the
boundary checks — the path is never reopened — and a file that shrinks mid-read fails with
`409 file_changed` instead of serving half an image. Files over the 20 MB limit return
`413 too_large` with the file size and the limit; anything that is not one of the four image
types returns `415 not_image`. All other failures (unknown location, missing path, protected
`.mousecrew/`, outward symlinks) match `GET /api/files/file` exactly.

The `.mousecrew/` directory is never readable because it contains runtime state and tool tokens.
Listing its parent includes the entry with `restricted: true`; listing or reading its physical
contents through any symlink returns `403 protected_path`, including when `.mousecrew` is itself
a symlink inside the workspace. Only regular files can be read. Directories, FIFOs, sockets, and
devices return `400 not_file`; type checks happen before a non-blocking open and are repeated on
the opened descriptor. These APIs have no write, delete, rename, or create method and never log
file contents.

The file browser additionally denies credential-looking names, case-insensitively, through both
the preview and whole-image APIs (`403 protected_path`):

- `.env` and `.env.*`, except the exact example names `.env.example`, `.env.sample`, and
  `.env.template`. Environment-specific names such as `.env.production.example` remain blocked.
- `auth.json`, `credentials`, `credentials.json`, `.netrc`, `.npmrc`, and `.pypirc`.
- `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `id_ecdsa_sk`, and `id_ed25519_sk`.
- Names ending in `.pem`, `.key`, `.p12`, or `.pfx` (even if a particular file is public).

The parent listing still includes their names, sizes, and modification times with `restricted: true`.
A matching directory is also restricted in its entirety: it cannot be listed, and its descendants
cannot be read. The same single name policy checks the requested relative path and the final real
relative path, including ordinary symlink aliases, and is repeated after opening before any content
is read. No bytes are opened to classify credentials. Public keys such as `id_ed25519.pub` remain
readable, as do ordinary text and the exact examples above. This is a name policy, not a secret
scanner: renaming a credential or giving it an ordinary hard-link name is not detected. The existing
`.mousecrew/` protection is unchanged, and agents' own file tools are unaffected.

The backend serving each device enforces this policy; updating only the App does not protect files
served by an older remote backend. No new capability or protocol version is needed: existing Apps
already understand `restricted` and `protected_path`, and there is no UI fallback that pretends an
old backend enforces the policy.

### Project tree protocol

Project-tree folders and work-order projects share one registry. `projectsDir` configures the
folder root and defaults to `~/mousecrew/projects`; one direct child folder is bound to at most
one project. `GET /api/projects` returns
`{id,name,prefix,folder,description,archived,repos}` for each project. `repos` contains only
paths attached on this machine, or is `null` when the machine identity cannot be read. The machine
id is created lazily in `machine-id` beside the database; an unreadable or invalid file is reported
rather than replaced. Project reads and writes that do not use repositories remain available;
create-with-repository, attach, and detach return `machine_identity_unavailable`. Repository inputs
may be repository roots or subdirectories and are stored as the main worktree path. A saved path can
still be detached after its repository has moved or disappeared.
With a home bridge configured, the default project read still comes from home, while local
project create/update/archive/repository endpoints return 409; project-tree creation remains local.

`GET /api/project-tree/projects` returns:

```json
{"projects":[{"name":"mousecrew","modifiedAt":"2026-09-27T03:00:00.000Z","hasFeatureMap":true}]}
```

`POST /api/project-tree/projects` accepts `{"name":"mousecrew"}` and returns the created
folder summary with status `201`. It uses the same project-creation gate as `POST /api/projects`,
so name/prefix/folder validation and rollback behavior are identical.

The document read returns raw Markdown for the renderer to handle:

```json
{
  "document": {
    "project": "mousecrew",
    "name": "feature-map.md",
    "markdown": "# Feature map",
    "contentHash": "64 lowercase SHA-256 hex characters",
    "modifiedAt": "2026-09-27T03:00:00.000Z",
    "confirmation": {
      "state": "unconfirmed",
      "confirmedAt": null,
      "confirmedBy": null
    }
  }
}
```

Confirmation states are `unconfirmed`, `current`, and `changed`. To confirm, POST
`{"contentHash":"<the hash from that read>"}` to the document's `/confirm` endpoint. The
response is the same `document` shape with `state: "current"`. If the file changed after the
read, the endpoint returns `409` with `code: "document_changed"`; reload it before asking the
human again. The service appends `{document, contentHash, confirmedAt, actor:"human"}` records
to the project's private `.confirmations.json` and never edits Markdown.

External `.md` changes publish the following event on the existing authenticated
`GET /api/group/events` stream after a short debounce:

```json
{"type":"project_documents_changed","project":"mousecrew","document":"feature-map.md"}
```

When `document` has a filename, the watcher identified that exact document as changed. A
`document: null` event is equally normal: the project changed, but the platform or one debounced
burst did not identify exactly one document. On `null`, clients reload the document list and
re-read the currently open document. Within one debounce window, one reported Markdown filename
wins over directory-only reports; two different filenames, or only directory reports, produce
`null`. Project creation and deletion also use `null`. Common editor temporary files do not
publish. Project names, document names, the storage root, project folders, Markdown files, and
the confirmation file are checked so symbolic links cannot redirect reads or writes outside
`projectsDir`.

The roster may define top-level `workspaces` with `id`, `displayName`, and `workDir`; windows
reference one through `workspace` and inherit its directory. Windows in one workspace may
share that directory and exact mention names, while cross-workspace sharing and duplicate
names remain invalid. Duplicate mentions route to the latest same-group speaker, then the
latest user DM target, then the earliest roster entry. An empty workspace display name may
be mentioned only to receive an explicit no-windows notice. Group message metadata and SSE
carry the stable window id and the model configured when it spoke.

A workspace may also own one `mouse` launch configuration. That locks the workspace to one
window at a time: the roster entry stores only its generated `id`, `aliases`, and `workspace`,
while normalization, settings writes, and later window creation use the workspace-owned
configuration. `pi.sessionDir` remains per-window and is derived from the generated id.
Duplicate launch fields on the window entry are a startup error. Archiving the window makes
the workspace available again without discarding its mouse configuration.

Mouse replacement and window creation validate the complete replacement roster and atomically
rewrite `agents.json`. Switching away from Claude removes `cliCommand` and `claudeHome`.
The seat read endpoint does not return `cliCommand`; it remains a launch detail owned by the
server and desktop main process. Because JSON comments are not data, comments in that file
are lost when either endpoint rewrites it.

Window avatars live at `<workspace>/.mousecrew/avatars/<window-id>.png`; uploads must be PNG,
at most 1 MB, and no larger than 1024 x 1024. Avatars are never written through a link: when
the workspace's `.mousecrew` (or `avatars`, for a window avatar) is a symbolic link, is not a
folder, resolves to a different place, or cannot be read, upload and delete answer `409`
(`500` for the unreadable one) with code `mousecrew_not_plain_directory`, and the link's target
is left untouched. The same check keeps the `*` `.gitignore` out of a linked `.mousecrew`.
Archiving writes a verified manifest under
`<workspace>/.mousecrew/archive/`, including the raw roster entry, local-to-CLI session map,
direct messages, avatar, and available CLI session files. Pi session directories inside the
workspace's `.mousecrew` directory are removed only after the archive verifies; externally
configured Pi directories and Claude Code project files are copied and retained. A Pi window
cannot be archived while its session directory equals, contains, or is contained by another
window's Pi session directory after filesystem aliases are resolved. Pi session links are
materialized into independent files before the manifest is written.

Direct messages to local windows may include `attachments` alongside `message`:

```json
{
  "message": "optional text",
  "attachments": [{ "name": "diagram.png", "type": "image/png", "data": "base64..." }]
}
```

The limits are 5 files, 4 MiB per file, and 6 MiB decoded bytes per message; violations
return `400` instead of truncating. Files live under
`<workspace>/.mousecrew/uploads/<window-id>/`, and history metadata contains each original
name, MIME type, byte size, and absolute stored path. The authenticated attachment read
route accepts only paths inside that same window's upload directory. PNG, JPEG, GIF, and
WebP files are also sent through Claude stream-json or Pi RPC image input. Other files are
delivered as absolute path lines so the mouse can read them with its tools; exec runners
receive every attachment this way. A message may contain attachments without text.

A one-on-one local Claude or Pi window also grows a command button beside the attachment
trigger. The button — or typing `/` into an empty input — opens the command list, re-fetched
from `GET /api/agent/:id/commands` on every open: one row per command with its description
when the runner provides one and a label for its execution (`local` 当场出结果 / `model`
交给小机 / `unknown` 不确定). The top line filters the list — typed through the input box
when the picker came from `/`, or through the picker's own filter box when the button opened
it, so her draft is never touched. Arrow keys move, Enter drops the command into the input
without sending, Escape closes. A leading `/` turns the input into a command (monospace with a
命令 marker, attachments disabled, and a hint that a leading space makes it plain text
again); deleting the slash returns it to a normal message. Sending a command goes to
`POST /api/agent/:id/command`, never `/chat`. The sent command files as one monospace row
(reconciled with its persisted row, never drawn twice), shell-instant output renders as a
monospace block that folds past six lines, and rejections surface above the input with the
draft kept: shell-owned commands point at their existing window controls, an unavailable
command says so, and anything else carries the backend's own error. A sleeping Pi window
reports its list as unknown rather than empty, as does an unstarted Claude window. The
capability is `agent-commands`: the local backend always has it, and a remote window's
button stays greyed until that backend reports it. A command carries the same optional
`clientMessageId` as an ordinary message (`POST /command` validates it as a UUID and hands
it to both the queue job and the persisted row), so a command sent while the window looks
idle — but queued behind a turn the backend started first — wears its queue position on the
command row until its turn comes; a command sent without an identity stays unnamed, as
before. A busy Pi command uses the runner's steering queue and temporarily reports
`interjection: true`; Claude commands keep the ordinary `ahead` queue position because Claude
Code itself runs them only after the active turn.

Meetings are separate from the default group. A new message starts or resumes ordered turns
through the member windows' existing queues; a busy window is awaited instead of skipped. A
member replies exactly `没有补充` to skip its turn. When every member skips one complete round,
the room pauses until a human speaks again. A human can also pause it directly, or select a room
member to write the minutes and end it. The selected window receives every message since the last
archive, after any reply already in progress lands; its whole reply becomes the conclusion. Partial
output remains ordinary meeting speech and is followed by a visible failure instead of ending the
meeting. Empty or `没有补充` output, dispatch failure, removal from the room, or a ten-minute timeout
leaves the room paused and retryable. Human speech cancels a pending minutes request. The
initiator-only `mousecrew meeting end <id> --conclusion "..." [--as <initiator>]` path remains unchanged.
Human and out-of-turn member interjections do not discard a reply already in progress; an unseen
`没有补充` reply is not counted as a skip for newer messages. `mousecrew say --room <id> --as <window>
"..."` posts a member reply. A human `@` mention immediately gives
each named room member an extra reply through that window's existing queue without changing the
ordered turn. Member-authored mentions and names outside the room remain plain text.

`GET /api/meetings` exposes the next member as `nextSpeaker`, the latest saved conclusion, and
`closing: {scribe,since}` while minutes are pending. Meeting creation and every saved room change
publish `{"type":"meeting_update","id":"..."}` on the default group stream; clients reload the
room list instead of treating the event as room data. Ending writes
`~/mousecrew/.meetings/<date>-<topic>.md`; a later discussion and close append a new conclusion to
the same file without rewriting its existing bytes. Meeting creation and member addition accept
only `local` and `remote` windows. `terminal` windows are refused because the sidecar continues to
consume only the default group and deliberately ignores meeting channels.

A window requests a meeting with
`mousecrew meeting request --topic "..." --members alpha,beta [--reason "..."] --as <requester>`.
The requester is always the first member. Filing persists a
`pending` request but does not wake any member; one requester may have only one pending request,
and requests do not expire. `GET /api/meeting-requests` restores pending cards after a reconnect.
`GET /api/meeting-requests/:id` reads any request. `GET /api/meeting-requests/resolved?limit=N`
returns approved and rejected requests newest decision first; `N` defaults to 50 and is clamped to
1–100. These reads include `status`, `resolvedAt`, `decisionReason`, and `meetingId` so a client that
missed the resolution event can restore the final card from the same request table.
New and resolved requests use the existing group SSE as
`{"type":"meeting_request","request":{...}}`, keyed by request id. Approval may replace the topic
or member list, creates the room with the requester as initiator, writes the opening message, and
starts its normal ordered turn only after the transaction commits. Rejection creates no room and
delivers its optional reason only to the requester through that window's existing queue.

The board uses the existing group stream at `GET /api/group/events`. An `order_card` marks
an order state change; an `order_update` marks an assignee or log change without adding a
group message. On either event, reload that order from `GET /api/orders/:id` instead of
treating the event payload as the current record.

---

## Threads

An order is work that goes through the board. A thread is work that does not — the idea
from last night, the thing you got halfway through, the one you meant to come back to.
Those are the ones that get lost, because nothing was ever opened for them.

```
mousecrew thread new caching --owner backend --project mousecrew --goal "cut cold-start latency"
mousecrew thread log caching --who backend --what "redis or sqlite? sqlite: one less thing to run" --no-plan-change
mousecrew thread promote caching --who backend --design-doc docs/caching.md --plan-items "write the schema
write the routes
add tests"
mousecrew thread log caching --who backend --what "schema is in, not deployed" --check 1 --evidence "a1b2c3d"
mousecrew thread set caching next "wire the router into server.js"

mousecrew thread list
  building backend    1/3    caching
                            ↳ wire the router into server.js
```

That last line is the whole point. An agent forgets between windows; a person forgets over
a weekend. `next` is written when the work is put **down**, not when it is picked up.

A public thread starts as `discussing` and is `promote`d to `building` once it has a plan and
either a design doc or a project and map item; a discussing thread cannot take orders. A private thread
(`--space private`) is visible only to its owner and the human, has no plan, and moves with
`start`, `tick` and `done`.

Five gates, and each one exists because the shape it prevents is one you cannot see:

- **`set` cannot write `plan` or `snapshot`.** Both have their own endpoints. Through a
  generic field-setter, "replace the plan" and "record progress on it" become one call.
- **A log line declares one intent** — ticked item N (with evidence: a commit, a path, or
  someone's words), plan changed, or progress with the plan unchanged. The server does not need to know; the writer does. An agent that never
  has to choose writes *"continuing work on this"* forever.
- **The log cannot be rewritten or deleted**, by anyone, including whoever wrote it five
  seconds ago having realised it was wrong. Corrections go on the next line. This is a
  trigger in the schema, not a check in a handler — a rule in one handler is a rule until
  somebody writes a second handler.
- **On a public thread, the only road to `done` is `finish`, which needs a snapshot.** Otherwise *"mark it
  done, I'll write the snapshot after"* becomes a path, and after is a place nobody goes.
- **Archive is a soft delete**, and archiving without a snapshot needs a stated reason.
  Not refused outright: a thread can be legitimately abandoned or folded into another one,
  and blocking that only teaches people to write a fake snapshot to get through the door.

Ticking is reversible; the log is not. The plan is where you are now, the log is what
happened. Conflating those is what makes plans drift optimistic.

For the thread lifecycle and commands, see [Threads](#threads).

---

## What was reviewed

Two independent reviews ran against commit `2fc5575` — one for leaked private data, one for
whether the logic closes. Everything they found was fixed before that sha was recorded.

```bash
git log --oneline 2fc5575..HEAD    # what landed after the review
```

[docs/AUDIT.md](AUDIT.md) carries that sha and the list of things found afterwards and
knowingly left alone. Writing the sha down is the point: *"nothing changed behind the
reviewers' backs"* is a claim, and the diff is a fact.

The terminal adapter was built after that sha and reviewed separately; the same file says
what that review found and what else has touched `src/` since, rather than quietly moving
the sha forward.

## What an order remembers

`GET /api/orders/:id` (CLI: `mousecrew show <id>`) returns the row plus two records that are
kept separately, because they answer different questions.

**The timeline** — one entry appended on every state change, by the state machine itself, not
by whoever moved it:

```json
{ "from": "submitted", "status": "auditing", "actor": "auditor",
  "ts": "2026-08-20T11:04:22.104Z", "comment": "picked up",
  "commit_hash": "d97462a", "files_changed": 5 }
```

`from` and `status` make each entry readable on its own — you never have to diff against the
previous row to know what moved. Structured fields (`commit_hash`, `git_branch`,
`files_changed`) are merged in *by the transition that wrote the columns*, so the entry and
the row cannot disagree.

This is what makes the review gate checkable rather than assumed. The worst bug found in this
codebase's own review was an order reaching a terminal state with **no audit entry in its
timeline** — the gate was watching one door and the order walked through another. That is a
question you can only ask if every move left a line behind.

Entering review also freezes the delivery fields into an immutable, numbered snapshot. A pass
or rejection must name that revision (`mousecrew audit-pass WO-001 --rev 2`), so a late decision
for revision 1 cannot release revision 2. The assignee, the order's reviewer, or the order owner may explicitly
unfreeze with a reason; there is no timeout. This protects the delivery recorded on the order —
it cannot stop someone from force-pushing the reviewed Git branch, which remains a repository rule.

**Agent logs** — free-form notes attached to an order, one row each
(`agent_name`, `action`, `detail`, `ts`). The state machine never writes here; agents and
people do, via `POST /api/orders/:id/logs` or `mousecrew comment <id> "…"`. Assignment
changes also land here.

The split is deliberate: **the timeline is what the system did, the logs are what people and
agents said about it.** Mixing them would mean a chatty agent could bury the audit trail, and
that an entry's presence would no longer prove anything.

## Known limitations

Stated plainly, because you will meet them.

- **HEIC/HEIF/TIFF avatars require the Mac App.** Other operating systems and the standalone
  browser do not accept these formats; convert them to JPG or PNG first.

- **One sidecar drives one multiplexer.** A roster mixing adapters needs a second sidecar;
  the process refuses to start rather than silently ignoring half the crew.
- **A terminal agent can still miss a message after its one forced attempt.** A message held
  by a busy window gets one forced delivery after ten minutes, then expires if that attempt
  fails. Messages with no matching window expire without an attempt. Group history still has
  them, and undelivered DMs come back with a receipt. Headless agents queue instead and are
  unaffected.
- **Process tokens are not an operating-system sandbox.** They prevent a local window from
  accidentally using broad backend routes or claiming another window through the supported MCP
  and CLI paths. The window and backend still run as the same system user, so a deliberately
  hostile process can search the App data directory or `~/.config/mousecrew/` for the full server
  token. Preventing that requires separate users or a sandbox.
- **Group history is capped at 200 messages per request.** A client offline long enough to
  fall further behind than that cannot recover the gap from this endpoint.
- **The group stream has no server-side delivery guarantee.** Clients must reconcile
  against `/api/group/history`; that is the design, not an oversight.
- **`exec` agents have no memory between messages.** One process per message. Whatever the
  CLI remembers, it remembers on its own.
- **`@mentions` are matched as plain substrings.** Quoting code or a chat log that contains
  `@name` really will wake that person. Use a placeholder in examples.
- **Filing an order for yourself pings you about it.** Noise, not breakage; the fix is
  scoped in [docs/AUDIT.md](AUDIT.md).

## Built on

- **[tmux](https://github.com/tmux/tmux)** — the first terminal adapter targets it, and the
  live test runs against a real tmux server.
- **[cmux](https://cmux.com)** — the second adapter. Having two implementations is what keeps
  the adapter interface honest: with one, "the abstraction" is just that multiplexer with
  extra steps. The bug that shipped in this package (a format string two tmux versions render
  differently) was caught precisely because the two behave differently.
- **[Paseo](https://github.com/getpaseo/paseo)** — uses only Paseo's public `terminal ls`,
  `capture`, and `send-keys` commands. Terminal names are identities and must be chosen when
  the terminal is created. Tested with Paseo 0.7.2.

None is vendored here. mousecrew shells out to whichever public CLI you configure.

## Roadmap

- **Word-boundary mentions** — so a prefix collision becomes a non-issue instead of a
  startup refusal.

## Tests

```bash
npm test
```

The suite ignores `MOUSECREW_*` variables from the caller's environment (App windows set
them for the agent, not for tests): `test/clean-caller-env.js` strips them before any
test file runs, and tests pass the values they need to child processes explicitly.
Running `node --test test/<file>.js` directly keeps the same guard for the two files
that spawn the CLI (`cli.test.js`, `crew-mcp.test.js`).

The desktop renderer tests (`npm --prefix desktop run test:renderer`) launch real
Electron processes. `npm ci` does not install the Electron binary; the package
downloads it on first use instead. A `pretest:renderer` hook runs
`node_modules/electron/install.js` once before the suite, so the parallel test files
never race a half-written binary. When the binary is already present and matching, the
hook exits immediately without touching the network.

The suite is the specification for everything above that is stated as a rule: the
self-wake guard, the ownership refusal, the delivery roles, every state edge including
the ones that must be refused, fail-open vs fail-closed, merge-commit file lists, the
lifecycle under a stubbed CLI, and the turns-remaining arithmetic.

**Rules are tested at the route, not only as functions.** A suite of unit tests can prove
every decision is correct while a handler quietly stops asking for one — delete an
enforcement point and a function-only suite stays green with the gate wide open. So
`test/routes-*.test.js` speaks HTTP.

And that claim is itself checked, rather than asserted:

```bash
./scripts/mutation-check.sh              # 18 mutations, each must turn the suite red
./scripts/mutation-check.sh --list       # what they are
./scripts/mutation-check.sh --self-test  # can this checker still notice failure?
```

Each mutation removes one rule this project claims to enforce — the delivery roles, the audit
bypass guard, ownership on assignment, the token guard's fail-closed branch, staleness on
either transport, the self-wake guard, startup refusal of ambiguous mentions. A mutation
that *survives* is the interesting outcome: it means the rule is unguarded and whatever
assertion appeared to cover it was decoration. The script exits non-zero in that case, so
it can gate a merge.

Two rules that came out of running it in anger:

- **Every assertion deserves a mutation that makes it red.** An assertion you cannot make
  fail is not a test, and a check that never goes red is worse than no check at all —
  it spends the credit of "this part has been verified".
- **Nothing is mutated in your working tree.** Everything runs in a throwaway copy. An
  earlier version edited the real tree, timed out mid-run, and left a security gate
  deleted on disk.
- **Run the suite on a second machine, not just yours.** The most expensive bug in this
  package was a terminal format string that two tmux versions render differently. It could
  not appear on the machine it was written on, and no amount of care there would have found
  it. `npm test` elsewhere takes seconds. Keep the mutation loop local, though — it is the
  whole suite times eighteen, a load spike rather than a check.
- **The checker is itself checked.** `--self-test` drives the real pass/fail parsing
  against files whose outcome is known: a clean suite, a cancelled test, a suite that
  never finishes, and a mutation whose pattern has drifted. It found two ways this script
  had been lying:
  - reading only `pass`/`fail` called a *cancelled* suite green — and on the baseline
    check that means all 18 mutations run against a suite that was never green;
  - a test file leaving a live handle never exits at all, so the checker waited forever,
    which from the outside is indistinguishable from working. There is a wall clock now.
    (A newer Node *cancels* that file instead of hanging — the probe asserts the verdict,
    not the mechanism, so it holds on both.)
  - a mutation snippet that failed for any reason left the source untouched, and an
    untouched source always passes: a guarded rule reported as unguarded. Any non-zero exit
    now counts as not-applied.

Cleanup is registered with `t.after()` rather than at the end of each test body: a suite
that hangs the moment it goes red is barely easier to read than one that never goes red,
because you cannot tell "broken" from "stuck".

## License

AGPL-3.0-only — see [LICENSE](../LICENSE) — with an additional permission under section 7 for combining with elkjs; see [NOTICE](../NOTICE). Copyright (C) 2026 Rina-nagi.

The icon is not covered by the AGPL: it was drawn with [pencil-case](https://github.com/Qizhan7/pencil-case) and follows pencil-case's PolyForm Noncommercial 1.0.0 license.

Under section 7(e) of the AGPL, no rights are granted under trademark law to use the name "Pitapat" or the app icon: if you convey a modified version, give it a different name and icon. See [NOTICE](../NOTICE).

Third-party code, fonts and data keep their own licenses; [NOTICE](../NOTICE) says where each one's notices and license texts are.
