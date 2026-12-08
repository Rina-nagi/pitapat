'use strict';

// interjection-policy.js — what may join a turn that is already running, and where a
// Claude follow-up turn's reply goes.
//
// A turn has exactly one place its reply can land, fixed when the turn starts. The
// reply's destination rides on the turn's own job options as `homeReply`, put there by
// the caller that knows the home (HomeDelivery) or derived from the tickets that started
// a follow-up turn; nothing here reads the home bridge config. Values:
//   'group' — the reply goes into the home's group, where every member's window sees it
//   'dm'    — the reply goes back to the home's private conversation
// absent    — the reply does not go home at all (this machine, TG mirror, heartbeat, …)
//
// One rule for joining: words may only be absorbed by a turn whose reply lands where
// those words came from. Joining any other turn makes the reply ride along to a place
// the sender never asked for.

const HOME_DM_CALLER = 'dm:home';
const HOME_GROUP_CALLER = 'group:bridge';

// Which path an incoming message rides. This is the whitelist that decides whether a
// message may join a running turn at all; paths missing here (TG's 'dm:telegram', a
// heartbeat, an order nudge) never join, as before.
function sourceKind(opts = {}, slashCommand = false) {
  if (opts.source === 'app-group' && opts.caller === 'group:app') return 'app-group';
  if (opts.source === 'home-group' && opts.caller === HOME_GROUP_CALLER) return 'home-group';
  // 家里那段私聊：起轮是后台轮，插话那张票也照后台轮的样子走（进程没了退回队列时
  // 它就是一轮自己的 dm:home 轮），所以这一路认 background + dm:home 这一对。
  if (opts.source === 'background' && opts.caller === HOME_DM_CALLER) return 'home-dm';
  if (opts.caller === 'dm') return 'local-dm';
  if (slashCommand && opts.caller === 'dm:command') return 'local-command';
  return null;
}

// turn = { replyHome, groupTurn, slashCommand }: where the running turn's reply goes,
// whether it is an App group turn, and whether this brain accepts slash commands mid-turn.
function canJoin(opts = {}, turn = {}) {
  const kind = sourceKind(opts, turn.slashCommand === true);
  if (!kind) return false;
  // An App group turn keeps its own rule: only another App group message joins it.
  if (turn.groupTurn && kind !== 'app-group') return false;
  const replyHome = turn.replyHome || null;
  // A private conversation at home only takes messages that came in at home: the turn's
  // reply is the only reply that goes back there.
  if (kind === 'home-dm') return replyHome === 'dm';
  // A home group batch joining a home group turn replies exactly where it came from.
  if (kind === 'home-group' || kind === 'app-group') return true;
  // A message typed on this machine: it joins anything whose reply is not shown to
  // others, and never a turn whose reply lands in the home group.
  return replyHome !== 'group';
}

// Where a Claude follow-up turn's reply goes, given the options of the tickets waiting
// for it. A private message from home wins: that conversation is waiting for a reply
// that would otherwise never come, and the home group tickets that did not start a turn
// of their own leave no mark and are not sent as if they had. Without a
// home private ticket the turn keeps today's rule — all tickets from one caller use it,
// mixed tickets stay on this machine's 'dm'.
function followupReply(tickets = []) {
  const callerOf = ticket => ticket?.caller || 'dm';
  if (tickets.some(ticket => ticket?.homeReply === 'dm')) {
    return { caller: HOME_DM_CALLER, homeReply: 'dm' };
  }
  const first = callerOf(tickets[0]);
  if (!tickets.every(ticket => callerOf(ticket) === first)) return { caller: 'dm', homeReply: null };
  const homeReply = first === HOME_GROUP_CALLER && tickets.every(ticket => ticket?.homeReply === 'group')
    ? 'group' : null;
  return { caller: first, homeReply };
}

function replyFilesAllowed(opts = {}) {
  const destination = opts.homeReply;
  if (destination == null || destination === 'dm') return true;
  if (destination === 'group') return false;
  throw new Error('reply files unavailable: unknown home reply destination');
}

module.exports = { canJoin, followupReply, replyFilesAllowed };