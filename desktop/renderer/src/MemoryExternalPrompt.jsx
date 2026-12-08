import React, { useLayoutEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import { Row } from './Layouts.jsx';
import useCopyText from './useCopyText.js';
import Dialog from './Dialog.jsx';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import { externalTrust } from './memoryExternalApi.js';
import { createExternalPromptReader, initialExternalPrompt } from './memoryExternalReader.js';

const kinds = { claude: 'Claude', pi: 'Pi', other: '其他' };

export default function MemoryExternalPrompt({ client, route, onClose, returnFocusRef }) {
  const [kind, setKind] = useState('claude');
  const [state, setState] = useState(initialExternalPrompt);
  const { busy: copying, notice, copy } = useCopyText([client, route, kind], { exclusive: true });
  const closeButton = useRef(null);
  useLayoutEffect(() => {
    const reader = createExternalPromptReader(client, route, kind);
    setState(reader.snapshot()); reader.subscribe(setState); void reader.read();
    return () => reader.dispose();
  }, [client, route, kind]);

  const copyPrompt = () => {
    if (state.loading || state.error) return;
    return copy(state.text, { fallback: '可以选中上面的提示词手动复制。' });
  };

  return <Dialog title="接入外部记忆库" titleId="memory-external-prompt-title" closeLabel="关闭" closeButtonRef={closeButton} initialFocusRef={closeButton} returnFocusRef={returnFocusRef} onCloseRequest={onClose} className="memory-external-prompt"
    actions={<Row gap="2" className="copy-action"><Button variant="primary" busy={copying} disabled={state.loading || !!state.error} onClick={copyPrompt}>复制提示词</Button><CopyStatus>{notice}</CopyStatus></Row>}>
    <p>请粘贴或转发以下提示词给小机，协助接入记忆库</p>
    <div className="memory-external-kind"><span id="memory-external-prompt-kind">你的小机用的是哪种窗口</span><SegmentedControl aria-labelledby="memory-external-prompt-kind">{Object.entries(kinds).map(([key, label]) => <Button key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>{label}</Button>)}</SegmentedControl></div>
    <p className="memory-help">{kind === 'other' ? '其他窗口没有自动召回，只能请小机按需查找。' : `复制 ${kinds[kind]} 这档的完整指引；装在哪、数据在哪，可以发给小机时补上。`}</p>
    {state.loading ? <LoadingState>正在读取提示词…</LoadingState> : state.error ? <ErrorState>{state.error}</ErrorState> : <Field id="memory-external-prompt-text" as="textarea" aria-label="给小机的接入提示词" rows={12} value={state.text} readOnly spellCheck={false} />}
    <p className="memory-help">{externalTrust}</p>
  </Dialog>;
}
