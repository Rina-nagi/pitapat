import React, { useLayoutEffect, useRef } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { lineMessagePathTarget, quotedMessagePathSegments, resolveMessagePath } from './messagePath.js';
import Tooltip, { anchorAttribute, shownFocus, useTooltip } from './Tooltip.jsx';

const tags = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'blockquote', 'strong', 'em', 's', 'del', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'a'];
const marker = 'data-message-file-index', targetAttribute = 'data-message-file', pathTitle = '点一下在右栏打开';
const lineBlocks = 'p, li, td, th, h1, h2, h3, h4, h5, h6', lineEdge = node => !node || ['BR', 'UL', 'OL'].includes(node.nodeName);
function markPath(node, target) {
  node.classList.add('message-path-link');
  node.setAttribute(targetAttribute, JSON.stringify(target));
  node.setAttribute('aria-description', pathTitle);
  node.setAttribute(anchorAttribute, '');
  node.setAttribute('role', 'link');
  node.setAttribute('tabindex', '0');
}
function doubleTildeStrikeTokenizer() {
  const tokenizer = new marked.Tokenizer(), tokenizeStrike = tokenizer.del;
  tokenizer.del = function (src, ...rest) { return src.startsWith('~~') ? tokenizeStrike.call(this, src, ...rest) : undefined; };
  return tokenizer;
}
export function messageMarkdown(source, fileContext) {
  const targets = [], nonce = globalThis.crypto.randomUUID(), codeMarker = `${nonce}:code`, renderer = new marked.Renderer(), renderLink = renderer.link, renderCode = renderer.codespan;
  const tokenizer = doubleTildeStrikeTokenizer();
  renderer.link = function (token) {
    const target = fileContext && resolveMessagePath(token.href, fileContext);
    if (!target) return renderLink.call(this, token);
    const index = targets.push(target) - 1;
    return renderLink.call(this, { ...token, href: `https://message-file.invalid/${index}` }).replace('<a ', `<a ${marker}="${nonce}:${index}" `);
  };
  renderer.codespan = function (token) {
    return renderCode.call(this, token).replace('<code>', `<code ${marker}="${codeMarker}">`);
  };
  const fragment = DOMPurify.sanitize(marked.parse(source, { async: false, gfm: true, breaks: true, renderer, tokenizer }), {
    ALLOWED_TAGS: tags, ALLOWED_ATTR: ['href', 'title', 'start', 'align', marker],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll('a')) {
    const markerValue = link.getAttribute(marker), prefix = `${nonce}:`;
    link.removeAttribute(marker);
    const indexText = markerValue?.startsWith(prefix) ? markerValue.slice(prefix.length) : '';
    const index = /^[0-9]+$/.test(indexText) ? Number(indexText) : -1;
    if (Number.isSafeInteger(index) && targets[index]) {
      link.removeAttribute('href'); markPath(link, targets[index]); continue;
    }
    try {
      const url = new URL(link.getAttribute('href'));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported link');
      link.setAttribute('href', url.href);
    } catch { link.removeAttribute('href'); }
  }
  for (const code of fragment.querySelectorAll('code')) {
    const trustedSource = code.getAttribute(marker) === codeMarker;
    code.removeAttribute(marker);
    if (!fileContext || !trustedSource || code.closest('pre')) continue;
    const target = resolveMessagePath(code.textContent, fileContext);
    if (target) markPath(code, target);
  }
  for (const node of fileContext ? [...fragment.querySelectorAll(lineBlocks)].flatMap(block => [...block.childNodes]) : []) {
    const target = node.nodeType === 3 && lineEdge(node.previousSibling) && lineEdge(node.nextSibling) && lineMessagePathTarget(node.data, fileContext);
    if (!target) continue;
    const link = fragment.ownerDocument.createElement('span');
    link.textContent = node.data; markPath(link, target); node.replaceWith(link);
  }
  return fragment;
}

// Keep settled blocks, text nodes and scroll containers in place as tokens arrive.
// Only the changed tail (or markup whose meaning changed) needs DOM edits.
export function patchMessage(parent, next) {
  const previous = [...parent.childNodes], children = [...next.childNodes];
  for (let index = 0; index < children.length; index++) {
    const node = previous[index], incoming = children[index];
    if (!node) { parent.append(incoming); continue; }
    if (node.nodeType !== incoming.nodeType || node.nodeName !== incoming.nodeName) { node.replaceWith(incoming); continue; }
    if (node.nodeType === 3) {
      if (node.data === incoming.data) continue;
      if (incoming.data.startsWith(node.data)) node.appendData(incoming.data.slice(node.data.length));
      else if (node.data !== incoming.data) node.data = incoming.data;
    } else if (node.nodeType === 1) {
      for (const attribute of [...node.attributes]) if (!incoming.hasAttribute(attribute.name)) node.removeAttribute(attribute.name);
      for (const attribute of incoming.attributes) if (node.getAttribute(attribute.name) !== attribute.value) node.setAttribute(attribute.name, attribute.value);
      patchMessage(node, incoming);
    }
  }
  for (const node of previous.slice(children.length)) node.remove();
}

export function PathText({ segments, onOpenFile }) {
  if (!onOpenFile || !segments?.some(segment => segment.target)) return segments?.map(segment => segment.text).join('') || '';
  return segments.map((segment, index) => segment.target
    ? <Tooltip key={index} text={pathTitle}><span className="message-path-link" role="link" tabIndex={0} onClick={() => onOpenFile(segment.target)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenFile(segment.target); } }}>{segment.text}</span></Tooltip>
    : <React.Fragment key={index}>{segment.text}</React.Fragment>);
}

