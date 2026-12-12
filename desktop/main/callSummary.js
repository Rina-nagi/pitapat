const TONES = new Set([null, 'warn', 'bad']);
const SIDES = new Set(['me', 'mouse']);
const RETRACT = new Set(['none', 'off', 'on']);

const text = (value, max) => typeof value === 'string' && value.length <= max;
const exactly = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function caption(value) {
  if (value === null) return null;
  if (!exactly(value, ['who', 'side', 'text', 'spokenTo'])) return undefined;
  const { who, side, text: said, spokenTo } = value;
  if (!text(who, 64) || !SIDES.has(side) || !text(said, 400)) return undefined;
  if (spokenTo !== null && !(Number.isInteger(spokenTo) && spokenTo >= 0 && spokenTo <= said.length)) return undefined;
  return Object.freeze({ who, side, text: said, spokenTo });
}

function controls(value) {
  if (!exactly(value, ['mute', 'retract', 'ended'])) return undefined;
  const { mute, retract, ended } = value;
  if (typeof mute !== 'boolean' || !RETRACT.has(retract) || typeof ended !== 'boolean') return undefined;
  return Object.freeze({ mute, retract, ended });
}

function callSummary(value) {
  if (!exactly(value, ['phase', 'label', 'tone', 'startedAt', 'muted', 'speaking', 'caption', 'controls'])) return null;
  const { phase, label, tone, startedAt, muted, speaking } = value;
  if (!text(phase, 32) || !text(label, 64) || !TONES.has(tone)) return null;
  if (startedAt !== null && !Number.isFinite(startedAt)) return null;
  if (typeof muted !== 'boolean' || typeof speaking !== 'boolean') return null;
  const said = caption(value.caption), buttons = controls(value.controls);
  if (said === undefined || !buttons) return null;
  return Object.freeze({ phase, label, tone, startedAt, muted, speaking, caption: said, controls: buttons });
}

module.exports = callSummary;
