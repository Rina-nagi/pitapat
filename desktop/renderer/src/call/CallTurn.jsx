import React from 'react';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { WaveformIcon } from '@phosphor-icons/react/dist/csr/Waveform';
import { PauseIcon } from '@phosphor-icons/react/dist/csr/Pause';
import { SpeakerHighIcon } from '@phosphor-icons/react/dist/csr/SpeakerHigh';
import { CheckIcon } from '@phosphor-icons/react/dist/csr/Check';
import Button from '../Button.jsx';
import { ErrorState } from '../StatusMessage.jsx';
import CallReply from './CallReply.jsx';

const awayFor = seconds => seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;

function Note({ Icon, tone, children, settings, can, send }) {
  const here = settings && can.voiceSettings;
  return <>
    <p className="call-note" data-tone={tone}>
      <Icon size={14} weight="light" aria-hidden="true" /><span>{children}</span>
      {here && <Button variant="ghost" size="compact" onClick={() => send({ type: 'open-voice-settings', section: settings })}>语音设置</Button>}
    </p>
    {settings && !here && <p className="call-note">key 在电脑上的「语音设置」里换。</p>}
  </>;
}

const Sound = ({ className }) => <span className={className} aria-hidden="true"><i /><i /><i /><i /><i /></span>;

function MyTurn({ turn, can, send }) {
  const failed = turn.error?.kind === 'transcribe';
  return <div className="call-turn me" data-call-turn={turn.id}>
    {turn.text && <div className="call-bubble">{turn.text}</div>}
    {failed && <div className="call-bubble call-hearing missed"><WarningCircleIcon size={16} weight="light" aria-hidden="true" /><span>没转成文字</span></div>}
    {failed && <Note Icon={WarningCircleIcon} tone="bad" settings="stt" can={can} send={send}>{turn.error.message}</Note>}
    {turn.hearing && <div className="call-bubble call-hearing" role="img" aria-label="正在听你说"><Sound className="call-sound" /></div>}
  </div>;
}

function ModelFailure({ turn, send }) {
  return <div className="call-turn mouse" data-call-turn={turn.id}>
    <div className="call-bubble failed"><ErrorState as="span"><WarningCircleIcon size={16} weight="light" aria-hidden="true" />模型出错：{turn.error.message}</ErrorState></div>
    <div className="call-acts"><Button size="compact" onClick={() => send({ type: 'retry', turnId: turn.id })}>重试这一轮</Button></div>
  </div>;
}

function MouseTurn({ turn, name, can, send }) {
  if (turn.error?.kind === 'model') return <ModelFailure turn={turn} send={send} />;
  return <div className="call-turn mouse" data-call-turn={turn.id}>
    {turn.thinking && !turn.text
      ? <div className="call-bubble" role="img" aria-label={`${name}在想`}><span className="call-dots" aria-hidden="true"><i /><i /><i /></span></div>
      : <div className="call-bubble"><CallReply turn={turn} /></div>}
    {turn.tools?.length > 0 && <div className="call-acts">{turn.tools.map((tool, index) => <span key={index}><CheckIcon size={12} weight="bold" aria-hidden="true" />{tool}</span>)}</div>}
    {turn.interrupted && <Note Icon={WaveformIcon}>被打断，后面没念</Note>}
    {turn.stopped && <Note Icon={PauseIcon}>先停下了</Note>}
    {turn.away && <Note Icon={PauseIcon}>走开了，后面没念</Note>}
    {turn.error?.kind === 'speak' && <Note Icon={SpeakerHighIcon} tone="bad" settings="tts" can={can} send={send}>没念出来：{turn.error.message}</Note>}
  </div>;
}

export default function CallTurn({ turn, name, can, send }) {
  if (turn.side === 'away') return <p className="call-time" data-call-turn={turn.id}>走开了 {awayFor(turn.seconds)}</p>;
  return turn.side === 'me' ? <MyTurn turn={turn} can={can} send={send} /> : <MouseTurn turn={turn} name={name} can={can} send={send} />;
}
