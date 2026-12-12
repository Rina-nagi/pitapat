import React from 'react';
import { MicrophoneSlashIcon } from '@phosphor-icons/react/dist/csr/MicrophoneSlash';
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import Button from '../Button.jsx';
import { byteSize } from '../byteSize.js';
import { ErrorState, LoadingState } from '../StatusMessage.jsx';

const online = Object.freeze({ type: 'use-online-transcribe', label: '改用在线转文字', online: true });
const redial = Object.freeze({ type: 'redial', label: '重新拨打' });
const problems = Object.freeze({
  microphone: { Icon: MicrophoneSlashIcon, title: '没有麦克风权限', actions: [{ type: 'open-microphone-settings', label: '打开系统设置', needs: 'systemSettings' }, redial] },
  'model-downloading': { Icon: DownloadSimpleIcon, title: '正在下载转文字模型', waiting: true, actions: [online] },
  'model-failed': { Icon: WarningCircleIcon, title: '转文字模型下载失败', actions: [online, { type: 'redownload', label: '重新下载' }] },
});
const unknown = Object.freeze({ Icon: WarningCircleIcon, title: '没接通', actions: [redial] });

function remaining(seconds) {
  if (!Number.isFinite(seconds)) return null;
  return seconds < 60 ? '还要不到 1 分钟' : `还要约 ${Math.ceil(seconds / 60)} 分钟`;
}

function DownloadProgress({ progress = {} }) {
  const { done = 0, total, speed, eta } = progress;
  const share = total > 0 ? Math.min(100, done / total * 100) : 0;
  const parts = [total > 0 ? `${byteSize(done)} / ${byteSize(total)}` : byteSize(done), Number.isFinite(speed) ? `${byteSize(speed)}/s` : null, remaining(eta)];
  return <>
    <div className="call-meter" role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={total > 0 ? total : undefined} aria-valuenow={done}><i style={{ inlineSize: `${share}%` }} /></div>
    <span className="call-meter-text">{parts.filter(Boolean).join(' · ')}</span>
  </>;
}

export default function CallProblem({ problem, can, send }) {
  const { Icon, title, waiting, actions } = problems[problem.kind] || unknown;
  const shown = actions.filter(action => (!action.online || problem.onlineAvailable === true) && (!action.needs || can[action.needs]));
  const Message = waiting ? LoadingState : ErrorState;
  return <section className="call-problem" data-tone={waiting ? undefined : 'bad'} aria-labelledby="call-problem-title">
    <h2 id="call-problem-title"><Icon size={22} weight="light" aria-hidden="true" />{title}</h2>
    {waiting && <DownloadProgress progress={problem.progress} />}
    <Message>{waiting ? '下好就接通。' : problem.message}</Message>
    {shown.length > 0 && <div className="call-problem-actions">
      {shown.map((action, index) => <Button key={action.type} variant={index === shown.length - 1 && !waiting ? 'primary' : 'secondary'} onClick={() => send({ type: action.type })}>{action.label}</Button>)}
    </div>}
  </section>;
}
