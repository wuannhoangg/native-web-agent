(function (root, factory) {
  const adapter = factory(root.__NWA_UTILS__);
  if (root.__NWA_ADAPTERS__) root.__NWA_ADAPTERS__.register(adapter);
  if (typeof module !== 'undefined' && module.exports) module.exports = { adapter };
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils) {
  utils = utils || (typeof globalThis !== 'undefined' ? globalThis.__NWA_UTILS__ : null);
  const thinkingSelectors = ['model-thoughts', '[data-test-id="model-thoughts"]', '.thoughts-container'];

  function getConversationId(href) {
    try {
      const url = new URL(href || '', typeof location !== 'undefined' ? location.origin : 'https://gemini.google.com');
      const match = url.pathname.match(/^\/(?:u\/\d+\/)?(?:app|gem|tasks?)\/([^/?#]+)/i);
      if (match && match[1]) return match[1];
      const task = url.searchParams.get('task');
      if (task) return task;
      if (/^\/(?:u\/\d+\/)?(?:$|app\/?$|gem\/?$|tasks\/?$|task\/?$)/i.test(url.pathname)) return 'root';
    } catch (_) {}
    return 'root';
  }

  function detectUiMode(href, doc) {
    if (/\/(?:u\/\d+\/)?tasks?\//i.test(href || '') || /[?&]task=/i.test(href || '')) return 'task';
    if (doc && typeof doc.querySelector === 'function') {
      if (doc.querySelector('[data-test-id*="task-"], task-response, [class*="task-response" i], textarea[aria-label*="task" i]')) return 'task';
      if (typeof doc.querySelectorAll === 'function') {
        for (const btn of doc.querySelectorAll('button[aria-pressed="true"], button[aria-selected="true"], [role="tab"][aria-selected="true"]')) {
          const t = (btn.textContent || btn.getAttribute?.('aria-label') || '').trim();
          if (/^(?:task|tasks|nhiệm vụ)$/i.test(t)) return 'task';
        }
      }
    }
    return 'chat';
  }

  function requiresQuillMention(editor) {
    return !!(editor && typeof editor.matches === 'function' && editor.matches('.ql-editor'));
  }

  function getAccountTag(href) {
    const match = String(href || '').match(/\/u\/(\d+)(?:\/|$)/);
    return match ? `/u/${match[1]}` : '';
  }

  function getUserTurns(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const list = doc.querySelectorAll('user-query, [data-message-author-role="user"]');
    return list ? Array.from(list) : [];
  }

  function getResponseContainers(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const list = doc.querySelectorAll('model-response, [data-message-author-role="model"], [data-test-id="model-response"], [data-test-id*="task-response"], task-response, .task-response, message-content, structured-content-container, .markdown-main-panel');
    return list ? Array.from(list) : [];
  }

  function extractResponse(respEl) {
    if (utils && typeof utils.stripThinkingNodes === 'function') return utils.stripThinkingNodes(respEl, thinkingSelectors);
    const text = respEl ? (respEl.textContent || respEl.innerText || '') : '';
    return { bodyText: text.trim(), reasoningText: '' };
  }

  function isGenerating(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      if (doc && typeof doc.querySelector === 'function') {
        return !!doc.querySelector('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="Ngừng" i], .stop-icon');
      }
      return false;
    }
    const stops = doc.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="Ngừng" i], .stop-icon, [data-test-id="stop-button"]');
    for (const el of stops) {
      if (!utils || typeof utils.isVisibleElement !== 'function' || utils.isVisibleElement(el)) return true;
    }
    return false;
  }

  function findPromptEditor(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    return doc.querySelector('.ql-editor') || doc.querySelector('[data-test-id*="task-input"] [contenteditable], textarea[aria-label*="task" i], textarea[placeholder*="task" i], [contenteditable="true"], [contenteditable=""], textarea');
  }

  function getSendButton(doc, composerRoot) {
    const scope = composerRoot || doc;
    if (!scope || typeof scope.querySelector !== 'function') return null;
    return scope.querySelector('button[aria-label*="Send" i], button[aria-label*="Gửi" i], button.send-button, [data-test-id="send-button"], button[type="submit"], [role="button"][aria-label*="Send" i], [role="button"][aria-label*="Gửi" i]');
  }

  function insertPromptText(editor, text) {
    return utils && utils.setEditorTextSafe ? utils.setEditorTextSafe(editor, text) : false;
  }

  function submitComposer(doc, editor) {
    const button = getSendButton(doc, editor && editor.parentElement ? editor.parentElement : doc) || getSendButton(doc, doc);
    const enabled = button && !button.disabled && button.getAttribute?.('aria-disabled') !== 'true';
    if (enabled && typeof button.click === 'function') {
      button.click();
      return true;
    }
    if (editor && typeof editor.dispatchEvent === 'function' && typeof KeyboardEvent === 'function') {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return true;
    }
    return false;
  }

  function findAllowTarget(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const candidates = doc.querySelectorAll('button, [role="button"]');
    for (const el of candidates) {
      const text = (el.textContent || el.getAttribute?.('aria-label') || '').trim();
      if (/^(Allow|Always allow|Approve|Confirm|Use tool)$/i.test(text) && !/cancel|deny|reject|delete|stop/i.test(text)) return el;
    }
    return null;
  }

  function startNewChat(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    const btn = doc.querySelector(
      'a[href="/app"], a[href*="/app"][aria-label*="New" i], a[aria-label*="Cuộc trò chuyện mới" i], button[aria-label*="New chat" i], button[aria-label*="Cuộc trò chuyện mới" i], [data-test-id="new-chat-button"]'
    );
    if (btn && typeof btn.click === 'function') {
      btn.click();
      return true;
    }
    if (typeof doc.querySelectorAll === 'function') {
      for (const el of doc.querySelectorAll('a, button, [role="button"]')) {
        const t = (el.textContent || el.getAttribute?.('aria-label') || '').trim();
        if (/^(?:new chat|cuộc trò chuyện mới)$/i.test(t) && typeof el.click === 'function') {
          el.click();
          return true;
        }
      }
    }
    return false;
  }

  const adapter = {
    id: 'gemini',
    label: 'Gemini Web',
    supportsNativeMcp: true,
    supportsDomToolLoop: true,
    supportsWebProxy: true,
    matches(url) { return /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(String(url || '')); },
    getConversationId,
    detectUiMode,
    requiresQuillMention,
    getAccountTag,
    getUserTurns,
    getResponseContainers,
    getThinkingSelectors() { return thinkingSelectors.slice(); },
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
