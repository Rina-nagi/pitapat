import { PhoneIcon } from '@phosphor-icons/react/dist/csr/Phone';
import { WaveformIcon } from '@phosphor-icons/react/dist/csr/Waveform';
import { DotsThreeIcon } from '@phosphor-icons/react/dist/csr/DotsThree';
import { SpeakerHighIcon } from '@phosphor-icons/react/dist/csr/SpeakerHigh';
import { MicrophoneSlashIcon } from '@phosphor-icons/react/dist/csr/MicrophoneSlash';
import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { DownloadSimpleIcon } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { useLiveClock } from './liveDuration.js';

export const callStates = Object.freeze({
  connect: { Icon: PhoneIcon, text: '正在接通…' },
  listen: { Icon: WaveformIcon, text: '在听' },
  think: { Icon: DotsThreeIcon, text: '在想' },
  speak: { Icon: SpeakerHighIcon, text: '在说' },
  muted: { Icon: MicrophoneSlashIcon, text: '已静音' },
  retry: { Icon: ArrowClockwiseIcon, text: '连接断了，正在重连…', tone: 'warn' },
  wait: { Icon: DownloadSimpleIcon, text: '等转文字模型下好', tone: 'warn' },
  failed: { Icon: WarningCircleIcon, text: '没接通', tone: 'bad' },
  dropped: { Icon: WarningCircleIcon, text: '通话断了', tone: 'bad' },
  back: { Icon: ArrowClockwiseIcon, text: '正在接上…', tone: 'warn' },
  micfail: { Icon: WarningCircleIcon, text: '麦克风打不开', tone: 'bad' },
  lost: { Icon: WarningCircleIcon, text: '接不上', tone: 'bad' },
});

export const callState = phase => callStates[phase] || callStates.connect;

const pad = value => String(value).padStart(2, '0');

export function callDuration(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${pad(minutes)}:${pad(seconds % 60)}`;
}

export function useCallDuration(startedAt, phase) {
  const counting = Number.isFinite(startedAt) && callState(phase).tone !== 'bad';
  const now = useLiveClock(counting);
  return Number.isFinite(startedAt) ? callDuration(now - startedAt) : '';
}
