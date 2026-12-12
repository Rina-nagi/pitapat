// macOS 上测试进程拿麦克风要人点系统授权框，测试不碰：设备换成一路振荡器，后面的收音、降采样、上行照走真的。
navigator.mediaDevices.getUserMedia = async () => {
  const context = new AudioContext();
  const tone = context.createOscillator();
  const out = context.createMediaStreamDestination();
  tone.connect(out);
  tone.start();
  return out.stream;
};
await import('../src/call/callMain.jsx');
