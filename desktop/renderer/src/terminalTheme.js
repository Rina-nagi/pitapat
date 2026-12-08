// 终端（看板与真终端）的字和颜色只有 theme.css 一份；这里把 CSS 变量读成 xterm 的 options。
const colorNames = {
  foreground: '--term-fg', cursor: '--term-accent', selectionBackground: '--term-selection',
  black: '--term-black', red: '--term-red', green: '--term-green', yellow: '--term-yellow',
  blue: '--term-blue', magenta: '--term-magenta', cyan: '--term-cyan', white: '--term-white',
  brightBlack: '--term-bright-black', brightRed: '--term-bright-red', brightGreen: '--term-bright-green',
  brightYellow: '--term-bright-yellow', brightBlue: '--term-bright-blue', brightMagenta: '--term-bright-magenta',
  brightCyan: '--term-bright-cyan', brightWhite: '--term-bright-white',
};
const pixels = (value, rootPx, name) => {
  const match = /^([\d.]+)(px|rem)$/.exec((value || '').trim());
  if (!match) throw Error(`theme.css 的 ${name} 读出来不是长度：${JSON.stringify(value)}`);
  return parseFloat(match[1]) * (match[2] === 'rem' ? rootPx : 1);
};
export function resolveTerminalOptions(read, rootPx) {
  const need = name => {
    const value = (read(name) || '').trim();
    if (!value) throw Error(`theme.css 读不到 ${name}`);
    return value;
  };
  const fontSize = pixels(need('--font-code'), rootPx, '--font-code');
  const theme = { background: need('--canvas'), cursorAccent: need('--canvas') };
  for (const [key, name] of Object.entries(colorNames)) theme[key] = need(name);
  return { fontSize, fontFamily: need('--mono'), theme };
}
export function readTerminalTheme() {
  const styles = getComputedStyle(document.documentElement);
  return resolveTerminalOptions(name => styles.getPropertyValue(name), pixels(styles.getPropertyValue('font-size'), 1, 'font-size'));
}
