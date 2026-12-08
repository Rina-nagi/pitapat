module.exports = async function measureSideIdentity(js) {
  const measure = async function () {
    const waitHover = async visible => {
      for (let i = 0; i < 100; i++) {
        if (!!document.querySelector('.ui-tooltip:popover-open') === visible) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw Error(`tooltip did not ${visible ? 'appear' : 'disappear'}`);
    };
    const hoverText = async node => {
      node.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      if (node.closest('[data-tooltip-anchor]')) await waitHover(true);
      const text = document.querySelector('.ui-tooltip:popover-open')?.textContent ?? null;
      node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
      if (text !== null) await waitHover(false);
      return text;
    };
    const unread = [];
    const selectors = [
      '[data-sidebar-device=local] .window-name', '[data-sidebar-device=local] .window-side-thread', '[data-sidebar-device=local] .window-select',
      '[data-sidebar-device=local] .window-model', '[data-sidebar-device=local] .window-status', '[data-sidebar-device=local] .window-row img',
      '.desktop:not([hidden]) .approval-inbox button', '.desktop:not([hidden]) .approval-window-name', '.desktop:not([hidden]) .approval-window-label',
      '.desktop:not([hidden]) .conversation-name', '.desktop:not([hidden]) .private-caption', '.desktop:not([hidden]) .private-caption .editable-name',
      '.desktop:not([hidden]) .private-caption .window-name', '.desktop:not([hidden]) .private-caption img', '.desktop:not([hidden]) .header-actions',
      '.desktop:not([hidden]) .conversation-header', '.home-message-meta strong', '.home-message-meta time', '.home-avatar', '.home-speaker',
      '.mobile-window', '.mobile-window strong', '.mobile-window img', '.mobile-waiting', '.mobile-window small:not(.mobile-window-thread)',
      '.mobile-heading strong', '.mobile-heading [role=group]', '.mobile-heading', '.mobile-header', '.mobile-header-actions', '.mobile-header-actions button', '.mobile-status-link',
      '.conversation-thread', '.approval-window-thread', '.mobile-window-thread', '.mobile-conversation-thread', '.home-speaker-thread',
    ];
    const box = rect => Object.fromEntries(['left', 'top', 'right', 'bottom', 'width', 'height'].map(key => [key, rect[key]]));
    const nodes = Object.fromEntries(selectors.map(selector => [selector, [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length).map(node => {
      const style = getComputedStyle(node), range = document.createRange(); range.selectNodeContents(node);
      const entry = {
        text: node.textContent, title: node.getAttribute('title'), hover: node.getAttribute('title'), ariaLabel: node.getAttribute('aria-label'), role: node.getAttribute('role'), src: node.getAttribute('src'),
        windowId: node.closest('[data-window]')?.dataset.window, messageId: node.closest('[data-chat-message-id]')?.dataset.chatMessageId,
        fontSize: style.fontSize, fontFamily: style.fontFamily, lineHeight: style.lineHeight, overflow: style.overflow,
        textOverflow: style.textOverflow, whiteSpace: style.whiteSpace, rect: box(node.getBoundingClientRect()),
        textRect: box(range.getBoundingClientRect()), parentRect: box(node.parentElement.getBoundingClientRect()),
      };
      if (entry.hover === null) unread.push([entry, node]);
      return entry;
    })]));
    for (const [entry, node] of unread) entry.hover = await hoverText(node);
    const probe = document.createElement('span'); probe.style.cssText = 'position:absolute;font-size:var(--font-aux)'; document.body.append(probe);
    const aux = parseFloat(getComputedStyle(probe).fontSize); probe.remove();
    return { viewport: { width: innerWidth, height: innerHeight }, aux, nodes };
  };
  return js(`(${measure.toString()})()`);
};
