export const CAPTURE_RATE = 16000;

function toInt16(value) {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

export function createDownsampler(inputRate) {
  if (!(inputRate >= CAPTURE_RATE)) throw new RangeError(`收音采样率 ${inputRate} 低于 ${CAPTURE_RATE}`);
  const step = inputRate / CAPTURE_RATE;
  let pending = new Float32Array(0), offset = 0;
  return function downsample(input) {
    const samples = new Float32Array(pending.length + input.length);
    samples.set(pending);
    samples.set(input, pending.length);
    const count = Math.floor((samples.length - offset) / step);
    const out = new Int16Array(count);
    for (let index = 0; index < count; index++) {
      const from = Math.floor(offset + index * step), to = Math.floor(offset + (index + 1) * step);
      let sum = 0;
      for (let at = from; at < to; at++) sum += samples[at];
      out[index] = toInt16(sum / (to - from));
    }
    const consumed = offset + count * step, kept = Math.floor(consumed);
    pending = samples.slice(kept);
    offset = consumed - kept;
    return out;
  };
}
