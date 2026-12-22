(function (root, factory) {
  const api = factory();
  root.__NWA_UTILS__ = api;
  root.__NWA_ADAPTERS__ = api.registry;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function parseFencedToolCalls(text) {
    const source = typeof text === 'string' ? text : '';
    const calls = [];
    const errors = [];
    let truncated = false;
    const fenceRe = /```(?:nwa_tool_call|mcp_call)\b[^\n]*\n?([\s\S]*?)```/gi;
    let match;
    let sawClosingFence = false;
    while ((match = fenceRe.exec(source))) {
      sawClosingFence = true;
      const raw = match[0];
      try {
        const parsed = JSON.parse(match[1].trim());
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (!item || typeof item !== 'object') {
            errors.push('Tool call block is not a JSON object');
            continue;
          }
          calls.push({
            id: String(item.id || item.call_id || ''),
            tool: String(item.tool || item.name || ''),
            arguments: item.arguments && typeof item.arguments === 'object' ? item.arguments : (item.arguments == null ? {} : item.arguments),
            raw
          });
        }
      } catch (error) {
        errors.push(error && error.message ? error.message : 'Malformed JSON');
      }
    }
    const openingRe = /```(?:nwa_tool_call|mcp_call)\b[^\n]*(?:\n|$)/gi;
    let opening;
    let matchedOpeningCount = 0;
    while ((opening = openingRe.exec(source))) matchedOpeningCount++;
    if (matchedOpeningCount > (source.match(/```/g || []).length / 2)) truncated = true;
    if (!sawClosingFence && matchedOpeningCount > 0) truncated = true;
    const tail = source.slice(source.lastSearchIndex || 0);
    if (/```(?:nwa_tool_call|mcp_call)\b[^\n]*\n?$/.test(tail)) truncated = true;
    // An opening fence without a matching closing fence is the most reliable truncated case.
    const opens = (source.match(/```(?:nwa_tool_call|mcp_call)\b/gi) || []).length;
    const closes = (source.match(/```/g) || []).length;
    if (opens > Math.floor(closes / 2)) truncated = true;
    return { calls, truncated, errors };
  }

  function formatToolResultEnvelope(results) {
    return (Array.isArray(results) ? results : []).map((entry) => {
      const id = String(entry && entry.id != null ? entry.id : '');
      const tool = String(entry && entry.tool != null ? entry.tool : '');
      const ok = entry && entry.ok === true ? 'true' : 'false';
      const value = entry && entry.ok
        ? (typeof entry.result === 'string' ? entry.result : JSON.stringify(entry.result))
        : (entry && entry.error != null ? String(entry.error) : '');
      return `[NWA_TOOL_RESULT id="${id.replace(/"/g, '&quot;')}" tool="${tool.replace(/"/g, '&quot;')}" ok=${ok}]\n${value == null ? '' : value}\n[/NWA_TOOL_RESULT]`;
    }).join('\n');
  }

  function textFromDocOrText(docOrText) {
    if (typeof docOrText === 'string') return docOrText;
    if (!docOrText) return '';
    if (typeof docOrText.textContent === 'string') return docOrText.textContent;
    if (typeof docOrText.innerText === 'string') return docOrText.innerText;
    if (typeof docOrText.body !== 'undefined') {
      return docOrText.body && (docOrText.body.innerText || docOrText.body.textContent || '');
    }
    return '';
  }

  function detectHumanIntervention(docOrText) {
    if (typeof docOrText === 'string') {
      const text = docOrText;
      if (/cloudflare|turnstile|captcha|verify you are human|verify you're human|challenge-platform/i.test(text)) {
        return { required: true, reason: 'Human verification is required', code: 'captcha' };
      }
      if (/server busy/i.test(text)) return { required: true, reason: 'Server is busy', code: 'server_busy' };
      if (/\b(try again later|too many requests|rate.?limit|429)\b/i.test(text)) {
        return { required: true, reason: 'The service is busy or rate-limited', code: 'rate_limit' };
      }
      if (/session (?:has )?expired|signed out|log(?: in|on)|login wall|authentication required|sign in to continue/i.test(text)) {
        return { required: true, reason: 'Login or session confirmation is required', code: 'login' };
      }
      return { required: false, reason: '', code: '' };
    }
    if (!docOrText) return { required: false, reason: '', code: '' };
    // For live browser Documents, inspect concrete challenge/toast/login-wall DOM nodes so normal chat
    // messages mentioning words like "cloudflare" or "log in" never false-trigger!
    if (typeof docOrText.querySelector === 'function') {
      const captchaCandidates = typeof docOrText.querySelectorAll === 'function'
        ? Array.from(docOrText.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[src*="captcha"], #cf-turnstile, #challenge-running, .cf-turnstile, [data-testid*="captcha" i]'))
        : [];
      const hasVisibleCaptcha = captchaCandidates.some((el) => {
        if (!isVisibleElement(el)) return false;
        if (typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          if (r && (r.width < 40 || r.height < 40)) return false;
        }
        return true;
      });
      if (hasVisibleCaptcha) return { required: true, reason: 'Human verification is required', code: 'captcha' };
      const hasPromptEditor = Boolean(docOrText.querySelector('#prompt-textarea, .ql-editor, textarea#chat-input, [data-test-id*="task-input"] [contenteditable], textarea[placeholder*="DeepSeek" i], textarea[placeholder*="Message" i]'));
      const alertEls = typeof docOrText.querySelectorAll === 'function'
        ? Array.from(docOrText.querySelectorAll('[role="alert"], [role="dialog"], [class*="toast" i], [class*="error-banner" i], [class*="rate-limit" i]'))
        : [];
      const alertText = alertEls.map(el => el.textContent || '').join('\n');
      if (/the server is busy|server busy/i.test(alertText)) {
        return { required: true, reason: 'Server is busy', code: 'server_busy' };
      }
      if (/too many requests|you've reached.*limit|rate limit exceeded|usage cap reached/i.test(alertText)) {
        return { required: true, reason: 'The service is busy or rate-limited', code: 'rate_limit' };
      }
      if (/verify you are human|verify you're human|complete the captcha/i.test(alertText)) {
        return { required: true, reason: 'Human verification is required', code: 'captcha' };
      }
      if (hasPromptEditor) {
        return { required: false, reason: '', code: '' };
      }
    }
    const text = textFromDocOrText(docOrText);
    if (text.length < 2500) {
      if (/turnstile|captcha|verify you are human|verify you're human|challenge-platform/i.test(text)) {
        return { required: true, reason: 'Human verification is required', code: 'captcha' };
      }
      if (/server busy/i.test(text)) {
        return { required: true, reason: 'Server is busy', code: 'server_busy' };
      }
      if (/\b(try again later|too many requests|rate.?limit|429)\b/i.test(text)) {
        return { required: true, reason: 'The service is busy or rate-limited', code: 'rate_limit' };
      }
      if (/session (?:has )?expired|signed out|login wall|authentication required|sign in to continue/i.test(text)) {
        return { required: true, reason: 'Login or session confirmation is required', code: 'login' };
      }
    }
    return { required: false, reason: '', code: '' };
  }

  function stripThinkingNodes(rootEl, thinkingSelectors) {
    if (!rootEl) return { bodyText: '', reasoningText: '' };
    let clone;
    try { clone = typeof rootEl.cloneNode === 'function' ? rootEl.cloneNode(true) : rootEl; } catch (_) { clone = rootEl; }
    const selectors = Array.isArray(thinkingSelectors) ? thinkingSelectors : [];
    const reasoning = [];
    const reasoningValues = [];
    for (const selector of selectors) {
      if (!selector) continue;
      let matches = [];
      try {
        if (typeof clone.querySelectorAll === 'function') matches = Array.from(clone.querySelectorAll(selector));
        else if (clone.matches && clone.matches(selector)) matches = [clone];
      } catch (_) {}
      for (const node of matches) {
        const value = node.textContent || node.innerText || '';
        if (value.trim()) {
          reasoning.push(value.trim());
          reasoningValues.push(value.trim());
        }
        if (typeof node.remove === 'function') node.remove();
      }
    }
    // Reconstruct rendered Markdown code blocks (<pre><code>) back into fenced ```lang\n...\n``` blocks
    // and strip UI toolbar labels like "Copy" / "Download" so tool-call JSON parses cleanly on Gemini, ChatGPT & DeepSeek!
    try {
      if (typeof clone.querySelectorAll === 'function') {
        const pres = Array.from(clone.querySelectorAll('pre'));
        for (const pre of pres) {
          const codeEl = typeof pre.querySelector === 'function' ? pre.querySelector('code') : null;
          const rawCode = (codeEl ? (codeEl.textContent || '') : (pre.textContent || '')).trim();
          let lang = '';
          const cls = String((codeEl && codeEl.className) || pre.className || '');
          const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
          if (langMatch) lang = langMatch[1];
          if (!lang && codeEl) {
            // Check sibling/parent header banner (e.g. DeepSeek/ChatGPT code-block header "nwa_tool_call Copy Download")
            const preText = String(pre.textContent || '');
            const idx = rawCode ? preText.indexOf(rawCode) : -1;
            const header = (idx > 0 ? preText.slice(0, idx) : '').replace(/\b(?:copy|copied|download|run|wrap|sao chép|tải xuống)\b/gi, ' ').trim();
            const tok = header.split(/\s+/)[0] || '';
            if (/^[a-z0-9_+-]{1,32}$/i.test(tok)) lang = tok;
          }
          if (!lang && /"tool"\s*:/.test(rawCode) && /"arguments"\s*:/.test(rawCode)) {
            lang = 'nwa_tool_call';
          }
          const fenced = `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n`;
          if (typeof pre.replaceWith === 'function') pre.replaceWith(fenced);
          else pre.textContent = fenced;
        }
        // Also inspect standalone code-block wrappers (DeepSeek .md-code-block) where header sits outside <pre>
        const wrappers = Array.from(clone.querySelectorAll('.md-code-block, [class*="code-block-header" i], [class*="code-header" i]'));
        for (const w of wrappers) {
          if (w.matches?.('.md-code-block')) {
            const banner = typeof w.querySelector === 'function' ? w.querySelector('[class*="code-block-banner" i], [class*="header" i]') : null;
            if (banner && typeof banner.remove === 'function') banner.remove();
          }
        }
      }
    } catch (_) {}
    let bodyText = clone.textContent || clone.innerText || '';
    // Lightweight/mock DOM implementations may not automatically mutate
    // clone.textContent when a child is removed, so also remove captured text.
    for (const value of reasoningValues) bodyText = bodyText.split(value).join('');
    return { bodyText: bodyText.trim(), reasoningText: reasoning.join('\n').trim() };
  }

  function getEditorText(editor) {
    if (!editor) return '';
    const tag = (editor.tagName || '').toLowerCase();
    const raw = (tag === 'textarea' || tag === 'input')
      ? String(editor.value || '')
      : String(editor.innerText || editor.textContent || '');
    return raw.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
  }

  function triggerClick(el) {
    if (!el) return false;
    const opts = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 };
    if (typeof window !== 'undefined') opts.view = window;
    try { if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (_) {}
    try { if (typeof MouseEvent === 'function') el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (_) {}
    try { if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 })); } catch (_) {}
    try { if (typeof MouseEvent === 'function') el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 })); } catch (_) {}
    try { if (typeof el.click === 'function') el.click(); } catch (_) {}
    return true;
  }

  function setEditorTextSafe(editor, text) {
    if (!editor) return false;
    const value = String(text == null ? '' : text);
    const norm = (s) => String(s || '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, ' ').trim();
    const targetNorm = norm(value);
    try {
      const tag = (editor.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input') {
        if (typeof editor.focus === 'function') { try { editor.focus(); } catch (_) {} }
        const prototype = tag === 'textarea'
          ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
          : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
        const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(editor, value);
        else editor.value = value;
        if (typeof editor.dispatchEvent === 'function') {
          if (typeof InputEvent === 'function') editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
          else if (typeof Event === 'function') editor.dispatchEvent(new Event('input', { bubbles: true }));
          if (typeof Event === 'function') editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      }

      if (typeof editor.focus === 'function') { try { editor.focus(); } catch (_) {} }

      const selectAllInEditor = () => {
        try {
          if (typeof window !== 'undefined' && typeof window.getSelection === 'function' && typeof document !== 'undefined' && typeof document.createRange === 'function') {
            const selection = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(editor);
            selection.removeAllRanges();
            selection.addRange(range);
            return { selection, range };
          }
        } catch (_) {}
        return null;
      };

      // Handle explicit empty/clear cleanly
      if (!value) {
        selectAllInEditor();
        try { if (typeof document !== 'undefined' && typeof document.execCommand === 'function') document.execCommand('delete', false); } catch (_) {}
        if (getEditorText(editor).length > 0) {
          if (typeof document !== 'undefined' && document.createElement && typeof editor.replaceChildren === 'function') {
            const p = document.createElement('p');
            p.appendChild(document.createElement('br'));
            editor.replaceChildren(p);
          } else {
            editor.textContent = '';
          }
          try {
            editor.dispatchEvent?.(typeof InputEvent === 'function'
              ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward', data: null })
              : new Event('input', { bubbles: true }));
          } catch (_) {}
        }
        return true;
      }

      // Tier 1: Native document.execCommand('insertText') — ONLY for single-line text!
      // On Quill (.ql-editor), passing newlines to execCommand('insertText') fires insertParagraph and prematurely submits line 1!
      const isMultiline = /\r?\n/.test(value);
      if (!isMultiline && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
        try {
          selectAllInEditor();
          document.execCommand('delete', false);
          selectAllInEditor();
          const ok = Boolean(document.execCommand('insertText', false, value));
          if (ok && norm(getEditorText(editor)) === targetNorm) {
            try {
              editor.dispatchEvent?.(typeof InputEvent === 'function'
                ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value })
                : new Event('input', { bubbles: true }));
            } catch (_) {}
            return true;
          }
        } catch (_) {}
      }

      // Tier 2: Synthetic ClipboardEvent('paste') with DataTransfer — natively handled by ProseMirror & Quill even when unfocused!
      if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function' && typeof editor.dispatchEvent === 'function') {
        try {
          selectAllInEditor();
          const dt = new DataTransfer();
          dt.setData('text/plain', value);
          const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
          editor.dispatchEvent(pasteEv);
          if (norm(getEditorText(editor)) === targetNorm) {
            try {
              editor.dispatchEvent(typeof InputEvent === 'function'
                ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: value })
                : new Event('input', { bubbles: true }));
            } catch (_) {}
            return true;
          }
        } catch (_) {}
      }

      // Tier 3: Structured <p> DOM replacement + InputEvent fallback
      const selInfo = selectAllInEditor();
      if (selInfo && selInfo.range) {
        try { selInfo.range.deleteContents(); } catch (_) {}
      }
      if (typeof document !== 'undefined' && document.createElement && typeof editor.replaceChildren === 'function') {
        const lines = value.split(/\r?\n/);
        const nodes = lines.map((line) => {
          const p = document.createElement('p');
          p.textContent = line;
          return p;
        });
        editor.replaceChildren(...nodes);
      } else {
        editor.textContent = value;
      }
      try { editor.classList?.remove?.('ql-blank'); } catch (_) {}
      if (typeof editor.dispatchEvent === 'function') {
        if (typeof InputEvent === 'function') {
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
        } else if (typeof Event === 'function') {
          editor.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      return true;
    } catch (_) {
      try { editor.value = value; return true; } catch (_) { try { editor.textContent = value; return true; } catch (_) { return false; } }
    }
  }

  function isVisibleElement(el) {
    if (!el) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    if (el.hidden === true) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const style = getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) return false;
      } catch (_) {}
    }
    return true;
  }

  const registry = {
    items: [],
    register(adapter) {
      if (!adapter || !adapter.id) return adapter;
      this.items = this.items.filter((item) => item.id !== adapter.id);
      this.items.push(adapter);
      return adapter;
    },
    resolve(url) {
      for (const adapter of this.items) {
        const matches = typeof adapter.matches === 'function' ? adapter.matches(url) : false;
        if (matches) return adapter;
      }
      return null;
    },
    list() { return this.items.slice(); }
  };

  const api = {
    registry,
    parseFencedToolCalls,
    formatToolResultEnvelope,
    detectHumanIntervention,
    stripThinkingNodes,
    getEditorText,
    triggerClick,
    setEditorTextSafe,
    isVisibleElement
  };
  return api;
});
