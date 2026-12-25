window.ChatViewport = {
  capture(box) {
    const { top, bottom } = box.getBoundingClientRect();
    for (const node of box.querySelectorAll('.message[data-id]')) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top + 1 && rect.top < bottom) {
        return { id: node.dataset.id, offset: rect.top - top };
      }
    }
    return null;
  },

  restore(box, anchor, fallback) {
    const node = anchor && [...box.querySelectorAll('.message[data-id]')].find(row => row.dataset.id === anchor.id);
    if (node) box.scrollTop += node.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset;
    else box.scrollTop = fallback;
  },

  followMediaLayout(box, shouldFollow) {
    if (typeof ResizeObserver !== 'function') return;
    let readingAnchor = null;
    let lastTop = box.scrollTop;
    const rememberPosition = () => {
      lastTop = box.scrollTop;
      readingAnchor = shouldFollow() ? null : this.capture(box);
    };
    box.addEventListener('scroll', rememberPosition, { passive: true });
    const rows = new ResizeObserver(() => {
      if (!box.clientHeight) return;
      if (shouldFollow()) box.scrollTop = box.scrollHeight;
      else if (readingAnchor && Math.abs(lastTop - box.scrollTop) < 2) this.restore(box, readingAnchor, lastTop);
      rememberPosition();
    });
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof Element && node.matches('.message')) rows.unobserve(node);
        }
        for (const node of record.addedNodes) {
          if (node instanceof Element && node.matches('.message')) rows.observe(node);
        }
      }
    }).observe(box, { childList: true });
  },

  resizeComposer(input) {
    // 支持原生自适应的浏览器自己处理滚动和输入法。
    if (CSS.supports('field-sizing', 'content')) return;
    const { maxHeight, borderTopWidth, borderBottomWidth } = getComputedStyle(input);
    const max = parseFloat(maxHeight);
    if (!Number.isFinite(max)) return;
    const borders = parseFloat(borderTopWidth) + parseFloat(borderBottomWidth);
    const previousTop = input.scrollTop;
    const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    // 达到上限时避免每次增加内容都把高度暂时归零。
    if (input.offsetHeight >= max && input.scrollHeight + borders > max) {
      if (atEnd) input.scrollTop = input.scrollHeight;
      return;
    }
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + borders, max) + 'px';
    if (input.scrollHeight > input.clientHeight) input.scrollTop = atEnd ? input.scrollHeight : previousTop;
  },
};
