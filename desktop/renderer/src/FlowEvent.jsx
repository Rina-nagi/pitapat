import React, { createContext, useContext } from 'react';
import Button from './Button.jsx';
import { elapsed } from './timeText.js';

export const OpenWorkspaceSection = createContext(null);

function clock(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// Raw event rows are terminal-only noise (the conversation view deliberately
// keeps its quiet shape). The single definition lives here: FlowEvent hides
// them on every surface that reaches it (Trace / turnItem / message.flow), and
// TurnTimeline filters them out of its process groups so a raw-only group does
// not leave an empty disclosure frame.
export const conversationHidesFlow = event => event?.kind === 'raw';

export function flowHeading(event) {
  const process = event.kind === 'process' || event.kind === 'process-error';
  const glyph = process ? '⚙' : event.kind === 'error' ? '×' : '⟳';
  const side = event.kind === 'recovered' && Number.isFinite(event.durationMs)
    ? elapsed(event.durationMs)
    : clock(event.ts);
  return { glyph, side };
}

export default function FlowEvent({ event, standalone = false, messageId }) {
  const openSection = useContext(OpenWorkspaceSection);
  if (conversationHidesFlow(event)) return null;
  const { glyph, side } = flowHeading(event);
  const stderrLines = event.kind === 'process' && event.text.startsWith('stderr · ')
    ? event.text.split(/\r\n?|\n/)
    : [];
  if (stderrLines.length > 6) {
    return <details className={`flow-event flow-${event.kind} stderr-collapsible${standalone ? ' is-standalone' : ''}`} role="status" data-chat-message-id={messageId}>
      <summary>
        <span className="flow-glyph stderr-chevron" aria-hidden="true">▸</span>
        <span className="flow-text"><span className="stderr-preview">{stderrLines.slice(0, 6).join('\n')}</span><span className="stderr-full">{event.text}</span></span>
        {side && <time className="flow-time" dateTime={event.ts}>{side}</time>}
      </summary>
    </details>;
  }
  return <div className={`flow-event flow-${event.kind}${standalone ? ' is-standalone' : ''}`} role="status" data-chat-message-id={messageId}>
    <span className="flow-glyph" aria-hidden="true">{glyph}</span>
    <span className="flow-text">{event.text}{event.settingsSection && openSection && <Button variant="link" size="compact" onClick={() => openSection(event.settingsSection)}>更改</Button>}</span>
    {side && <time className="flow-time" dateTime={event.ts}>{side}</time>}
  </div>;
}
