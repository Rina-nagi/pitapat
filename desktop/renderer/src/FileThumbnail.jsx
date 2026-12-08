import React, { useEffect, useRef, useState } from 'react';
import { FileImageIcon } from '@phosphor-icons/react/dist/csr/FileImage';
import { isImage } from './fileFormat.js';

const queues = new WeakMap();
export function queueThumbnail(files, location, path, receive) {
  let queue = queues.get(files);
  if (!queue) { queue = { active: 0, pending: [] }; queues.set(files, queue); }
  const controller = new AbortController(), job = { controller, run: null };
  const drain = () => {
    while (queue.active < 3 && queue.pending.length) {
      const next = queue.pending.shift();
      if (!next.controller.signal.aborted) next.run();
    }
  };
  job.run = () => {
    queue.active++;
    Promise.resolve().then(() => {
      if (!controller.signal.aborted) return files.image(location, path, { signal: controller.signal });
    }).then(blob => {
      if (!controller.signal.aborted && blob && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(blob.type)) receive(blob);
    }).catch(() => {}).finally(() => { queue.active--; drain(); });
  };
  queue.pending.push(job); drain();
  return () => { controller.abort(); queue.pending = queue.pending.filter(value => value !== job); };
}

export function Thumbnail({ entry, files, address, enabled }) {
  const element = useRef(null), [url, setUrl] = useState('');
  useEffect(() => {
    setUrl('');
    if (!enabled || !files?.image || entry.restricted || entry.kind !== 'file' || !isImage(entry.name) || !Number.isFinite(entry.size) || entry.size > 2 * 1024 * 1024 || typeof IntersectionObserver === 'undefined') return;
    let cancel, objectUrl, alive = true, requested = false;
    const observer = new IntersectionObserver(events => {
      if (!alive || requested || !events.some(event => event.isIntersecting)) return;
      requested = true;
      observer.disconnect();
      cancel = queueThumbnail(files, address.location.id, [address.path, entry.name].filter(Boolean).join('/'), blob => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob); setUrl(objectUrl);
      });
    }, { root: element.current?.closest('.file-directory'), threshold: 0 });
    observer.observe(element.current);
    return () => { alive = false; observer.disconnect(); cancel?.(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [enabled, files, address, entry]);
  return <span ref={element} className="file-grid-thumbnail">{url ? <img src={url} alt="" onError={() => setUrl('')} /> : <FileImageIcon size={44} weight="light" />}</span>;
}