export function QuotedPathText({ text, fileContext, onOpenFile, cut = false }) {
  if (!fileContext || !onOpenFile) return text;
  return PathText({ segments: quotedMessagePathSegments(text, fileContext, cut), onOpenFile });
}

export default function MessageMarkdown({ text, streaming = false, onOpenLink, fileContext, onOpenFile }) {
  const root = useRef(null), tooltip = useTooltip();
  useLayoutEffect(() => { patchMessage(root.current, messageMarkdown(text, fileContext)); }, [text, fileContext?.deviceId, fileContext?.workspaceId, fileContext?.workspaceRoot, fileContext?.workDir]);
  const open = event => {
    const path = event.target.closest(`[${targetAttribute}]`);
    if (path && (event.type === 'click' || event.button === 1)) {
      event.preventDefault();
      try { onOpenFile?.(JSON.parse(path.getAttribute(targetAttribute))); } catch {}
      return;
    }
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    const url = link.getAttribute('href');
    if (url && (event.type === 'click' || event.button === 1)) onOpenLink?.(url);
  };
  const pathAt = event => event.target.closest?.(`[${targetAttribute}]`);
  const point = event => { const path = event.pointerType !== 'touch' && pathAt(event); if (path) tooltip.show(path); else tooltip.hide(); };
  const focus = event => { const path = pathAt(event); if (path?.matches(shownFocus)) tooltip.show(path); };
  const key = event => {
    if (event.key === 'Escape') tooltip.hide();
    if (!['Enter', ' '].includes(event.key)) return;
    const path = event.target.closest(`[${targetAttribute}]`);
    if (!path) return;
    event.preventDefault();
    try { onOpenFile?.(JSON.parse(path.getAttribute(targetAttribute))); } catch {}
  };
  return <>
    <div data-copy-body className={`message-text message-markdown${streaming ? ' streaming' : ''}`} ref={root} onClick={open} onAuxClick={open} onKeyDown={key} onPointerOver={point} onPointerLeave={tooltip.hide} onPointerDown={tooltip.hide} onFocus={focus} onBlur={tooltip.hide} />
    {tooltip.tip(pathTitle)}
  </>;
}
