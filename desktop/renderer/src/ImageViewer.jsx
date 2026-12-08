import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import CloseButton from './CloseButton.jsx';
import { observeInNodeWindow } from './portalResizeObservers.js';
import {
  IMAGE_VIEWER_SCALE_STEP,
  clampImagePan,
  dragImageBy,
  fittedImageView,
  imageViewIsFitted,
  toggledImageView,
  zoomImageAt,
} from './imageViewerGeometry.js';

const pointDistance = (first, second) => Math.hypot(second.x - first.x, second.y - first.y);
const pointMiddle = (first, second) => ({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 });

export default function ImageViewer({ url, name, modal = false, onClose }) {
  const dialog = useRef(null), viewport = useRef(null), image = useRef(null);
  const pointers = useRef(new Map()), gesture = useRef(null), suppressClick = useRef(false), startedOnBackdrop = useRef(false), lastTap = useRef(null), lastPointerType = useRef(null), fitted = useRef(true), viewRef = useRef({ scale: 1, x: 0, y: 0 });
  const [dimensions, setDimensions] = useState(null), [view, setView] = useState(viewRef.current), [failed, setFailed] = useState(false);
  viewRef.current = view;

  const measure = () => {
    const bounds = viewport.current?.getBoundingClientRect(), element = image.current;
    if (!bounds || !element?.naturalWidth || !element?.naturalHeight) return;
    setDimensions({ viewportWidth: bounds.width, viewportHeight: bounds.height, imageWidth: element.naturalWidth, imageHeight: element.naturalHeight });
  };
  useEffect(() => {
    if (!modal) return undefined;
    const element = dialog.current, opener = document.activeElement;
    element.showModal(); viewport.current?.focus();
    return () => { if (element.open) element.close(); opener?.focus(); };
  }, [modal]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return undefined;
    return observeInNodeWindow(element, view => {
      if (!view?.ResizeObserver) return () => {};
      const observer = new view.ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    });
  }, [url]);
  useEffect(() => {
    if (!dimensions) return;
    setView(current => fitted.current ? fittedImageView(dimensions) : clampImagePan(current, dimensions));
  }, [dimensions]);
  useEffect(() => { setFailed(false); fitted.current = true; pointers.current.clear(); gesture.current = null; suppressClick.current = false; startedOnBackdrop.current = false; lastTap.current = null; lastPointerType.current = null; }, [url]);

  const localPoint = event => {
    const bounds = viewport.current.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  };
  const center = () => ({ x: dimensions.viewportWidth / 2, y: dimensions.viewportHeight / 2 });
  const setCustomView = next => { fitted.current = imageViewIsFitted(next, dimensions); setView(next); };
  const fit = () => { if (dimensions) { fitted.current = true; setView(fittedImageView(dimensions)); } };
  const zoom = (scale, anchor) => { if (dimensions) setCustomView(zoomImageAt(viewRef.current, scale, anchor || center(), dimensions)); };
  const toggleFit = anchor => {
    if (!dimensions) return;
    const next = toggledImageView(viewRef.current, anchor, dimensions);
    fitted.current = imageViewIsFitted(next, dimensions);
    setView(next);
  };
  const onWheel = event => {
    if (!dimensions || !event.ctrlKey) return;
    event.preventDefault();
    zoom(viewRef.current.scale * Math.exp(-event.deltaY * 0.002), localPoint(event));
  };
  useEffect(() => {
    const element = viewport.current;
    if (!element) return undefined;
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [dimensions]);
  const startGesture = () => {
    const entries = Array.from(pointers.current.values());
    if (entries.length >= 2) {
      const first = entries[0], second = entries[1];
      gesture.current = { kind: 'pinch', distance: pointDistance(first, second), midpoint: pointMiddle(first, second), view: viewRef.current };
    } else if (entries.length === 1) gesture.current = { kind: 'drag', point: entries[0], view: viewRef.current, moved: false };
  };
  const onPointerDown = event => {
    viewport.current.focus(); lastPointerType.current = event.pointerType;
    if (!pointers.current.size) {
      suppressClick.current = false;
      startedOnBackdrop.current = event.target === event.currentTarget;
    }
    const point = localPoint(event); pointers.current.set(event.pointerId, point);
    event.currentTarget.setPointerCapture?.(event.pointerId); startGesture();
  };
  const onPointerMove = event => {
    if (!pointers.current.has(event.pointerId) || !dimensions) return;
    const point = localPoint(event); pointers.current.set(event.pointerId, point);
    const active = Array.from(pointers.current.values());
    if (active.length >= 2) {
      suppressClick.current = true;
      if (gesture.current?.kind !== 'pinch') startGesture();
      const current = gesture.current, midpoint = pointMiddle(active[0], active[1]);
      const scaled = zoomImageAt(current.view, current.view.scale * pointDistance(active[0], active[1]) / Math.max(1, current.distance), current.midpoint, dimensions);
      setCustomView(dragImageBy(scaled, { x: midpoint.x - current.midpoint.x, y: midpoint.y - current.midpoint.y }, dimensions));
      return;
    }
    if (gesture.current?.kind !== 'drag') startGesture();
    const current = gesture.current;
    if (!current) return;
    const delta = { x: point.x - current.point.x, y: point.y - current.point.y };
    if (Math.hypot(delta.x, delta.y) > 4) { current.moved = true; suppressClick.current = true; }
    setCustomView(dragImageBy(current.view, delta, dimensions));
  };
  const onPointerEnd = event => {
    const current = gesture.current, point = pointers.current.get(event.pointerId);
    if (event.type === 'pointercancel' || current?.kind === 'pinch') suppressClick.current = true;
    pointers.current.delete(event.pointerId); event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (current?.kind === 'drag' && event.pointerType === 'touch' && !current.moved && point) {
      const now = Date.now(), previous = lastTap.current;
      if (previous && now - previous.time < 350 && pointDistance(previous, point) < 24) { toggleFit(point); lastTap.current = null; }
      else lastTap.current = { ...point, time: now };
    }
    startGesture();
  };
  const onKeyDown = event => {
    if (event.key === 'Escape' && onClose) { event.preventDefault(); onClose(); }
    else if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(viewRef.current.scale * IMAGE_VIEWER_SCALE_STEP); }
    else if (event.key === '-' || event.key === '_') { event.preventDefault(); zoom(viewRef.current.scale / IMAGE_VIEWER_SCALE_STEP); }
    else if (event.key === '0') { event.preventDefault(); fit(); }
  };

  const content = <div className={`image-viewer${modal ? ' is-modal' : ''}`} onKeyDown={onKeyDown}>
    <header className="image-viewer-toolbar">
      <strong>{name}</strong>
      <div className="image-viewer-controls">
        <IconButton type="button" className="image-viewer-zoom-out" aria-label="缩小图片" onClick={() => zoom(viewRef.current.scale / IMAGE_VIEWER_SCALE_STEP)}>−</IconButton>
        <Button variant="ghost" size="compact" type="button" className="image-viewer-ratio" aria-label={`当前缩放 ${Math.round(view.scale * 100)}%，点按适合窗口`} onClick={fit}>{Math.round(view.scale * 100)}%</Button>
        <IconButton type="button" className="image-viewer-zoom-in" aria-label="放大图片" onClick={() => zoom(viewRef.current.scale * IMAGE_VIEWER_SCALE_STEP)}>＋</IconButton>
        <Button variant="ghost" size="compact" type="button" className="image-viewer-reset" onClick={fit}>复位</Button>
        {onClose && <CloseButton aria-label="关闭大图" iconSize={18} onClick={onClose} />}
      </div>
    </header>
    <div ref={viewport} className="image-viewer-canvas" tabIndex={0} aria-label={`${name} 图片查看器`}
      onDoubleClick={event => { if (lastPointerType.current !== 'touch') toggleFit(localPoint(event)); }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      onClick={() => { if (startedOnBackdrop.current && !suppressClick.current) onClose?.(); startedOnBackdrop.current = false; suppressClick.current = false; }}>
      {!failed && <img ref={image} src={url} alt={name} draggable="false" onLoad={measure} onError={() => setFailed(true)} style={{ transform: `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px)) scale(${view.scale})` }} />}
      {failed && <ErrorState>图片没载入，请关掉后再试一次。</ErrorState>}
      <p className="image-viewer-help">Ctrl+滚轮或双指捏合缩放 · 按住拖动 · 双击适合窗口/原图</p>
    </div>
  </div>;

  if (!modal) return content;
  return <dialog ref={dialog} className="image-viewer-dialog" aria-label={name} onCancel={event => { event.preventDefault(); onClose?.(); }} onClick={event => { if (event.target === event.currentTarget) onClose?.(); }}>{content}</dialog>;
}
