(function (root, factory) {
  const adapter = factory(root.__NWA_UTILS__);
  if (root.__NWA_ADAPTERS__) root.__NWA_ADAPTERS__.register(adapter);
  if (typeof module !== 'undefined' && module.exports) module.exports = { adapter };
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils) {
  utils = utils || (typeof globalThis !== 'undefined' ? globalThis.__NWA_UTILS__ : null);
  const thinkingSelectors = ['model-thoughts', '[data-test-id="model-thoughts"]', '.thoughts-container', '.cdk-visually-hidden', '.sr-only', '[class*="visually-hidden"]'];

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
    // Prefer top-level response elements so nested nodes (message-content / markdown-main-panel) are never double-counted
    const primary = Array.from(doc.querySelectorAll('model-response, [data-test-id="model-response"], [data-test-id*="task-response"], task-response, .task-response'));
    if (primary.length > 0) return primary;
    const secondary = Array.from(doc.querySelectorAll('[data-message-author-role="model"], message-content'));
    if (secondary.length > 0) return secondary;
    const fallback = doc.querySelectorAll('structured-content-container, .markdown-main-panel');
    return fallback ? Array.from(fallback) : [];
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
    const selector = 'button[aria-label*="Send" i], button[aria-label*="Gửi" i], button.send-button, [data-test-id="send-button"], button[type="submit"], [role="button"][aria-label*="Send" i], [role="button"][aria-label*="Gửi" i]';
    const scopes = [composerRoot, doc].filter(Boolean);
    for (const scope of scopes) {
      if (typeof scope.querySelectorAll === 'function') {
        const btns = Array.from(scope.querySelectorAll(selector)).filter((el) => {
          const aria = String(el.getAttribute?.('aria-label') || '');
          if (/stop|dừng|ngừng|voice|mic|micro/i.test(aria)) return false;
          if (utils && typeof utils.isVisibleElement === 'function' && !utils.isVisibleElement(el)) return false;
          return true;
        });
        if (btns.length > 0) return btns[btns.length - 1];
      } else if (typeof scope.querySelector === 'function') {
        const single = scope.querySelector(selector);
        if (single) return single;
      }
    }
    return null;
  }

  function insertPromptText(editor, text) {
    return utils && utils.setEditorTextSafe ? utils.setEditorTextSafe(editor, text) : false;
  }

  function submitComposer(doc, editor) {
    const button = getSendButton(doc, editor && editor.parentElement ? editor.parentElement : doc) || getSendButton(doc, doc);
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
    // Do NOT claim verified submission when no enabled Send button was clicked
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

  function findModelSwitcherButton(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return { button: null, label: '' };
    const selectors = [
      'bard-mode-switcher button',
      '[data-test-id*="bard-mode"] button',
      '[data-test-id*="model-selector"]',
      '[data-test-id*="mode-switcher"]',
      'button[aria-label*="model" i]',
      'button[aria-label*="chế độ" i]',
      'button[aria-haspopup="menu"]'
    ];
    for (const sel of selectors) {
      for (const el of doc.querySelectorAll(sel)) {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && txt.length <= 48 && /\b(?:heli|helium|neon|carbon|hydrogen|flash|pro|auto|tự động|gemini|thinking)\b/i.test(txt)) {
          return { button: el, label: txt };
        }
      }
    }
    return { button: null, label: '' };
  }

  function detectActiveModel(doc) {
    const { label } = findModelSwitcherButton(doc);
    if (!label) return '';
    if (/\b(?:heli|helium)\b/i.test(label)) return 'heli';
    if (/\bneon\b/i.test(label)) return 'neon';
    if (/\bcarbon\b/i.test(label)) return 'carbon';
    if (/\b(?:tự động|auto)\b/i.test(label)) return 'auto';
    if (/\b(?:hydrogen|flash|fast)\b/i.test(label)) return 'heli';
    return label.toLowerCase();
  }

  function isLockedMenuItem(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') return true;
    const html = String(el.innerHTML || '');
    if (/\block\b|lock_outline/i.test(html)) return true;
    return false;
  }

  async function selectModelAndThinking(doc, { modelTier = '', thinkingLevel = '', uiMode = '', sleepFn } = {}) {
    const sleep = typeof sleepFn === 'function' ? sleepFn : (ms) => new Promise(r => setTimeout(r, ms));
    const report = { ok: true, modelSwitched: false, thinkingSwitched: false, uiModeSwitched: false };
    if (!doc || typeof doc.querySelectorAll !== 'function') return report;

    // 1. Optional Chat vs Task pill toggle (Cuộc trò chuyện / Nhiệm vụ)
    if (uiMode === 'task' || uiMode === 'chat') {
      const wantRe = uiMode === 'task' ? /^(?:nhiệm vụ|tasks?)$/i : /^(?:cuộc trò chuyện|chat)$/i;
      for (const btn of doc.querySelectorAll('button, [role="tab"], [role="button"]')) {
        const t = (btn.textContent || btn.getAttribute?.('aria-label') || '').trim();
        if (wantRe.test(t) && typeof btn.click === 'function') {
          const already = btn.getAttribute?.('aria-pressed') === 'true' || btn.getAttribute?.('aria-selected') === 'true';
          if (!already) {
            btn.click();
            await sleep(220);
            report.uiModeSwitched = true;
          }
          break;
        }
      }
    }

    const wantTier = String(modelTier || '').trim().toLowerCase();
    const wantThink = String(thinkingLevel || '').trim().toLowerCase();
    if (!wantTier && !wantThink) return report;

    const currentTier = detectActiveModel(doc);
    const needTierSwitch = Boolean(wantTier && wantTier !== currentTier);
    const needThinkSwitch = Boolean(wantThink && ['low', 'medium', 'high'].includes(wantThink));
    if (!needTierSwitch && !needThinkSwitch) return report;

    const switcher = findModelSwitcherButton(doc);
    if (!switcher.button || typeof switcher.button.click !== 'function') {
      return { ...report, ok: false, reason: 'model_switcher_not_found' };
    }

    const getMenuItems = () => Array.from(doc.querySelectorAll(
      '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, mat-option, .mdc-list-item, [role="menu"] button'
    ));

    // 2. Switch Gemini model tier (Heli / Neon / Tự động — never click locked Carbon)
    if (needTierSwitch) {
      switcher.button.click();
      await sleep(300);
      const tierRe = wantTier === 'heli' || wantTier === 'helium'
        ? /\b(?:heli|helium|trợ giúp hằng ngày|fast|flash)\b/i
        : wantTier === 'neon'
          ? /\b(?:neon|phân tích sâu hơn)\b/i
          : wantTier === 'auto'
            ? /\b(?:tự động|auto|thích ứng)\b/i
            : new RegExp(`\\b${wantTier}\\b`, 'i');
      const target = getMenuItems().find(el => !isLockedMenuItem(el) && tierRe.test((el.textContent || '').replace(/\s+/g, ' ').trim()));
      if (target && typeof target.click === 'function') {
        target.click();
        await sleep(300);
        report.modelSwitched = true;
      } else {
        try { doc.body?.click?.(); } catch (_) {}
        await sleep(150);
      }
    }

    // 3. Switch thinking level submenu (Cấp độ tư duy -> Thấp / Trung bình / Cao)
    if (needThinkSwitch) {
      const switcher2 = findModelSwitcherButton(doc);
      if (switcher2.button && typeof switcher2.button.click === 'function') {
        switcher2.button.click();
        await sleep(300);
        const thinkMenuBtn = getMenuItems().find(el => /cấp độ tư duy|thinking level|reasoning level/i.test((el.textContent || '').replace(/\s+/g, ' ').trim()));
        if (thinkMenuBtn) {
          try { thinkMenuBtn.dispatchEvent?.(new MouseEvent('mouseenter', { bubbles: true })); } catch (_) {}
          try { thinkMenuBtn.dispatchEvent?.(new MouseEvent('mouseover', { bubbles: true })); } catch (_) {}
          if (typeof thinkMenuBtn.click === 'function') thinkMenuBtn.click();
          await sleep(300);
          const lvlRe = wantThink === 'low'
            ? /\b(?:thấp|low|nhanh và hiệu quả)\b/i
            : wantThink === 'high'
              ? /\b(?:cao|high|cực kỳ kỹ lưỡng)\b/i
              : /\b(?:trung bình|medium|độ sâu cân bằng)\b/i;
          const lvlItem = getMenuItems().find(el => !isLockedMenuItem(el) && lvlRe.test((el.textContent || '').replace(/\s+/g, ' ').trim()));
          if (lvlItem && typeof lvlItem.click === 'function') {
            lvlItem.click();
            await sleep(250);
            report.thinkingSwitched = true;
          } else {
            try { doc.body?.click?.(); } catch (_) {}
          }
        } else {
          try { doc.body?.click?.(); } catch (_) {}
        }
      }
    }

    return report;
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
    detectActiveModel,
    selectModelAndThinking,
    startNewChat
  };
  return adapter;
});
