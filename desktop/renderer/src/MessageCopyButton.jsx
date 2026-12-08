import React, { useContext } from 'react';
import { CopyIcon } from '@phosphor-icons/react/dist/csr/Copy';
import IconButton from './IconButton.jsx';
import { MessageCopyContext } from './MessageCopyProvider.jsx';
import messageCopyText from './messageCopyText.js';
import Tooltip from './Tooltip.jsx';

export const copyTextOf = message => message.timelineSegment?.copyText ?? messageCopyText(message);

export default function MessageCopyButton({ message }) {
  const copy = useContext(MessageCopyContext);
  return copy ? <CopyTextButton text={copyTextOf(message)} /> : null;
}

export function CopyTextButton({ text }) {
  const copy = useContext(MessageCopyContext);
  if (!copy || !text) return null;
  return <Tooltip text="复制" side="above"><IconButton className="message-copy-button" aria-label="复制整条消息" onClick={() => copy(text)}><CopyIcon size={17} weight="light" aria-hidden="true" /></IconButton></Tooltip>;
}
