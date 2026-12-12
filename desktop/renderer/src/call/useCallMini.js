import { useEffect, useRef } from 'react';
import { callSummary } from './callSummary.js';

const AVATAR_EDGE = 64;

async function avatarPng(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = AVATAR_EDGE;
  const context = canvas.getContext('2d');
  const { naturalWidth: width, naturalHeight: height } = image;
  const side = Math.min(width, height);
  // 没写宽高的 SVG（字母头像）报 150×150，按源矩形裁只画出左上一角；方的整张缩放，长方的才裁中间。
  if (side && width !== height) context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, AVATAR_EDGE, AVATAR_EDGE);
  else context.drawImage(image, 0, 0, AVATAR_EDGE, AVATAR_EDGE);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('头像画不出来。');
  return new Uint8Array(await blob.arrayBuffer());
}

export default function useCallMini({ host, store, state, phase, name, avatar, retract, onNotice }) {
  const summary = callSummary({ state, phase, name, retract });
  const reported = JSON.stringify(summary);
  const latest = useRef(null);
  useEffect(() => { latest.current = { summary, retract }; });
  useEffect(() => {
    host.report(JSON.parse(reported)).catch(error => onNotice(error.message));
  }, [host, reported, onNotice]);
  useEffect(() => host.onIntent(intent => {
    const { summary: now, retract: press } = latest.current;
    if (intent?.type === 'mute' && now.controls.mute) store.send({ type: 'mute', muted: !now.muted });
    else if (intent?.type === 'retract' && now.controls.retract === 'on') press.press();
  }), [host, store]);
  useEffect(() => {
    let live = true;
    avatarPng(avatar).then(bytes => live && host.reportAvatar(bytes))
      .catch(error => console.warn(`[call] avatar was not handed to the minimized call: ${error.message}`));
    return () => { live = false; };
  }, [host, avatar]);
}
