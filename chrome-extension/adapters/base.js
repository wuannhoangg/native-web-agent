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
    const text = textFromDocOrText(docOrText);
    const lower = text.toLowerCase();
    const captcha = /cloudflare|turnstile|captcha|verify you are human|verify you're human|challenge-platform/i.test(text);
    if (captcha) return { required: true, reason: 'Human verification is required', code: 'captcha' };
    if (/server busy/i.test(text)) return { required: true, reason: 'Server is busy', code: 'server_busy' };
    if (/\b(server busy|try again later|too many requests|rate.?limit|429)\b/i.test(text)) {
      return { required: true, reason: 'The service is busy or rate-limited', code: 'rate_limit' };
    }
    if (/session (?:has )?expired|signed out|log(?: in|on)|login wall|authentication required|sign in to continue/i.test(text)) {
      return { required: true, reason: 'Login or session confirmation is required', code: 'login' };
    }
    if (/^$/.test(lower)) return { required: false, reason: '', code: '' };
    if (/server busy/i.test(text)) return { required: true, reason: 'Server is busy', code: 'server_busy' };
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
    let bodyText = clone.textContent || clone.innerText || '';
    // Lightweight/mock DOM implementations may not automatically mutate
    // clone.textContent when a child is removed, so also remove captured text.
    for (const value of reasoningValues) bodyText = bodyText.split(value).join('');
    return { bodyText: bodyText.trim(), reasoningText: reasoning.join('\n').trim() };
  }

  function setEditorTextSafe(editor, text) {
    if (!editor) return false;
    const value = String(text == null ? '' : text);
    try {
      const tag = (editor.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input') {
        const prototype = tag === 'textarea'
          ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
          : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
        const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(editor, value);
        else editor.value = value;
        if (typeof editor.dispatchEvent === 'function') {
          if (typeof InputEvent === 'function') editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
          else if (typeof Event === 'function') editor.dispatchEvent(new Event('input', { bubbles: true }));
          if (typeof Event === 'function') editor.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      }
      if (typeof editor.focus === 'function') {
        try { editor.focus(); } catch (_) {}
      }
      if (typeof editor.select === 'function') {
        try { editor.select(); } catch (_) {}
      }
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const selection = window.getSelection();
        if (selection && typeof document !== 'undefined' && document.createRange) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.deleteContents();
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      let inserted = false;
      if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
        inserted = document.execCommand('insertText', false, value);
      }
      if (!inserted) {
        if (editor.textContent !== undefined && typeof editor.replaceChildren !== 'function') editor.textContent = value;
        else {
          if (typeof document !== 'undefined' && document.createElement) {
            const paragraph = document.createElement('p');
            paragraph.textContent = value;
            if (typeof editor.replaceChildren === 'function') editor.replaceChildren(paragraph);
            else editor.textContent = value;
          } else editor.textContent = value;
        }
      }
      if (typeof editor.dispatchEvent === 'function') {
        if (typeof InputEvent === 'function') editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
        else if (typeof Event === 'function') editor.dispatchEvent(new Event('input', { bubbles: true }));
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
    setEditorTextSafe,
    isVisibleElement
  };
  return api;
});
