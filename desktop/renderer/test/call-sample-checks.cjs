const readPage = (root = 'body', frame = 'main.call') => `(() => {
  const width = innerWidth, height = innerHeight;
  const box = rect => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
  const clipOf = node => node.closest('.call-log')?.getBoundingClientRect() || { top: 0, bottom: height };
  const shown = (node, rect) => {
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || Number(style.opacity) === 0 || rect.width < 1 || rect.height < 1) return false;
    const clip = clipOf(node);
    return rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1;
  };
  const top = document.querySelector('dialog[open]') || document.querySelector(${JSON.stringify(root)});
  const texts = [];
  const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.data.trim()) continue;
    const parent = node.parentElement, style = getComputedStyle(parent), range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (!shown(parent, rect)) continue;
      texts.push({ text: node.data.trim().slice(0, 24), rect: box(rect), color: style.color, size: parseFloat(style.fontSize), weight: Number(style.fontWeight) });
    }
  }
  const buttons = [...top.querySelectorAll('button, [role="menuitem"], [role="menuitemradio"]')].map(node => {
    const rect = node.getBoundingClientRect(), icon = node.querySelector('svg')?.getBoundingClientRect();
    return { label: node.getAttribute('aria-label') || node.textContent.trim(), rect: box(rect), icon: icon && box(icon), color: getComputedStyle(node).color, disabled: node.disabled === true, shown: shown(node, rect) };
  }).filter(button => button.shown);
  const outside = [...document.querySelectorAll(${JSON.stringify(`${frame} *`)})].filter(node => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && (rect.left < -0.5 || rect.right > width + 0.5);
  }).map(node => node.className || node.tagName);
  const log = document.querySelector('.call-log');
  return { width, height, texts, buttons, outside, sidewaysScroll: document.scrollingElement.scrollWidth > width || Boolean(log && log.scrollWidth > log.clientWidth) };
})()`;

const channel = value => {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const parseColor = text => {
  const [r, g, b, a = 1] = text.match(/[\d.]+/g).map(Number);
  return { rgb: [r, g, b], alpha: a };
};

function pixelsIn(bitmap, size, scale, rect) {
  const pixels = [];
  const left = Math.max(0, Math.floor(rect.x * scale)), right = Math.min(size.width, Math.ceil((rect.x + rect.width) * scale));
  const top = Math.max(0, Math.floor(rect.y * scale)), bottom = Math.min(size.height, Math.ceil((rect.y + rect.height) * scale));
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const at = (y * size.width + x) * 4;
      pixels.push([bitmap[at + 2], bitmap[at + 1], bitmap[at]]);
    }
  }
  return pixels;
}

function contrastIn(bitmap, size, scale, rect, color) {
  const pixels = pixelsIn(bitmap, size, scale, rect);
  if (!pixels.length) return null;
  const { rgb, alpha } = parseColor(color);
  const textLight = luminance(rgb);
  const background = pixels.map(pixel => ({ pixel, light: luminance(pixel) }))
    .sort((a, b) => Math.abs(b.light - textLight) - Math.abs(a.light - textLight))
    .slice(0, Math.max(1, Math.floor(pixels.length * 0.4)));
  const against = entry => {
    const shown = rgb.map((value, index) => value * alpha + entry.pixel[index] * (1 - alpha));
    return ratio(luminance(shown), entry.light);
  };
  return { typical: against(background[Math.floor(background.length / 2)]), worst: against(background[Math.floor(background.length * 0.9)] || background.at(-1)) };
}

const large = text => text.size >= 24 || (text.size >= 18.5 && text.weight >= 700);
const round = value => Math.round(value * 100) / 100;

function judge(page, image) {
  const size = image.getSize(), bitmap = image.toBitmap(), scale = size.width / page.width;
  const texts = page.texts.map(text => {
    const measured = contrastIn(bitmap, size, scale, text.rect, text.color);
    const need = large(text) ? 3 : 4.5;
    return { text: text.text, size: text.size, need, typical: measured && round(measured.typical), worst: measured && round(measured.worst) };
  });
  const icons = page.buttons.filter(button => button.icon && !button.disabled).map(button => {
    const measured = contrastIn(bitmap, size, scale, button.icon, button.color);
    return { label: button.label, need: 3, typical: measured && round(measured.typical) };
  });
  const small = page.buttons.filter(button => button.rect.width < 24 || button.rect.height < 24).map(button => button.label);
  return {
    textBelow: texts.filter(text => text.typical != null && text.typical < text.need),
    iconBelow: icons.filter(icon => icon.typical != null && icon.typical < icon.need),
    lowestText: texts.toSorted((a, b) => a.typical - b.typical).slice(0, 3),
    smallTargets: small, outside: page.outside, sidewaysScroll: page.sidewaysScroll,
  };
}

module.exports = { readPage, judge };
