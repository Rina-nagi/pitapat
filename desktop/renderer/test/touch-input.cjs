module.exports = function touchInput(webContents) {
  const send = (type, points) => webContents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, id) => ({ id, radiusX: 1, radiusY: 1, force: 1, ...point })) });
  return { start: points => send('touchStart', points), move: points => send('touchMove', points), end: () => send('touchEnd', []), cancel: () => send('touchCancel', []) };
};
