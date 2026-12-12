import React from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';

const mb = bytes => Math.round(bytes / 1e6);

function Progress({ models }) {
  const speed = models.bytesPerSecond > 0 ? ` · ${(models.bytesPerSecond / 1e6).toFixed(1)} MB/s` : '';
  return <div className="voice-progress">
    <progress max={models.total} value={models.downloaded} aria-label="模型下载进度" />
    <span>{mb(models.downloaded)} / {mb(models.total)} MB{speed}</span>
  </div>;
}

export default function VoiceModelBlock({ models, busy, disabled, onDownload }) {
  const download = label => <Button size="compact" busy={busy} disabled={disabled} onClick={onDownload}>{label}</Button>;
  return <div className="voice-block">
    <h3>本机模型</h3>
    {models.state === 'ready' && <p className="voice-line"><span className="voice-ok">✓ 已下载</span></p>}
    {models.state === 'downloading' && <Progress models={models} />}
    {models.state === 'broken' && <><ErrorState>{models.error}</ErrorState>{download('重试')}</>}
    {models.state === 'missing' && <div className="voice-line">
      <span className="voice-muted">{models.downloaded > 0 ? `已下 ${mb(models.downloaded)} / ${mb(models.total)} MB` : `未下载 · ${mb(models.total)} MB`}</span>
      {download(models.downloaded > 0 ? '继续下载' : '下载')}
    </div>}
  </div>;
}
