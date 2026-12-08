import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import ActivityIndicator from './ActivityIndicator.jsx';
import Button from './Button.jsx';
import CloseButton from './CloseButton.jsx';
import ThoughtMark from './ThoughtMark.jsx';
import CompactionNotice from './CompactionNotice.jsx';
import WashNotice from './WashNotice.jsx';
import BackgroundTaskAction from './BackgroundTaskAction.jsx';
import BackgroundTaskWaiting from './BackgroundTaskWaiting.jsx';
import backgroundTaskGroups from './backgroundTaskGroups.js';
import CommandPicker from './CommandPicker.jsx';
import useCommandPicker from './useCommandPicker.js';
import useComposerFiles from './composerFiles.js';
import { commandModeOf } from './commands.js';
import boardRows from './boardRows.js';
import { useLiveClock } from './liveDuration.js';
import BoardOutput, { linkedText } from './BoardOutput.jsx';
import BoardStatus from './BoardStatus.jsx';
import ConversationNotices from './ConversationNotices.jsx';
import { useChatScrollFollow, useWindowedOutputPosition } from './scrollFollow.js';
import { ChatScrollCommit } from './scrollFollowGeometry.js';
import './terminal-board.css';
import { isComposing } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

const marks = { user: '>', assistant: '⏺', tool: '⏺', thought: <ThoughtMark />, retry: '⚠', error: '✗', group: '◆', pending: '⎿', undelivered: '⎿ ✗', separator: '', continuation: '↳', note: '·', 'command-output': '·', shell: '!', 'shell-error': '⎿', cancelled: '⎿', raw: '°' };

const rowPathMode = kind => kind === 'assistant' ? 'quoted' : kind === 'tool' ? 'bare' : undefined;
const outputPathMode = kind => kind === 'thought' ? 'quoted' : ['tool', 'shell', 'command-output'].includes(kind) ? 'bare' : undefined;

