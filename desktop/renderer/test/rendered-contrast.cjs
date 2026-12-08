module.exports = function collectRenderedContrast(selectors) {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const painter = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = value => { painter.clearRect(0, 0, 1, 1); painter.fillStyle = value; painter.fillRect(0, 0, 1, 1); const [r, g, b, a] = painter.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const over = (front, back) => { const alpha = front[3] + back[3] * (1 - front[3]); return [...[0, 1, 2].map(i => alpha ? (front[i] * front[3] + back[i] * back[3] * (1 - front[3])) / alpha : 0), alpha]; };
  const luminance = color => color.slice(0, 3).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
  return selectors.flatMap(([role, selector]) => [...document.querySelectorAll(selector)].filter(n => getComputedStyle(n).visibility === 'visible' && n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0).map(n => {
    const color = getComputedStyle(n).color, layers = [];
    let foreground = rgba(color), background = [0, 0, 0, 0];
    for (let node = n; node; node = node.parentElement) {
      const c = getComputedStyle(node), opacity = Number(c.opacity), fill = rgba(c.backgroundColor);
      if (c.filter !== 'none' || c.mixBlendMode !== 'normal' || (c.backgroundImage !== 'none' && background[3] < 1)) throw Error('Unsupported contrast paint: ' + node.className);
      foreground = over(foreground, fill); background = over(background, fill);
      foreground[3] *= opacity; background[3] *= opacity;
      layers.push({ node: node.className || node.tagName, color: c.backgroundColor, opacity });
    }
    foreground = over(foreground, [255, 255, 255, 1]); background = over(background, [255, 255, 255, 1]);
    const ink = luminance(foreground), surface = luminance(background);
    return { role, text: n.textContent, color, foreground, background, layers, ratio: (Math.max(ink, surface) + .05) / (Math.min(ink, surface) + .05) };
  }));
};
