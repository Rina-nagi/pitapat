const blankStyle = { getPropertyValue: () => '' };

export const themeEnvironment = { getComputedStyle: () => blankStyle, document: { documentElement: {} } };

export function installThemeEnvironment() {
  globalThis.getComputedStyle ??= themeEnvironment.getComputedStyle;
  globalThis.document ??= themeEnvironment.document;
}
