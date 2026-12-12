import React from 'react';
import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { MicrophoneSlashIcon } from '@phosphor-icons/react/dist/csr/MicrophoneSlash';
import Button from '../Button.jsx';
import { ErrorState, LoadingState } from '../StatusMessage.jsx';

function Banner({ tone, Icon, text, children }) {
  const Text = tone === 'warn' ? LoadingState : ErrorState;
  return <div className="call-banner" data-tone={tone}>
    <Text as="span"><Icon size={16} weight="light" aria-hidden="true" />{text}</Text>{children}
  </div>;
}

const comeBackTroubles = Object.freeze({
  micfail: { Icon: MicrophoneSlashIcon, lead: '麦克风打不开' },
  lost: { Icon: WarningCircleIcon, lead: '接不上' },
});

export default function CallBanner({ connection, notice, onDismissNotice, send }) {
  if (Object.hasOwn(comeBackTroubles, connection.state)) {
    const { Icon, lead } = comeBackTroubles[connection.state];
    return <Banner tone="bad" Icon={Icon} text={connection.message ? `${lead}：${connection.message}` : lead}>
      <Button variant="primary" size="compact" onClick={() => send({ type: 'come-back' })}>再试一次</Button>
    </Banner>;
  }
  if (connection.state === 'reconnecting') {
    return <Banner tone="warn" Icon={ArrowClockwiseIcon} text={`连接断了，正在重连${connection.attempt ? `（第 ${connection.attempt} 次）` : ''}…`} />;
  }
  if (connection.state === 'dropped') {
    return <Banner tone="bad" Icon={WarningCircleIcon} text={connection.message ? `通话断了：${connection.message}` : '通话断了'}>
      <Button variant="primary" size="compact" onClick={() => send({ type: 'redial' })}>重新拨打</Button>
    </Banner>;
  }
  if (!notice) return null;
  return <Banner tone="bad" Icon={WarningCircleIcon} text={notice}>
    <Button variant="ghost" size="compact" onClick={onDismissNotice}>知道了</Button>
  </Banner>;
}
