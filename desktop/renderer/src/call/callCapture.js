// Vite 会把小文件内联成 data: 网址，通话页 CSP 的 script-src 只认 'self'，worklet 会被拦。
import workletUrl from './callCaptureWorklet.js?url&no-inline';
import { createDownsampler } from './callDownsample.js';

export async function startCapture(onFrame) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  const stop = () => {
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };
  try {
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, 'call-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
    const downsample = createDownsampler(context.sampleRate);
    node.port.onmessage = ({ data }) => {
      const pcm = downsample(data);
      if (pcm.length) onFrame(pcm.buffer);
    };
    context.createMediaStreamSource(stream).connect(node);
  } catch (error) {
    stop();
    throw error;
  }
  return { stop };
}
