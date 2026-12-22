(function (root, factory) {
  const adapter = factory(root.__NWA_UTILS__);
  if (root.__NWA_ADAPTERS__) root.__NWA_ADAPTERS__.register(adapter);
  if (typeof module !== 'undefined' && module.exports) module.exports = { adapter };
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils) {
  utils = utils || (typeof globalThis !== 'undefined' ? globalThis.__NWA_UTILS__ : null);
  const thinkingSelectors = ['[data-testid*="thought"]', '[class*="thought" i]', 'details[data-testid*="reason"]'];

  function getConversationId(href) {
    try {
      const u = new URL(href || '', typeof location !== 'undefined' ? location.origin : 'https://chatgpt.com');
      const match = u.pathname.match(/\/g\/[^/]+\/c\/([A-Za-z0-9_-]+)/) || u.pathname.match(/\/c\/([A-Za-z0-9_-]+)/);
      return match ? match[1] : 'root';
    } catch (_) { return 'root'; }
  }

  function detectUiMode(href, doc) {
    if (doc && typeof doc.querySelector === 'function') {
      if (doc.querySelector('[data-testid*="connector" i], [data-testid*="tool-card" i], [class*="connector" i], [class*="developer-mode" i], [aria-label*="Developer Mode" i], [data-testid*="mcp" i]')) return 'native_mcp';
    }
    return 'dom_loop';
  }

  function getUserTurns(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const modern = Array.from(doc.querySelectorAll('[data-user-message-bubble="true"]'));
    if (modern.length > 0) return modern;
    const legacy = doc.querySelectorAll('[data-message-author-role="user"]');
    return legacy ? Array.from(legacy) : [];
  }

  function getResponseContainers(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const modern = Array.from(doc.querySelectorAll('[data-markdown-text-style="assistant-message"]'));
    if (modern.length > 0) return modern;
    const dil = Array.from(doc.querySelectorAll('[data-dil-response]'));
    if (dil.length > 0) return dil;
    const legacy = doc.querySelectorAll('[data-message-author-role="assistant"]');
    if (!legacy) return [];
    const seen = new Set();
    return Array.from(legacy).filter((node) => {
      if (seen.has(node)) return false;
      seen.add(node);
      return true;
    });
  }

  function getThinkingSelectors() { return thinkingSelectors.slice(); }

  function extractResponse(respEl) {
    if (utils && typeof utils.stripThinkingNodes === 'function') return utils.stripThinkingNodes(respEl, thinkingSelectors);
    const text = respEl ? (respEl.textContent || respEl.innerText || '') : '';
    return { bodyText: text.trim(), reasoningText: '' };
  }

  function isGenerating(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    return !!doc.querySelector('button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Dừng" i]');
  }

  function findPromptEditor(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('.ProseMirror[contenteditable="true"]') ||
      doc.querySelector('#prompt-textarea') ||
      doc.querySelector('form [contenteditable="true"], [role="textbox"][contenteditable="true"], form textarea');
  }

  function getSendButton(doc) {
    if (!doc) return null;
    const selector = 'button[data-testid="send-button"], button[aria-label*="Send" i], button[aria-label*="Gửi" i], form button[type="submit"]';
    if (typeof doc.querySelectorAll === 'function') {
      const btns = Array.from(doc.querySelectorAll(selector)).filter((el) => {
        const aria = String(el.getAttribute?.('aria-label') || '');
        const tid = String(el.getAttribute?.('data-testid') || '');
        if (/stop|dừng|voice|dictate|mic|speech/i.test(`${aria} ${tid}`)) return false;
        if (utils && typeof utils.isVisibleElement === 'function' && !utils.isVisibleElement(el)) return false;
        return true;
      });
      if (btns.length > 0) return btns[btns.length - 1];
      return null;
    }
    return typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
  }

  function insertPromptText(editor, text) {
    return utils && utils.setEditorTextSafe ? utils.setEditorTextSafe(editor, text) : false;
  }

  function submitComposer(doc, editor) {
    const button = getSendButton(doc);
    const enabled = button && !button.disabled && button.getAttribute?.('aria-disabled') !== 'true';
    if (enabled && typeof button.click === 'function') {
      if (utils && typeof utils.triggerClick === 'function') utils.triggerClick(button);
      else button.click();
      return true;
    }
    if (editor && typeof editor.dispatchEvent === 'function' && typeof KeyboardEvent === 'function') {
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
      editor.dispatchEvent(new KeyboardEvent('keydown', opts));
      editor.dispatchEvent(new KeyboardEvent('keyup', opts));
    }
    // Never claim verified submission on fallback Enter alone; caller verifies editor cleared / turn added
    return false;
  }

  function findAllowTarget(doc) {
    if (!doc) return null;
    const scopes = typeof doc.querySelectorAll === 'function'
      ? Array.from(doc.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid*="confirmation" i], [data-testid*="approval" i], [class*="tool-confirm" i], [class*="connector" i]'))
      : [];
    const candidates = [];
    for (const scope of scopes) {
      if (typeof scope.querySelectorAll === 'function') candidates.push(...Array.from(scope.querySelectorAll('button, [role="button"]')));
    }
    if (candidates.length === 0 && typeof doc.querySelectorAll === 'function') {
      candidates.push(...Array.from(doc.querySelectorAll('button, [role="button"]')));
    }
    for (const el of candidates) {
      const text = (el.textContent || el.getAttribute?.('aria-label') || '').trim();
      if (/^(Confirm|Allow|Always allow|Approve)$/i.test(text) && !/cancel|deny|reject|delete|stop/i.test(text)) {
        if (scopes.length || el.closest?.('[role="dialog"], [role="alertdialog"], [data-testid*="confirmation" i], [data-testid*="approval" i], [class*="tool-confirm" i], [class*="connector" i]')) return el;
      }
    }
    return null;
  }

  function startNewChat(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    const btn = doc.querySelector(
      'a[data-testid="create-new-chat-button"], button[data-testid="create-new-chat-button"], a[href="/"], button[aria-label*="New chat" i], button[aria-label*="Đoạn chat mới" i]'
    );
    if (btn && typeof btn.click === 'function') {
      btn.click();
      return true;
    }
    if (typeof doc.querySelectorAll === 'function') {
      for (const el of doc.querySelectorAll('a, button, [role="button"]')) {
        const t = (el.textContent || el.getAttribute?.('aria-label') || '').trim();
        if (/^(?:new chat|đoạn chat mới)$/i.test(t) && typeof el.click === 'function') {
          el.click();
          return true;
        }
      }
    }
    return false;
  }

  const adapter = {
    id: 'chatgpt',
    label: 'ChatGPT Web',
    supportsNativeMcp: true,
    supportsDomToolLoop: true,
    supportsWebProxy: true,
    matches(url) { return /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(String(url || '')); },
    getConversationId,
    detectUiMode,
    getUserTurns,
    getResponseContainers,
    getThinkingSelectors,
    extractResponse,
    isGenerating,
    findPromptEditor,
    getSendButton,
    insertPromptText,
    submitComposer,
    findAllowTarget,
    startNewChat
  };
  return adapter;
});
