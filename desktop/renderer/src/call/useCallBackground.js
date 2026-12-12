import { useCallback, useState } from 'react';
import { apiUrl } from '../phoneApiRoute.js';
import { avatarExtensions, prepareAvatarImage } from '../avatarImage.js';
import { useSubmitEach } from '../useSubmit.js';
import useBlobUrl from './useBlobUrl.js';
import useCallRead from './useCallRead.js';

const LONG_EDGE = 1440;
const backgroundRoute = agentId => `/api/agents/${encodeURIComponent(agentId)}/call-background`;

async function readBackground(client, agentId) {
  const config = await client.connection();
  const response = await client.fetch(apiUrl(config, backgroundRoute(agentId)), { headers: { Authorization: `Bearer ${config.token}` }, cache: 'no-store', redirect: 'error' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('读不到这个工作区的通话背景。');
  return response.blob();
}

async function encodeBackground(file) {
  const prepared = await prepareAvatarImage(file);
  if (prepared.error) throw new Error(prepared.error);
  const { image } = prepared, scale = Math.min(1, LONG_EDGE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('这张图片存不了，换一张试试。');
  return png;
}

export default function useCallBackground({ client, agentId, host, onNotice }) {
  const readFailed = useCallback(error => onNotice(error.message), [onNotice]);
  const stored = useCallRead(client, agentId, readBackground, readFailed);
  const [chosen, setPhoto] = useState(undefined);
  const photo = chosen === undefined ? stored : chosen;
  const submit = useSubmitEach();
  const change = action => submit.run('background', action, { onError: error => onNotice(error.message) });
  const choose = () => change(async () => {
    const picked = await host.pickBackground(avatarExtensions);
    if (!picked) return;
    const png = await encodeBackground(new File([picked.bytes], picked.name));
    await client.api(backgroundRoute(agentId), { method: 'PUT', png });
    setPhoto(png);
  });
  const reset = () => change(async () => {
    await client.api(backgroundRoute(agentId), { method: 'DELETE' });
    setPhoto(null);
  });
  return { url: useBlobUrl(photo), custom: Boolean(photo), available: Boolean(client), busy: submit.isPending('background'), choose, reset };
}
