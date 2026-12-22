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
    const candidates = doc.querySelectorAll('.ds-markdown, [class*="ds-message"], [class*="chat-message"], [class*="assistant-message"], [class*="message"]');
    const seen = new Set();
    return Array.from(candidates).filter((node) => {
      if (seen.has(node) || node.querySelector?.('.ds-think-content')) {
        if (node.querySelector?.('.ds-think-content')) return false;
      }
      const className = String(node.className || '');
      const role = node.getAttribute?.('data-role') || node.getAttribute?.('data-message-role') || '';
      if (/user/i.test(className) || /user/i.test(role)) return false;
      if (/think|reason/i.test(className) && !/markdown/i.test(className)) return false;
      seen.add(node);
      return !!(node.textContent || '').trim();
    });
  }

  function isGenerating(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    return !!doc.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], [role="button"][aria-label*="Stop" i], [role="button"][aria-label*="Dừng" i], [class*="streaming-cursor" i], [class*="stop-square" i], [class*="typing-cursor" i]');
  }

  function findPromptEditor(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('textarea#chat-input') ||
      doc.querySelector('textarea[placeholder*="DeepSeek" i]') ||
      doc.querySelector('textarea[placeholder*="Message" i]') ||
      doc.querySelector('textarea');
  }

  function getSendButton(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('button[aria-label*="Send" i], button[aria-label*="Gửi" i], button[type="submit"], [role="button"][aria-label*="Send" i], [role="button"][aria-label*="Gửi" i]');
  }

  function insertPromptText(editor, text) {
    if (!editor) return false;
    try {
      const prototype = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null;
      const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(editor, String(text));
      else editor.value = String(text);
      if (typeof editor.dispatchEvent === 'function') {
        if (typeof InputEvent === 'function') editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(text) }));
        else if (typeof Event === 'function') editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return true;
    } catch (_) {
      return utils && utils.setEditorTextSafe ? utils.setEditorTextSafe(editor, text) : false;
    }
  }

  function submitComposer(doc, editor) {
    const button = getSendButton(doc);
    const enabled = button && !button.disabled && button.getAttribute?.('aria-disabled') !== 'true';
    if (enabled && typeof button.click === 'function') {
      button.click();
      return true;
    }
    if (editor && typeof editor.dispatchEvent === 'function' && typeof KeyboardEvent === 'function') {
      try { editor.focus?.(); } catch (_) {}
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return true;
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
    detectRateLimitOrBusy
  };
  return adapter;
});
