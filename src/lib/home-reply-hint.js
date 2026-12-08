function renderHomeReplyHint(hint, names) {
  return hint.replace(/\{(name|as)\}/g, (_, key) => names[key]);
}

module.exports = renderHomeReplyHint;
