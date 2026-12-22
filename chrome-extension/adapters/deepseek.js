(function (root, factory) {
  const adapter = factory(root.__NWA_UTILS__);
  if (root.__NWA_ADAPTERS__) root.__NWA_ADAPTERS__.register(adapter);
  if (typeof module !== 'undefined' && module.exports) module.exports = { adapter };
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils) {
  utils = utils || (typeof globalThis !== 'undefined' ? globalThis.__NWA_UTILS__ : null);
  const thinkingSelectors = ['.ds-think-content', '[class*="think-content" i]', '[class*="reasoning" i]', '.think-wrapper', 'details.think'];

  function getConversationId(href) {
    try {
      const u = new URL(href || '', typeof location !== 'undefined' ? location.origin : 'https://chat.deepseek.com');
      const match = u.pathname.match(/\/a\/chat\/s\/([^/?]+)/);
      return match ? match[1] : 'root';
    } catch (_) { return 'root'; }
  }

  function detectUiMode(href, doc) {
    if (doc && typeof doc.querySelector === 'function') {
      if (doc.querySelector('.ds-think-content') ||
          doc.querySelector('button[aria-pressed="true"][aria-label*="DeepThink" i], button[aria-pressed="true"][class*="deepthink" i], [class*="deepthink"][aria-pressed="true"]')) return 'deepthink';
    }
    return 'standard';
  }

  function getThinkingSelectors() { return thinkingSelectors.slice(); }

  function extractResponse(respEl) {
    if (utils && typeof utils.stripThinkingNodes === 'function') return utils.stripThinkingNodes(respEl, thinkingSelectors);
    const text = respEl ? (respEl.textContent || respEl.innerText || '') : '';
    return { bodyText: text.trim(), reasoningText: '' };
  }

  function getUserTurns(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const candidates = doc.querySelectorAll('[class*="ds-message"], [class*="chat-message"], [class*="message"]');
    return Array.from(candidates).filter((node) => {
      const className = String(node.className || '');
      const role = node.getAttribute?.('data-role') || node.getAttribute?.('data-message-role') || '';
      return /user/i.test(className) || /user/i.test(role);
    });
  }

  function getResponseContainers(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    // DeepSeek renders assistant answers inside .ds-markdown (user messages do NOT use .ds-markdown).
    const markdownNodes = Array.from(doc.querySelectorAll('.ds-markdown')).filter((node) => {
      if (node.closest?.('.ds-think-content, [class*="think-content" i], [class*="reasoning" i], .think-wrapper')) return false;
      return !!(node.textContent || '').trim();
    });
    if (markdownNodes.length > 0) return markdownNodes;
    const fallback = doc.querySelectorAll('[class*="assistant-message"], [data-role="assistant"], [data-message-role="assistant"]');
    return Array.from(fallback).filter((node) => !!(node.textContent || '').trim());
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute?.('aria-disabled') === 'true') return false;
    const cls = String(btn.className || '');
    if (/(?:^|\s|--)disabled(?:\s|$)/i.test(cls)) return false;
    return true;
  }

  function findPromptEditor(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('textarea#chat-input') ||
      doc.querySelector('textarea[placeholder*="DeepSeek" i]') ||
      doc.querySelector('textarea[placeholder*="Message" i]') ||
      doc.querySelector('textarea');
  }

  function findComposerActionButton(doc, editor) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const explicit = doc.querySelector('button[aria-label*="Send" i], button[aria-label*="Gửi" i], button[type="submit"], [role="button"][aria-label*="Send" i], [role="button"][aria-label*="Gửi" i]');
    if (explicit) return explicit;
    // DeepSeek's round blue ↑ / ■ action button often has NO aria-label; locate the last icon button in the composer
    let scope = editor ? editor.parentElement : null;
    for (let depth = 0; depth < 5 && scope; depth++) {
      if (typeof scope.querySelectorAll === 'function') {
        const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((el) => {
          if (utils && typeof utils.isVisibleElement === 'function' && !utils.isVisibleElement(el)) return false;
          const label = `${el.textContent || ''} ${el.getAttribute?.('aria-label') || ''}`.trim();
          if (/deepthink|search|attach|upload|tìm kiếm|suy luận/i.test(label)) return false;
          if (el.querySelector?.('input[type="file"]')) return false;
          return true;
        });
        if (btns.length > 0) return btns[btns.length - 1];
      }
      scope = scope.parentElement;
    }
    return null;
  }

  function isGenerating(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    if (doc.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], [role="button"][aria-label*="Stop" i], [role="button"][aria-label*="Dừng" i], [class*="streaming-cursor" i], [class*="stop-square" i], [class*="typing-cursor" i]')) {
      return true;
    }
    // DeepSeek invariant: when textarea is empty, ONLY treat the action button as Stop if it is enabled,
    // full-opacity (not visually dimmed), and renders a square <rect> stop glyph (not an idle send arrow).
    const editor = findPromptEditor(doc);
    if (editor && String(editor.value || '').trim().length === 0) {
      const actionBtn = findComposerActionButton(doc, editor);
      if (actionBtn && isButtonEnabled(actionBtn)) {
        const hasStopSquare = Boolean(actionBtn.querySelector?.('svg rect, [class*="stop" i]'));
        let visuallyActive = true;
        if (typeof getComputedStyle === 'function') {
          try {
            const st = getComputedStyle(actionBtn);
            if (st && Number(st.opacity) < 0.7) visuallyActive = false;
          } catch (_) {}
        }
        if (hasStopSquare && visuallyActive) return true;
      }
    }
    return false;
  }

  function getSendButton(doc) {
    const editor = findPromptEditor(doc);
    if (editor && String(editor.value || '').trim().length === 0) return null;
    return findComposerActionButton(doc, editor);
  }

  function insertPromptText(editor, text) {
    if (!editor) return false;
    try {
      const str = String(text);
      if (typeof editor.focus === 'function') { try { editor.focus(); } catch (_) {} }
      const prototype = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null;
      const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(editor, str);
      else editor.value = str;
      if (typeof editor.dispatchEvent === 'function') {
        if (typeof InputEvent === 'function') {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: str }));
        } else if (typeof Event === 'function') {
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (typeof Event === 'function') {
          editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      return true;
    } catch (_) {
      return utils && utils.setEditorTextSafe ? utils.setEditorTextSafe(editor, text) : false;
    }
  }

  function submitComposer(doc, editor) {
    const ed = editor || findPromptEditor(doc);
    // If textarea is already empty, prompt was already submitted; never click the Stop button!
    if (ed && String(ed.value || '').trim().length === 0) return true;
    const button = getSendButton(doc);
    if (button && isButtonEnabled(button) && typeof button.click === 'function') {
      if (utils && typeof utils.triggerClick === 'function') utils.triggerClick(button);
      else button.click();
      return true;
    }
    if (ed && typeof ed.dispatchEvent === 'function' && typeof KeyboardEvent === 'function') {
      try { ed.focus?.(); } catch (_) {}
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: false, bubbles: true, cancelable: true, composed: true };
      ed.dispatchEvent(new KeyboardEvent('keydown', opts));
      ed.dispatchEvent(new KeyboardEvent('keyup', opts));
    }
    return false;
  }

  function detectRateLimitOrBusy(doc) {
    if (utils && typeof utils.detectHumanIntervention === 'function') {
      const result = utils.detectHumanIntervention(doc);
      return result.required ? { humanInterventionRequired: true, reason: result.reason, code: result.code } : { humanInterventionRequired: false, reason: '', code: '' };
    }
    return { humanInterventionRequired: false, reason: '', code: '' };
  }

  function startNewChat(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    for (const el of doc.querySelectorAll('a, button, [role="button"], div')) {
      const t = (el.textContent || el.getAttribute?.('aria-label') || '').trim();
      if (/^(?:new chat|cuộc trò chuyện mới|开启新对话)$/i.test(t) && typeof el.click === 'function') {
        if (!el.children || el.children.length <= 3) {
          el.click();
          return true;
        }
      }
    }
    return false;
  }

  const adapter = {
    id: 'deepseek',
    label: 'DeepSeek Web',
    supportsNativeMcp: false,
    supportsDomToolLoop: true,
    supportsWebProxy: true,
    matches(url) { return /^https:\/\/chat\.deepseek\.com(?:\/|$)/i.test(String(url || '')); },
    getConversationId,
    detectUiMode,
    getThinkingSelectors,
    extractResponse,
    getUserTurns,
    getResponseContainers,
    isGenerating,
    findPromptEditor,
    getSendButton,
    insertPromptText,
    submitComposer,
    detectRateLimitOrBusy,
    startNewChat
  };
  return adapter;
});
