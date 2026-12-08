import React, { createContext } from 'react';
import useCopyText from './useCopyText.js';
import useMessageSelection from './useMessageSelection.js';
import './message-copy.css';

export const MessageCopyContext = createContext(null);

export default function MessageCopyProvider({ scrollRef, enabled, onProcessLayout, children }) {
  useMessageSelection({ scrollRef, enabled: enabled && Boolean(scrollRef), onProcessLayout });
  const { notice, copy } = useCopyText([enabled]);
  return <MessageCopyContext.Provider value={enabled ? copy : null}>{children}{enabled && notice && <div className="message-copy-status" role="status">{notice}</div>}</MessageCopyContext.Provider>;
}