export default function TerminalBoard({ active = true, mobile = false, liveFeed, name, workspace, agent, room, messages, version, quota, value, onChange, onSend, onSendCommand, onListCommands, onAbort, running, onSendShell, onAbortShell, shellSupported, pending, disabled, attachments = [], onAddFiles, onRemoveAttachment, fileContext, onOpenFile, onOpenBackgroundTask, canRelogin = false, onRelogin, readingPosition, children }) {
  const board = useRef(null), field = useRef(null), approvalKeyboard = useRef(null);
  const { pending: shellPending, error: shellError, setError: setShellError, run: runShell } = useSubmit({ errorText: error => error.message });
  const { run: stopShell } = useSubmit();
  const [expansion, setExpansion] = useState({ revision: 0, expanded: false });
  const commands = useCommandPicker({ value, onChange, onSendCommand, onListCommands, capabilities: agent?.capabilities, field });
  const shellMode = !mobile && value.startsWith('!');
  const shellRunning = !mobile && messages.some(message => message.shell?.running);
  const liveNow = useLiveClock(messages.some(message => (message.turn?.items || message.traces || [])
    .some(item => item.type === 'thought' && item.status === 'running')));
  const locked = disabled || pending || shellPending;
  const { dragging, notice, setNotice, paste, dragHandlers } = useComposerFiles({ locked, commandMode: shellMode || (commandModeOf(value) && !!onSendCommand), attachmentsAllowed: true, onAddFiles, field, value, onChange: commands.change });
  const canInterrupt = !disabled && !room?.disconnected && !commands.commandPicker && (shellRunning || (running && value === ''));
  const approvals = React.Children.toArray(children);
  const latestApproval = approvals.findLastIndex(child => child.props?.request && !child.props.request.decision);
  useEffect(() => { if (active) board.current?.focus({ preventScroll: true }); }, [active]);
  const follow = useChatScrollFollow({ group: false, items: messages, stickDeps: [liveNow, expansion, children, room?.wash, room?.activity, room?.backgroundTasks], anchorSelector: '.board-stream > :not(.board-welcome)' });
  const position = useWindowedOutputPosition(follow, readingPosition, messages);
  const session = [...messages].reverse().find(message => message.sessionNumber)?.sessionNumber;
  const sessionLabel = session ? `#${session}` : (room?.localSessionId || agent?.sessionId || '').slice(0, 12);
  const send = async event => {
    event.preventDefault();
    if (locked || (!value.trim() && !attachments.length)) return;
    setNotice('');
    if (shellMode) {
      if (!shellSupported) { setShellError("this device's backend can't run ! commands yet"); return; }
      if (shellRunning) { setShellError('one ! command at a time'); return; }
      return runShell(() => onSendShell(value));
    }
    if (commandModeOf(value) && onSendCommand) { await commands.sendCommand(value); return; }
    onSend();
  };
  const interruptShell = () => stopShell(async () => {
    try { return await onAbortShell(); }
    catch (error) { return { ok: false, error: error.message }; }
  }, { onSuccess: result => { if (!result.ok) setShellError(result.error); } });
  const keyDown = event => {
    if (!active || isComposing(event)) return;
    if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'o') {
      event.preventDefault(); setExpansion(current => ({ revision: current.revision + 1, expanded: !current.expanded })); return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') {
      if (commands.commandPicker) { event.preventDefault(); commands.closeCommandPicker(); }
      else if (canInterrupt && !event.repeat) { event.preventDefault(); if (shellRunning) void interruptShell(); else onAbort(); }
      return;
    }
    if (commands.keyDown(event)) return;
    if (event.key === 'Tab' && !event.shiftKey && commands.commandPicker && commands.pickActive()) { event.preventDefault(); return; }
    if (value === '' && latestApproval >= 0 && approvalKeyboard.current?.handleKey(event)) event.stopPropagation();
  };
  const input = <label><span aria-hidden="true">{shellMode ? '!' : '>'}</span><textarea ref={field} rows={mobile ? 1 : undefined} aria-label="Terminal message" value={value} disabled={locked} onPaste={paste} placeholder={mobile ? (onSendCommand ? '说点什么，或 / 看命令' : '说点什么') : '说点什么，或 / 看命令，! 跑 shell'} onChange={event => { setShellError(''); commands.change(event.target.value); }} onKeyDown={event => { if (!event.defaultPrevented && event.key === 'Enter' && !event.shiftKey && !isComposing(event)) send(event); }} /></label>;
  return <section ref={board} className="conversation-surface terminal-board" aria-label="Terminal board" tabIndex={-1} onKeyDownCapture={keyDown}>
    <ConversationNotices liveFeed={liveFeed} mobile={mobile} name={name} login={agent?.login} modelFailure={agent?.modelFailure} canRelogin={canRelogin} onRelogin={onRelogin} />
    <ChatScrollCommit capture={follow.captureBeforeLayout}><div className="board-stream" ref={follow.scrollRef} role="log" aria-label="Terminal messages" tabIndex={0} {...position.scrollHandlers} onLoad={follow.onMediaLoad}>
      <header className="board-welcome"><img src="./assets/terminal-mouse.png" alt="" /><div><strong>Welcome to Pitapat!</strong><p>{name}{workspace ? ` · ${workspace}` : ''}</p></div><dl>
        {agent?.workDir && <><dt>Directory:</dt><dd>{agent.workDir}</dd></>}
        {sessionLabel && <><dt>Session:</dt><dd>{sessionLabel}</dd></>}
        <dt>Model:</dt><dd>{[agent?.runner, agent?.provider].filter(Boolean).join(' · ')}{agent?.model ? ` / ${agent.model}` : ''}{agent?.effort ? ` · ${agent.effort}` : ''}</dd>
        {version && <><dt>Version:</dt><dd>Pitapat {version}</dd></>}
      </dl></header>
      {backgroundTaskGroups(position.messages).map(message => <div className="board-message" key={message.id} data-message-id={message.id}>{boardRows(message, liveNow, agent?.login?.needed === true).map(row => <div key={row.key} className={`board-row board-${row.kind}${row.status ? ` is-${row.status}` : ''}${row.interjection ? ' is-dim' : ''}`}>
        {row.kind === 'background-task' ? <BackgroundTaskAction events={row.backgroundTasks} onOpen={mobile ? undefined : onOpenBackgroundTask} /> : row.kind === 'wash' ? <WashNotice wash={row.wash} washLocked={agent?.washLocked} board /> : row.kind === 'shell-footer' ? <p className="board-shell-footer">ran in {agent?.workDir || 'unknown directory'} · goes to {name} with your next message</p> : row.kind === 'compaction' ? <div className="board-compaction">· <CompactionNotice compaction={row.compaction} /></div> : <><div className="board-line"><span className="board-mark" aria-hidden="true">{marks[row.kind] || '·'}</span><span>{linkedText(row.text, rowPathMode(row.kind), fileContext, onOpenFile)}</span></div>{row.output !== undefined && (row.output || row.status === 'running') && <BoardOutput text={row.kind === 'shell' && !row.output && row.status === 'running' ? 'running…' : row.output} running={row.status === 'running'} expansion={expansion} pathMode={outputPathMode(row.kind)} fileContext={fileContext} onOpenFile={onOpenFile} />}</>}
      </div>)}</div>)}
      {room?.wash?.phase === 'start' && <WashNotice wash={room.wash} board />}
      {approvals.map((child, index) => index === latestApproval ? React.cloneElement(child, { keyboardRef: approvalKeyboard }) : child)}
      {room?.wash?.phase !== 'start' && !messages.some(message => message.compaction?.phase === 'start') && <div className="board-activity"><ActivityIndicator activity={room?.activity} disconnected={room?.disconnected} waiting={room?.state === 'waiting_approval'} />{canInterrupt && !mobile && <span className="board-interrupt">esc to interrupt</span>}</div>}
      {!mobile && <BackgroundTaskWaiting key={`${room?.localSessionId}:${room?.backgroundEpoch}:${room?.backgroundTasks?.sessionId}`} snapshot={room?.backgroundTasks} disconnected={room?.disconnected} onOpen={onOpenBackgroundTask} />}
    </div></ChatScrollCommit>
    <form className={`board-composer${shellMode ? ' shell-mode' : ''}${dragging ? ' drag-active' : ''}`} onSubmit={send} {...dragHandlers}>
      {commands.commandPicker && <><CommandPicker {...commands.pickerProps} />{mobile && <Button variant="secondary" size="compact" className="board-command-close" type="button" onClick={commands.closeCommandPicker}>关闭命令</Button>}</>}
      {(shellError || commands.commandError) && <ErrorState>✗ {shellError || commands.commandError}</ErrorState>}
      {attachments.length > 0 && <ul className="board-attachments" aria-label="附件">{attachments.map(attachment => <li key={attachment.id}>· {attachment.file?.name || attachment.name}<CloseButton iconSize={12} disabled={locked} aria-label={`移除 ${attachment.file?.name || attachment.name}`} onClick={() => { onRemoveAttachment(attachment.id); setNotice(''); }} /></li>)}</ul>}
      {mobile ? <div className="board-input-row">{input}{running && <Button variant="secondary" size="compact" className="board-input-stop" type="button" disabled={disabled || room?.disconnected} onClick={onAbort}>停止</Button>}</div> : input}
      {dragging && <div className="board-drop-overlay">松开以添加图片或文件</div>}
      {notice && <p className="board-attachment-notice" role="status">{notice}</p>}
    </form>
    {!mobile && <BoardStatus agent={agent} context={room?.context} quota={quota} />}
  </section>;
}
