import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { profileError } from './profileActions.js';
import { avatarAccept, prepareAvatarImage } from './avatarImage.js';
import { createRetainedSelection } from './retainedSelection.js';
import { useSubmit } from './useSubmit.js';

const SIZE = 320;
function framing(image, zoom, position) {
  const scale = Math.max(SIZE / image.width, SIZE / image.height) * zoom;
  const width = image.width * scale, height = image.height * scale;
  const x = Math.max(-(width - SIZE) / 2, Math.min((width - SIZE) / 2, position.x));
  const y = Math.max(-(height - SIZE) / 2, Math.min((height - SIZE) / 2, position.y));
  return { x, y, width, height };
}

async function readCurrentAvatar(src) {
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    return await createImageBitmap(image);
  } catch { return null; }
}

export default function AvatarEditor({ src, name, onSave, onClose }) {
  const closeButton = useRef(null), preview = useRef(null), picker = useRef(null), generation = useRef(0), drag = useRef(null);
  const [initialSrc] = useState(src), prefill = useRef(null);
  const [image, setImage] = useState(null), [zoom, setZoom] = useState(1), [position, setPosition] = useState({ x: 0, y: 0 });
  const [loading, setLoading] = useState(false), { pending: saving, error, setError, run } = useSubmit({ errorText: profileError });
  useEffect(() => {
    if (initialSrc) {
      const reader = createRetainedSelection({ revision: () => initialSrc, project: state => state.data, cacheLimit: 0 });
      prefill.current = reader;
      reader.subscribe(bitmap => { if (bitmap) setImage(bitmap); });
      reader.select(initialSrc);
      void reader.run('avatar', async ({ signal, commit }) => {
        const bitmap = await readCurrentAvatar(initialSrc);
        if (!bitmap) return;
        if (signal.aborted) bitmap.close();
        else commit(bitmap);
      });
    }
    return () => { generation.current++; prefill.current?.dispose(); };
  }, [initialSrc]);
  useEffect(() => () => image?.close(), [image]);
  useEffect(() => {
    const context = preview.current?.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, SIZE, SIZE);
    if (image) {
      const frame = framing(image, zoom, position);
      context.drawImage(image, (SIZE - frame.width) / 2 + frame.x, (SIZE - frame.height) / 2 + frame.y, frame.width, frame.height);
    }
  }, [image, zoom, position]);
  const choose = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    prefill.current?.dispose();
    const current = ++generation.current;
    setError(''); setLoading(true);
    try {
      const result = await prepareAvatarImage(file);
      if (current !== generation.current) { result.image?.close(); return; }
      if (result.error) { setError(result.error); return; }
      setImage(result.image); setZoom(1); setPosition({ x: 0, y: 0 });
    } finally { if (current === generation.current) setLoading(false); }
  };
  const save = () => {
    if (!image || saving || loading) return;
    return run(async () => {
      const output = document.createElement('canvas'); output.width = output.height = 512;
      const context = output.getContext('2d');
      context.scale(512 / SIZE, 512 / SIZE);
      context.beginPath(); context.arc(SIZE / 2, SIZE / 2, SIZE / 2, 0, Math.PI * 2); context.clip();
      const frame = framing(image, zoom, position);
      context.drawImage(image, (SIZE - frame.width) / 2 + frame.x, (SIZE - frame.height) / 2 + frame.y, frame.width, frame.height);
      const blob = await new Promise(resolve => output.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('encode');
      await onSave(blob);
    }, { onSuccess: onClose });
  };
  const move = (x, y) => {
    const frame = framing(image, zoom, { x, y });
    setPosition({ x: frame.x, y: frame.y });
  };
  return <Dialog className="avatar-dialog" title="更换头像" titleId="avatar-title" closeLabel="关闭头像编辑" closeDisabled={saving} closeButtonRef={closeButton} initialFocusRef={closeButton} onCloseRequest={() => { if (!saving) onClose(); }} actions={<><Button disabled={saving || loading} onClick={() => picker.current.click()}>{image ? '换一张图片' : '选择图片'}</Button><Button variant="primary" disabled={!image || loading || saving} onClick={save}>{saving ? '正在保存…' : '保存头像'}</Button></>}>
    <p className="profile-description">{name} · 拖动图片，调整喜欢的位置</p>
    <div className={`avatar-crop ${image ? 'has-image' : ''}`}>
      <canvas ref={preview} width={SIZE} height={SIZE} tabIndex={image ? 0 : -1} aria-label="头像裁剪预览，可拖动或用方向键调整位置"
        onPointerDown={event => { if (!image || saving) return; event.currentTarget.setPointerCapture(event.pointerId); drag.current = { ...framing(image, zoom, position), startX: event.clientX, startY: event.clientY }; }}
        onPointerMove={event => { if (!drag.current) return; const scale = SIZE / event.currentTarget.getBoundingClientRect().width; move(drag.current.x + (event.clientX - drag.current.startX) * scale, drag.current.y + (event.clientY - drag.current.startY) * scale); }}
        onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={event => { if (!image || saving) return; const delta = { ArrowLeft: [-4, 0], ArrowRight: [4, 0], ArrowUp: [0, -4], ArrowDown: [0, 4] }[event.key]; if (delta) { event.preventDefault(); move(position.x + delta[0], position.y + delta[1]); } }} />
      {!image && <span className="avatar-crop-placeholder">选一张喜欢的图片</span>}
    </div>
    <label className="avatar-zoom">缩放<input type="range" min="1" max="4" step="0.01" value={zoom} disabled={!image || saving} onChange={event => { const value = Number(event.target.value); const frame = framing(image, value, position); setZoom(value); setPosition({ x: frame.x, y: frame.y }); }} /></label>
    <input ref={picker} className="profile-file-input" type="file" accept={avatarAccept} onChange={choose} disabled={saving} />
    {error ? <ErrorState>{error}</ErrorState> : loading ? <LoadingState>正在读取图片…</LoadingState> : null}
  </Dialog>;
}
