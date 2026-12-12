const PLAYBACK_RATE = 24000;

export function createPlayback(AudioContextClass = globalThis.AudioContext) {
  const playing = new Set();
  let context = null, next = 0, carry = null;

  function samplesOf(data) {
    let bytes = new Uint8Array(data);
    if (carry !== null) {
      const joined = new Uint8Array(bytes.length + 1);
      joined[0] = carry;
      joined.set(bytes, 1);
      bytes = joined;
      carry = null;
    }
    if (bytes.length % 2) {
      carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = new Float32Array(bytes.length / 2);
    for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 0x8000;
    return samples;
  }

  function push(data) {
    const samples = samplesOf(data);
    if (!samples.length) return;
    prime();
    const buffer = context.createBuffer(1, samples.length, PLAYBACK_RATE);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(context.currentTime, next);
    source.onended = () => playing.delete(source);
    source.start(at);
    next = at + buffer.duration;
    playing.add(source);
  }

  // iPhone 上不在点按里建、或者走开回来没 resume 的 AudioContext 一直不出声。
  function prime() {
    context ||= new AudioContextClass();
    wake();
  }

  function wake() {
    if (context && context.state !== 'running') void context.resume?.().catch(() => {});
  }

  function clear() {
    for (const source of playing) {
      source.onended = null;
      source.stop();
    }
    playing.clear();
    next = 0;
    carry = null;
  }

  function close() {
    clear();
    void context?.close();
    context = null;
  }

  return Object.freeze({ prime, wake, push, clear, close, queued: () => playing.size });
}
