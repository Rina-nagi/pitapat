import { marked } from 'marked';
import DOMPurify from 'dompurify';

const tags = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'blockquote', 'strong', 'em', 'b', 'i', 's', 'del', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'pre', 'code', 'details', 'summary', 'div', 'span', 'a'];
export function safeMarkdown(markdown) {
  const fragment = DOMPurify.sanitize(marked.parse(markdown, { async: false, gfm: true }), {
    ALLOWED_TAGS: tags, ALLOWED_ATTR: ['open', 'colspan', 'rowspan', 'class'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
  });
  for (const element of fragment.querySelectorAll('[class]')) {
    if (element.tagName === 'CODE' && element.classList.contains('language-mermaid') && element.parentElement?.tagName === 'PRE') element.className = 'language-mermaid';
    else element.removeAttribute('class');
  }
  return fragment;
}

// Mermaid accepts configuration, HTML, CSS and click handlers as part of its DSL.
// Documents are read-only: these extensions are not part of the supported surface.
export function checkDiagram(source) {
  if (source.length > 50000) throw new Error('图太大了，请拆成几张图。');
  if (/%%\s*\{|^\s*---|@\s*\{|<\s*\/?\s*[a-z!]|&(?:#|[a-z]+;)|(?:https?|file|data|javascript|vbscript):|\/\/|url\s*\(|@import|\b(?:click|classDef|linkStyle|cssClass|style|image|img|href|links?)\b/i.test(source)) throw new Error('图中的外链、HTML、样式配置或交互指令不能显示。');
}
let library;
const getMermaid = () => library ||= import('mermaid').then(({ default: mermaid }) => {
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false }, theme: 'neutral', fontFamily: 'Arial, sans-serif', suppressErrorRendering: true });
  return mermaid;
});
let sequence = 0;
export async function drawDiagram(source, target) {
  checkDiagram(source);
  const mermaid = await getMermaid(), host = document.createElement('div');
  host.className = 'mermaid-stage'; document.body.append(host);
  let sheet;
  try {
    const { svg } = await mermaid.render(`project-diagram-${++sequence}`, source, host);
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const css = [...parsed.querySelectorAll('style')].map(style => style.textContent).join('\n');
    if (/@import|@font-face|expression\s*\(|url\s*\(\s*(?!["']?#[\w-]+["']?\s*\))/i.test(css)) throw new Error('图中的外部资源不能显示。');
    const fragment = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true }, FORBID_TAGS: ['style', 'a', 'image', 'foreignObject', 'animate', 'animateMotion', 'animateTransform', 'set'], FORBID_ATTR: ['style', 'href', 'xlink:href'], RETURN_DOM_FRAGMENT: true });
    const image = fragment.querySelector('svg');
    if (!image) throw new Error('无法读取这张图。');
    image.classList.add('project-diagram'); image.setAttribute('role', 'img'); image.setAttribute('aria-label', 'Mermaid 图');
    // The App CSP forbids inline style tags. A stylesheet created from the
    // renderer's generated, resource-free rules keeps that policy intact.
    sheet = new CSSStyleSheet(); sheet.replaceSync(css); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    target.replaceChildren(fragment);
    return () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet); };
  } catch (error) {
    if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
    throw error;
  } finally { host.remove(); }
}
