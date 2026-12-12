import { callState } from '../callStatus.js';
import { replyCaption } from './callReplyParts.js';

const CAPTION_LIMIT = 400;
const NAME_LIMIT = 64;

const lowSurrogate = code => code >= 0xdc00 && code <= 0xdfff;
const highSurrogate = code => code >= 0xd800 && code <= 0xdbff;

function head(text, limit) {
  const end = Math.min(text.length, limit);
  return text.slice(0, highSurrogate(text.charCodeAt(end - 1)) && end < text.length ? end - 1 : end);
}

function tailStart(text, limit) {
  const start = Math.max(0, text.length - limit);
  return lowSurrogate(text.charCodeAt(start)) ? start + 1 : start;
}

export function controlsOf(phase, retract) {
  const ended = phase === 'failed' || phase === 'dropped';
  return { mute: !ended && phase !== 'wait' && phase !== 'micfail', retract: !retract.shown ? 'none' : retract.disabled ? 'off' : 'on', ended };
}

function captionOf(turns, name) {
  const turn = turns.findLast(item => item.text);
  if (!turn) return null;
  const mine = turn.side === 'me';
  const shown = mine ? { text: turn.text, spokenTo: null } : replyCaption(turn);
  const start = tailStart(shown.text, CAPTION_LIMIT);
  const spokenTo = shown.spokenTo == null ? null : Math.max(0, Math.min(shown.spokenTo, shown.text.length) - start);
  return { who: mine ? '我' : head(name, NAME_LIMIT), side: mine ? 'me' : 'mouse', text: shown.text.slice(start), spokenTo };
}

export function callSummary({ state, phase, name, retract }) {
  const { text, tone = null } = callState(phase);
  return {
    phase, label: text, tone, startedAt: state.startedAt, muted: state.muted, speaking: state.phase === 'speak',
    caption: captionOf(state.turns, name), controls: controlsOf(phase, retract),
  };
}
