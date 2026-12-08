module.exports = function measureFontSamples(selectors = []) {
  const visible = node => node.checkVisibility() && node.getBoundingClientRect().width > 0;
  const overlaps = (first, second) => Math.min(first.right, second.right) - Math.max(first.left, second.left) > 1 && Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top) > 1;
  const probe = document.createElement('span');
  Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', fontSize: 'var(--font-aux)' });
  document.body.append(probe);
  const aux = parseFloat(getComputedStyle(probe).fontSize);
  probe.remove();
  const measure = node => {
    const style = getComputedStyle(node), box = node.getBoundingClientRect(), parent = node.parentElement.getBoundingClientRect();
    const range = document.createRange();
    const textRects = [...node.childNodes].filter(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim()).flatMap(child => { range.selectNodeContents(child); return [...range.getClientRects()]; });
    const siblingRects = [...node.parentElement.children].filter(sibling => sibling !== node && visible(sibling)).flatMap(sibling => {
      range.selectNodeContents(sibling);
      return [...range.getClientRects()];
    });
    const ellipsis = style.textOverflow === 'ellipsis' && ['hidden', 'clip'].includes(style.overflowX);
    return {
      text: node.textContent, fontSize: parseFloat(style.fontSize), aux,
      inside: box.left >= parent.left - 1 && box.right <= parent.right + 1 && box.top >= parent.top - 1 && box.bottom <= parent.bottom + 1 && textRects.every(rect => (ellipsis || (rect.left >= parent.left - 1 && rect.right <= parent.right + 1)) && rect.top >= parent.top - 1 && rect.bottom <= parent.bottom + 1),
      overlap: textRects.some(rect => siblingRects.some(other => overlaps(rect, other))),
    };
  };
  const points = Object.fromEntries(selectors.map(selector => [selector, [...document.querySelectorAll(selector)].filter(visible).map(measure)]));
  const rules = [];
  const walk = (list, conditions = []) => {
    for (const rule of list) {
      if (rule.type === CSSRule.IMPORT_RULE) { walk(rule.styleSheet.cssRules, conditions); continue; }
      if (rule.type === CSSRule.MEDIA_RULE && !matchMedia(rule.conditionText).matches) continue;
      if (rule.selectorText && [...rule.style].some(property => property === 'font' || property === 'font-size')) {
        const pseudo = /::(?:before|after)$/.exec(rule.selectorText)?.[0];
        try {
          const nodes = [...document.querySelectorAll(pseudo ? rule.selectorText.slice(0, -pseudo.length) : rule.selectorText)].filter(visible);
          if (nodes.length) rules.push({ selector: rule.selectorText, conditions, font: rule.style.font, fontSize: rule.style.fontSize, nodes: nodes.map(node => ({ ...measure(node), fontSize: parseFloat(getComputedStyle(node, pseudo).fontSize) })) });
        } catch (error) { if (error.name !== 'SyntaxError') throw error; }
      }
      if (rule.cssRules) walk(rule.cssRules, rule.conditionText ? [...conditions, rule.conditionText] : conditions);
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
  return { points, rules };
};
