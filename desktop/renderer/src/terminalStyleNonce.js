export function withTerminalStyleNonce(host, nonce, action) {
  if (!nonce) throw new Error('缺少终端样式口令，请更新 App。');
  const document = host.ownerDocument;
  const descriptor = Object.getOwnPropertyDescriptor(document, 'createElement');
  const createElement = document.createElement;
  document.createElement = function (name, options) {
    const element = createElement.call(this, name, options);
    if (this === document && element.localName === 'style') element.nonce = nonce;
    return element;
  };
  try { return action(); }
  finally {
    if (descriptor) Object.defineProperty(document, 'createElement', descriptor);
    else delete document.createElement;
  }
}

export function openWithStyleNonce(terminal, host, nonce) {
  return withTerminalStyleNonce(host, nonce, () => terminal.open(host));
}
