const NAVIGATION_SCRIPT = `<script data-preview-navigation>
(() => {
  history.pushState = history.replaceState.bind(history);
  const replaceLink = event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || link.hasAttribute('download')) return;
    const target = link.getAttribute('target');
    if (target && target.toLowerCase() !== '_self') return;
    const href = link.getAttribute('href');
    if (!href.includes('#')) return;
    let next;
    try { next = new URL(href, location.href); } catch { return; }
    const current = new URL(location.href);
    if (next.origin !== current.origin || next.pathname !== current.pathname || next.search !== current.search) return;
    event.preventDefault();
    location.replace(next.href);
  };
  window.addEventListener('click', () => {
    window.removeEventListener('click', replaceLink);
    window.addEventListener('click', replaceLink);
  }, true);
})();
</script>`;

function withPreviewNavigation(bytes) {
  const order = bytes[0] === 0xff && bytes[1] === 0xfe ? 'le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'be' : null;
  const bomLength = order ? 2 : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const source = order === 'be'
    ? Buffer.from(bytes.subarray(0, bytes.length - bytes.length % 2)).swap16().toString('utf16le')
    : bytes.toString(order ? 'utf16le' : 'latin1');
  const doctype = /^(?:\ufeff|\xef\xbb\xbf)?(?:\s|<!--(?:-?>|[\s\S]*?--!?>)|<\?[^>]*>|<!(?!--|doctype\b)[^>]*>)*<!doctype(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(source);
  const offset = doctype ? doctype[0].length * (order ? 2 : 1) : bomLength;
  const script = Buffer.from(NAVIGATION_SCRIPT, order ? 'utf16le' : 'utf8');
  if (order === 'be') script.swap16();
  return Buffer.concat([bytes.subarray(0, offset), script, bytes.subarray(offset)]);
}

module.exports = { withPreviewNavigation };
