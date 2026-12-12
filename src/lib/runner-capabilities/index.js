// What a runner can do is the runner layer's own declaration: each one reports its own
// table in this folder, readable by name without building one or starting a process. The
// keys and what each of them means live here, once — everybody else asks the table
// instead of listing which runner is which. Only what a brain always is belongs in it;
// anything that moves with the provider, the model or the login is a question about an
// instance, not about a kind.
//   persistent              one process stays alive across turns; otherwise one command per turn
//   interjectMode           what a message sent mid-turn does: 'steer' into the running turn,
//                           'followup' as its own turn after this one, 'none' not offered
//   interjectOnSlashCommand a command sent mid-turn still gets in while the turn runs
//   appBackgroundTasks      the App owns and exposes background-command MCP tools for this process
//   backgroundRunTool       the runner's tool for long commands, empty when not supported
//   backgroundStopTool      the runner's tool for stopping its background tasks, empty when absent
//   backgroundTasks         background work reports back on its own (subagents, background runs)
//   backgroundWake          who starts the turn that a finished background task wakes: 'queue' the
//                           shell queues it like any other message (so a session change holds it),
//                           'self' the brain process starts it and the shell only follows,
//                           'none' no background work at all
//   slashCommands           the runner exposes a command list
//   liveCommandList         the command list is asked of the running process every time, so a
//                           command missing from it really does not exist and the shell refuses
//                           it before sending
//   liveQuota               the brain process can be asked for its quota on demand; says
//                           nothing about whether this provider has a readable snapshot
//   directImages            image attachments go straight into the turn
//   contextUsage            how usage is reported: 'tokens' of a window, 'percent' of that
//                           window, or 'none'
//   fixedContextLimit       the window size is a configured constant, not the model's own
//   autoCompact             the brain can compact itself before the window fills up
//   compactionCount         the runner tells us how many compactions have happened
//   sessionFile             the conversation is saved as a file we can read back
//   resume                  an earlier session of this brain can be resumed
//   retract                 recorded turns can be removed from the current session
//   handoffPrewrite         the runner can draft the handoff file before the turn ends
//   systemPrompt            the whole system prompt is handed to the process
//   textSegments            each text segment of a turn is reported on its own (text:end);
//                           when false only the finished whole reply is readable
//   approvalCards           permission prompts come back to the window as approval cards
//   ownLogin                the runner keeps its own credential and reports on it
//   modelSelection          the model (and effort) is chosen per window
//   modelTurns              each turn is answered by a model and can end in its own refusal
//   modelRequired           the model has to be named; without it the window cannot start
//                           (what the UI shows as "no default model to fall back on")
//   accountSelection        the window can pick which login account of this brain it uses;
//                           when false the account is not part of what makes two brains differ
//   idleShutdown            the process is shut down when the window goes idle
//   wakeItems               per-window wake reminders are supported
//   canImport               a conversation of this brain can be adopted into a window
//   claudeDocs              the window carries the workspace's third segment and reads its CLAUDE.md

const claude = require('./claude');
const exec = require('./exec');
const pi = require('./pi');

const { ACP_PROVIDERS } = require('../../../kit/acp-providers.mjs');
const TABLES = { claude, exec, pi, acp: require('./acp') };
const DEFAULT_RUNNER = 'claude';

// A roster row that never named a runner has always been a claude window. That single
// default is decided here and nowhere else.
function runnerKey(name) {
  return name || DEFAULT_RUNNER;
}

function capabilitiesFor(name, provider) {
  const table = TABLES[runnerKey(name)];
  if (!table) throw new Error(`Unknown runner "${name}"`);
  return name === 'acp' && provider ? Object.freeze({ ...table,
    directImages: ACP_PROVIDERS[provider].capabilities.directImages,
    interjectMode: ACP_PROVIDERS[provider].capabilities.interjectMode,
    handoffPrewrite: ACP_PROVIDERS[provider].capabilities.handoffPrewrite === true }) : table;
}

function isRunner(name) {
  return Object.hasOwn(TABLES, name);
}

// Every runner the table knows, in the order the roster has always listed them.
function runnerNames() {
  return Object.keys(TABLES);
}

// The runners a window can be opened with: one that keeps its process across turns.
// exec runs one command per turn and is left out by that fact, not by its name.
function windowBrainNames() {
  return runnerNames().filter((name) => TABLES[name].persistent);
}

module.exports = { capabilitiesFor, isRunner, runnerKey, runnerNames, windowBrainNames };