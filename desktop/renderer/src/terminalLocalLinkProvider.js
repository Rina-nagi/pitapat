/*
 * Adapted from Paseo (Apache-2.0), which adapts Visual Studio Code terminal local-link provider behavior (MIT).
 * Copyright (c) Microsoft Corporation.
 * Modified for Pitapat. The Paseo and Visual Studio Code license texts are in desktop/renderer/third-party-vendored.txt.
 */

import { resolveMessagePath } from './messagePath.js';
import { MAX_LINE_LENGTH, MAX_LINK_LENGTH, detectTerminalPathLinks } from './terminalPathLinks.js';

export function createTerminalLocalLinkProvider(terminal, { fileContext, onOpenFile }) {
  return new TerminalLocalLinkProvider(terminal, fileContext, onOpenFile);
}

class TerminalLocalLinkProvider {
  constructor(terminal, fileContext, onOpenFile) {
    this.terminal = terminal;
    this.fileContext = fileContext;
    this.onOpenFile = onOpenFile;
    this.activeRequests = new Map();
  }

  async provideLinks(bufferLineNumber, callback) {
    let request = this.activeRequests.get(bufferLineNumber);
    if (!request) {
      request = this.linksForLine(bufferLineNumber);
      this.activeRequests.set(bufferLineNumber, request);
    }
    const links = await request;
    this.activeRequests.delete(bufferLineNumber);
    callback(links.length ? links : undefined);
  }

  async linksForLine(bufferLineNumber) {
    const windowed = getWindowedLineContent(this.terminal, bufferLineNumber - 1);
    if (!windowed?.text) return [];
    const links = [];
    for (const parsed of detectTerminalPathLinks(windowed.text)) {
      if (parsed.path.length > MAX_LINK_LENGTH) continue;
      const target = resolveMessagePath(parsed.path, this.fileContext, parsed.line);
      if (!target) continue;
      const range = toBufferRange(this.terminal, windowed.startLine, parsed.start, parsed.end);
      if (!range) continue;
      links.push({
        range,
        text: windowed.text.slice(parsed.start, parsed.end),
        decorations: { pointerCursor: true, underline: true },
        activate: event => { event.preventDefault(); this.onOpenFile(target); },
      });
    }
    return links;
  }
}

function getWindowedLineContent(terminal, requestedLine) {
  const buffer = terminal.buffer.active;
  let startLine = requestedLine, endLine = requestedLine;
  const line = buffer.getLine(requestedLine);
  if (!line) return null;
  const parts = [line.translateToString(true)];
  let length = parts[0].length;
  if (length > MAX_LINE_LENGTH) return null;
  while (startLine > 0 && buffer.getLine(startLine)?.isWrapped) {
    startLine -= 1;
    const previous = buffer.getLine(startLine);
    if (!previous) return null;
    const text = previous.translateToString(true);
    length += text.length;
    if (length > MAX_LINE_LENGTH) return null;
    parts.unshift(text);
  }
  while (endLine + 1 < buffer.length && buffer.getLine(endLine + 1)?.isWrapped) {
    endLine += 1;
    const next = buffer.getLine(endLine);
    if (!next) return null;
    const text = next.translateToString(true);
    length += text.length;
    if (length > MAX_LINE_LENGTH) return null;
    parts.push(text);
  }
  return { text: parts.join(''), startLine };
}

function toBufferRange(terminal, startLine, startIndex, endIndex) {
  const start = mapStringOffsetToBuffer(terminal, startLine, startIndex);
  const end = mapStringOffsetToBuffer(terminal, startLine, endIndex);
  if (!start || !end) return null;
  return { start: { x: start.x + 1, y: start.y + 1 }, end: { x: end.x, y: end.y + 1 } };
}

function mapStringOffsetToBuffer(terminal, startLine, offset) {
  const buffer = terminal.buffer.active, cell = buffer.getNullCell();
  let row = startLine, remaining = offset;
  while (true) {
    const line = buffer.getLine(row);
    if (!line) return null;
    for (let column = 0; column < line.length; column += 1) {
      if (remaining <= 0) return { y: row, x: column };
      const current = line.getCell(column, cell);
      const chars = current?.getChars() || '', width = current?.getWidth() || 0;
      if (width) {
        remaining -= chars.length || 1;
        if (isWrappedWideCharacterContinuation(buffer, cell, line.length, column, row, chars)) remaining += 1;
      }
      if (remaining <= 0) return { y: row, x: column + width };
    }
    if (remaining <= 0) return { y: row, x: line.length };
    row += 1;
  }
}

function isWrappedWideCharacterContinuation(buffer, cell, lineLength, column, row, chars) {
  if (column !== lineLength - 1 || chars !== '') return false;
  const nextLine = buffer.getLine(row + 1), nextCell = nextLine?.getCell(0, cell);
  return Boolean(nextLine?.isWrapped && nextCell?.getWidth() === 2);
}
