(function (root, factory) {
  const api = factory(root.__NWA_UTILS__, root.__NWA_ADAPTERS__);
  root.__NWA_DOM_LOOP__ = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils, registry) {
  const processedCallKeys = new Set();
  let adapter = null;
  let timer = null;
  let proxyTimer = null;
  let started = false;
  let autoExecute = false;
  let quietMs = 1200;
  let retryNudges = new Map();
  let activeProxyJob = null;
  let activeProxyStartedAt = 0;
  let pollInFlight = false;
  let contextInvalidated = false;
  let lastHeartbeatAt = 0;
  let portConnectedAt = 0;
  let reconnectTimer = null;
  let listenersBound = false;
  let badge = null;
  let statusBanner = null;
  let tabId = null;
  let keepalivePort = null;
  let bgDelaySeq = 0;
  const bgDelayWaiters = new Map();

  function isInvalidatedError(err) {
    return /Extension context invalidated/i.test(String(err || ''));
  }

  function handleContextInvalidated() {
    if (contextInvalidated) return;
    contextInvalidated = true;
    stop();
    statusText('NWA DOM Loop: extension reloaded (re-attaching…)');
  }

  function ensureKeepalivePort(forceReconnect) {
    if (contextInvalidated) return null;
    if (keepalivePort && !forceReconnect) {
      // Proactively rotate the MV3 port every 4 minutes before Chromium's 5-minute idle kill
      if (portConnectedAt && (Date.now() - portConnectedAt) < 240000) {
        return keepalivePort;
      }
      try { keepalivePort.disconnect(); } catch (_) {}
      keepalivePort = null;
    } else if (keepalivePort && forceReconnect) {
      try { keepalivePort.disconnect(); } catch (_) {}
      keepalivePort = null;
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.connect === 'function') {
        if (!chrome.runtime.id) {
          handleContextInvalidated();
          return null;
        }
        const port = chrome.runtime.connect({ name: 'mcp-autopilot-keepalive' });
        portConnectedAt = Date.now();
        port.onMessage.addListener((msg) => {
          if (!msg || contextInvalidated) return;
          if (msg.type === 'MCP_BG_DELAY_DONE' && bgDelayWaiters.has(msg.id)) {
            const resolve = bgDelayWaiters.get(msg.id);
            bgDelayWaiters.delete(msg.id);
            resolve();
          } else if (msg.type === 'MCP_AUTOPILOT_TICK' && started) {
            pollProxy().catch(() => {});
            if (typeof document !== 'undefined') runDomLoopOnce(document).catch(() => {});
          }
        });
        port.onDisconnect.addListener(() => {
          const lastErr = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
          keepalivePort = null;
          portConnectedAt = 0;
          for (const [, resolve] of bgDelayWaiters) resolve();
          bgDelayWaiters.clear();
          if (isInvalidatedError(lastErr) || (typeof chrome !== 'undefined' && chrome.runtime && !chrome.runtime.id)) {
            handleContextInvalidated();
            return;
          }
          if (started && !reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (started && !contextInvalidated) ensureKeepalivePort(false);
            }, 1000);
          }
        });
        keepalivePort = port;
      }
    } catch (err) {
      keepalivePort = null;
      portConnectedAt = 0;
      if (isInvalidatedError(err)) handleContextInvalidated();
    }
    return keepalivePort;
  }

  function bgSleep(ms) {
    const port = ensureKeepalivePort(false);
    if (port) {
      return new Promise((resolve) => {
        const id = ++bgDelaySeq;
        const fallback = setTimeout(() => {
          if (bgDelayWaiters.delete(id)) resolve();
        }, ms + 2500);
        bgDelayWaiters.set(id, () => {
          clearTimeout(fallback);
          resolve();
        });
        try {
          port.postMessage({ type: 'MCP_BG_DELAY', id, ms });
        } catch (_) {
          clearTimeout(fallback);
          bgDelayWaiters.delete(id);
          setTimeout(resolve, ms);
        }
      });
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function currentLocation() {
    if (typeof location !== 'undefined') return location.href;
    return 'about:blank';
  }

  function resolveAdapter() {
    if (adapter) return adapter;
    if (registry && typeof registry.resolve === 'function') adapter = registry.resolve(currentLocation());
    return adapter;
  }

  function sendRuntimeMessage(message, timeoutMs) {
    if (contextInvalidated) return Promise.resolve({ ok: false, error: 'Extension context invalidated' });
    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 8000;
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timerId) clearTimeout(timerId);
        resolve(val);
      };
      const timerId = setTimeout(() => {
        done({ ok: false, error: 'runtime_message_timeout' });
      }, limit);
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
          if (chrome.runtime.id === undefined && typeof chrome.runtime.connect === 'function') {
            handleContextInvalidated();
            done({ ok: false, error: 'Extension context invalidated' });
            return;
          }
          chrome.runtime.sendMessage(message, (response) => {
            const lastErr = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
            if (lastErr) {
              if (isInvalidatedError(lastErr)) handleContextInvalidated();
              done(response || { ok: false, error: lastErr });
            } else {
              done(response);
            }
          });
        } else {
          done({ ok: false, error: 'Runtime messaging unavailable' });
        }
      } catch (error) {
        if (isInvalidatedError(error)) handleContextInvalidated();
        done({ ok: false, error: String(error) });
      }
    });
  }

  async function sendHeartbeat(generating, force) {
    if (contextInvalidated) return { ok: false };
    const nowMs = Date.now();
    if (!force && (nowMs - lastHeartbeatAt) < 10000) return { ok: true, throttled: true };
    const currentAdapter = resolveAdapter();
    if (!currentAdapter || typeof document === 'undefined') return { ok: false };
    lastHeartbeatAt = nowMs;
    return sendRuntimeMessage({
      type: 'NWA_WEB_PROXY_HEARTBEAT',
      provider: currentAdapter.id,
      tabId,
      convId: getConvId(),
      mode: currentAdapter.detectUiMode ? currentAdapter.detectUiMode(currentLocation(), document) : 'dom_loop',
      activeModel: currentAdapter.detectActiveModel ? currentAdapter.detectActiveModel(document) : '',
      generating: Boolean(generating)
    }, 5000);
  }

  function latestResponse(doc) {
    const currentAdapter = resolveAdapter();
    if (!currentAdapter) return null;
    const responses = currentAdapter.getResponseContainers(doc);
    return responses && responses.length ? responses[responses.length - 1] : null;
  }

  function statusText(message) {
    if (!badge) return;
    const el = badge.shadowRoot && badge.shadowRoot.querySelector('[data-status]');
    if (el) el.textContent = message;
  }

  function ensureBadge() {
    if (typeof document === 'undefined') return;
    const id = '__nwa_dom_loop_badge';
    if (document.getElementById(id)) {
      badge = document.getElementById(id);
      return;
    }
    try {
      badge = document.createElement('div');
      badge.id = id;
      badge.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
      document.documentElement.appendChild(badge);
      if (typeof badge.attachShadow === 'function') {
        const shadow = badge.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:6px;background:#fff;color:#000;border:2px solid #000;border-radius:8px;padding:8px 10px;font:700 12px system-ui">
            <div data-status>NWA DOM Loop: running</div>
            <div style="display:flex;gap:6px">
              <button data-auto-exec type="button">Auto-Exec: OFF</button>
              <button data-inject type="button">Inject Tools</button>
            </div>
          </div>`;
        const autoButton = shadow.querySelector('[data-auto-exec]');
        const injectButton = shadow.querySelector('[data-inject]');
        if (autoButton) {
          autoButton.addEventListener('click', () => {
            setAutoExecute(!autoExecute);
            autoButton.textContent = `Auto-Exec: ${autoExecute ? 'ON' : 'OFF'}`;
            statusText(`NWA DOM Loop: auto-exec ${autoExecute ? 'on' : 'off'}`);
          });
        }
        if (injectButton) {
          injectButton.addEventListener('click', () => {
            injectToolSystemPrompt().then((res) => statusText(res.ok ? 'NWA DOM Loop: tools injected' : `NWA DOM Loop: ${res.error || 'inject failed'}`)).catch(() => {});
          });
        }
      }
    } catch (_) { badge = null; }
  }

  function showHumanBanner(reason) {
    if (typeof document === 'undefined') return;
    if (statusBanner) {
      statusBanner.textContent = `NWA paused: ${reason || 'Resolve the verification or login prompt to continue'}`;
      return;
    }
    try {
      statusBanner = document.createElement('div');
      statusBanner.setAttribute('role', 'alert');
      statusBanner.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483647;background:#fff;color:#000;border:3px solid #000;padding:12px 16px;font:700 14px system-ui';
      statusBanner.textContent = `NWA paused: ${reason || 'Resolve the verification or login prompt to continue'}`;
      document.documentElement.appendChild(statusBanner);
    } catch (_) {}
  }

  function clearHumanBanner() {
    if (!statusBanner) return;
    if (typeof statusBanner.remove === 'function') statusBanner.remove();
    statusBanner = null;
  }

  function renderCard(response, call, status) {
    if (!response || typeof document === 'undefined') return null;
    let card = null;
    try {
      card = document.createElement('div');
      card.style.cssText = 'margin:10px 0;padding:10px;background:#000;color:#fff;border:2px solid #fff;border-radius:8px;font:700 12px system-ui';
      const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
      card.innerHTML = '';
      const title = document.createElement('div');
      title.textContent = `Tool: ${call.tool || '(unnamed)'}`;
      const argsEl = document.createElement('div');
      argsEl.textContent = `Arguments: ${args.length > 180 ? args.slice(0, 180) + '...' : args}`;
      const statusEl = document.createElement('div');
      statusEl.setAttribute('data-nwa-status', '1');
      statusEl.textContent = `Status: ${status}`;
      card.appendChild(title);
      card.appendChild(argsEl);
      card.appendChild(statusEl);
      const controls = document.createElement('div');
      controls.style.cssText = 'display:flex;gap:8px;margin-top:8px;';
      for (const [label, handler] of [
        ['Approve', async () => {
          const res = await executeCall(call, card);
          const envelope = utils.formatToolResultEnvelope([res]);
          const editor = resolveAdapter()?.findPromptEditor(document);
          if (editor && envelope) {
            resolveAdapter().insertPromptText(editor, envelope);
            resolveAdapter().submitComposer(document, editor);
          }
        }],
        ['Reject', () => { statusEl.textContent = 'Status: Rejected'; }],
        ['1-Click Undo', () => sendRuntimeMessage({ type: 'NWA_DOM_TOOL_UNDO', payload: { provider: adapter && adapter.id, convId: getConvId(), tool: call.tool } })]
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.style.cssText = 'background:#fff;color:#000;border:1px solid #000;padding:6px 8px;font-weight:700';
        button.addEventListener('click', handler);
        controls.appendChild(button);
      }
      card.appendChild(controls);
      if (typeof response.appendChild === 'function') response.appendChild(card);
    } catch (_) {}
    return card;
  }

  function getConvId() {
    const currentAdapter = resolveAdapter();
    if (!currentAdapter) return 'root';
    try { return currentAdapter.getConversationId(currentLocation()) || 'root'; } catch (_) { return 'root'; }
  }

  async function executeCall(call, card) {
    const statusEl = card && typeof card.querySelector === 'function' ? card.querySelector('[data-nwa-status]') : null;
    if (statusEl) statusEl.textContent = 'Status: Running';
    const response = await sendRuntimeMessage({
      type: 'NWA_DOM_TOOL_EXEC',
      payload: { provider: adapter && adapter.id, convId: getConvId(), tool: call.tool, arguments: call.arguments }
    });
    if (statusEl) statusEl.textContent = response && response.ok !== false ? 'Status: Done' : 'Status: Error';
    return {
      id: call.id,
      tool: call.tool,
      ok: response && response.ok !== false,
      result: response && response.result != null ? response.result : response,
      error: response && response.error ? String(response.error) : ''
    };
  }

  let loopInProgress = false;
  let lastStableText = '';
  let stableSince = 0;

  async function runDomLoopOnce(doc) {
    if (loopInProgress) return;
    const currentAdapter = resolveAdapter();
    if (!currentAdapter) return;
    if (typeof currentAdapter.isGenerating === 'function' && currentAdapter.isGenerating(doc)) {
      stableSince = 0;
      statusText('NWA DOM Loop: waiting for response');
      return;
    }
    const intervention = utils && typeof utils.detectHumanIntervention === 'function'
      ? utils.detectHumanIntervention(doc)
      : { required: false, reason: '', code: '' };
    if (intervention.required) {
      showHumanBanner(intervention.reason);
      statusText('NWA DOM Loop: human intervention required');
      return;
    }
    clearHumanBanner();
    if (autoExecute && typeof currentAdapter.findAllowTarget === 'function') {
      const allowTarget = currentAdapter.findAllowTarget(doc);
      if (allowTarget && typeof allowTarget.click === 'function') {
        allowTarget.click();
        statusText('NWA DOM Loop: allow-confirmed');
      }
    }
    const response = latestResponse(doc);
    if (!response) return;
    let extracted;
    try { extracted = currentAdapter.extractResponse(response); }
    catch (_) { extracted = { bodyText: '', reasoningText: '' }; }
    const bodyText = extracted && extracted.bodyText ? extracted.bodyText : '';
    if (bodyText !== lastStableText) {
      lastStableText = bodyText;
      stableSince = Date.now();
      return;
    }
    if (!stableSince) stableSince = Date.now();
    if (Date.now() - stableSince < quietMs) return;

    const parsed = utils.parseFencedToolCalls(bodyText);
    if (parsed.truncated) {
      const convKey = getConvId();
      const count = retryNudges.get(convKey) || 0;
      if (count < 2) {
        retryNudges.set(convKey, count + 1);
        const editor = currentAdapter.findPromptEditor(doc);
        if (editor) {
          currentAdapter.insertPromptText(editor, 'Please finish the truncated NWA tool-call JSON and return a complete ```nwa_tool_call``` block.');
          currentAdapter.submitComposer(doc, editor);
        }
      }
      return;
    }
    if (!parsed.calls.length) return;

    loopInProgress = true;
    try {
      const results = [];
      for (const call of parsed.calls) {
        const key = `${getConvId()}|${call.id}|${call.tool}|${JSON.stringify(call.arguments)}`;
        if (processedCallKeys.has(key)) continue;
        processedCallKeys.add(key);
        const card = renderCard(response, call, autoExecute ? 'Running' : 'Pending Approval');
        if (autoExecute) results.push(await executeCall(call, card));
        else {
          // Approved cards execute themselves; collect no result until explicitly approved.
        }
      }
      if (results.length) {
        const envelope = utils.formatToolResultEnvelope(results);
        const editor = currentAdapter.findPromptEditor(doc);
        if (editor && envelope) {
          currentAdapter.insertPromptText(editor, envelope);
          currentAdapter.submitComposer(doc, editor);
        }
      }
    } finally {
      loopInProgress = false;
    }
  }

  async function pollProxy() {
    if (contextInvalidated) return;
    // Stuck-job watchdog: never let activeProxyJob stay stuck forever
    if (activeProxyJob && activeProxyStartedAt && (Date.now() - activeProxyStartedAt) > 120000) {
      activeProxyJob = null;
      activeProxyStartedAt = 0;
    }
    if (activeProxyJob) {
      // Keep tab registered online while a long job is running
      void sendHeartbeat(true, false);
      return;
    }
    if (pollInFlight) return;
    const currentAdapter = resolveAdapter();
    if (!currentAdapter || typeof document === 'undefined') return;
    pollInFlight = true;
    let job = null;
    try {
      ensureKeepalivePort(false);
      const requested = await sendRuntimeMessage({
        type: 'NWA_WEB_PROXY_NEXT',
        provider: currentAdapter.id,
        tabId,
        convId: getConvId(),
        mode: currentAdapter.detectUiMode ? currentAdapter.detectUiMode(currentLocation(), document) : 'dom_loop',
        activeModel: currentAdapter.detectActiveModel ? currentAdapter.detectActiveModel(document) : ''
      }, 6000);
      if (requested && requested.ok !== false) {
        lastHeartbeatAt = Date.now();
      }
      job = requested && requested.job;
    } finally {
      pollInFlight = false;
    }
    if (!job) return;
    activeProxyJob = job;
    activeProxyStartedAt = Date.now();
    const jobId = job.jobId || job.id;
    let completedSent = false;
    try {
      const intervention = utils.detectHumanIntervention(document);
      if (intervention.required) {
        showHumanBanner(intervention.reason);
        completedSent = true;
        await sendRuntimeMessage({
          type: 'NWA_WEB_PROXY_COMPLETE',
          humanInterventionRequired: true,
          jobId,
          reason: intervention.reason,
          errorCode: intervention.code,
          tabId,
          convId: getConvId(),
          provider: currentAdapter.id,
          mode: currentAdapter.detectUiMode ? currentAdapter.detectUiMode(currentLocation(), document) : 'dom_loop'
        });
        return;
      }
      if (job.startNewChat && typeof currentAdapter.startNewChat === 'function') {
        statusText(`NWA Proxy: rotating to fresh ${currentAdapter.id} chat…`);
        const rotated = currentAdapter.startNewChat(document);
        if (rotated) {
          for (let w = 0; w < 10; w++) {
            await bgSleep(280);
            const edNow = currentAdapter.findPromptEditor(document);
            const respNow = typeof currentAdapter.getResponseContainers === 'function' ? currentAdapter.getResponseContainers(document).length : 0;
            if (edNow && respNow === 0) break;
          }
        }
      }
      if ((job.modelTier || job.thinkingLevel || job.uiMode) && typeof currentAdapter.selectModelAndThinking === 'function') {
        statusText(`NWA Proxy: selecting ${job.modelTier || currentAdapter.id}${job.thinkingLevel ? ` (${job.thinkingLevel})` : ''}…`);
        await currentAdapter.selectModelAndThinking(document, {
          modelTier: job.modelTier || '',
          thinkingLevel: job.thinkingLevel || '',
          uiMode: job.uiMode || '',
          sleepFn: bgSleep
        }).catch(() => {});
      }
      // Wait briefly if a previous aborted/late turn is still streaming so its reply can never bleed into this turn
      if (typeof currentAdapter.isGenerating === 'function' && currentAdapter.isGenerating(document)) {
        statusText(`NWA Proxy: waiting for prior ${currentAdapter.id} stream to settle…`);
        for (let settle = 0; settle < 12; settle++) {
          await bgSleep(350);
          if (!currentAdapter.isGenerating(document)) break;
        }
      }

      const beforeResponses = typeof currentAdapter.getResponseContainers === 'function'
        ? currentAdapter.getResponseContainers(document)
        : [];
      const beforeCount = beforeResponses.length;
      const beforeLastEl = beforeResponses.length ? beforeResponses[beforeResponses.length - 1] : null;
      const beforeUserTurns = typeof currentAdapter.getUserTurns === 'function'
        ? currentAdapter.getUserTurns(document).length
        : 0;
      const editor = currentAdapter.findPromptEditor(document);
      if (!editor) {
        completedSent = true;
        await sendRuntimeMessage({ type: 'NWA_WEB_PROXY_COMPLETE', humanInterventionRequired: false, jobId, error: 'Prompt editor not found', errorCode: 'prompt_editor_missing', tabId, convId: getConvId(), provider: currentAdapter.id });
        return;
      }

      const readEditorText = (ed) => {
        const target = currentAdapter.findPromptEditor(document) || ed;
        if (!target) return '';
        if (utils && typeof utils.getEditorText === 'function') return utils.getEditorText(target);
        return String((target.value !== undefined ? target.value : target.textContent) || '').trim();
      };
      const isSubmissionConfirmed = (hadTextBeforeClick) => {
        const userNow = typeof currentAdapter.getUserTurns === 'function' ? currentAdapter.getUserTurns(document).length : 0;
        if (userNow > beforeUserTurns) return true;
        const respNow = typeof currentAdapter.getResponseContainers === 'function' ? currentAdapter.getResponseContainers(document) : [];
        if (respNow.length > beforeCount && respNow[respNow.length - 1] !== beforeLastEl) return true;
        if (hadTextBeforeClick && readEditorText(editor).length === 0) return true;
        return false;
      };

      statusText(`NWA Proxy: inserting prompt (${(job.prompt || '').length} chars)…`);
      currentAdapter.insertPromptText(editor, job.prompt || '');

      // Verified submission loop: NEVER treat a synthetic Enter or an already-empty editor as submitted!
      let submitted = false;
      let lastSendBtnFound = false;
      let lastSendBtnReady = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        await bgSleep(attempt === 0 ? 220 : 320);
        const edNow = currentAdapter.findPromptEditor(document) || editor;
        let currentLen = readEditorText(edNow).length;
        if (currentLen === 0 && !isSubmissionConfirmed(false)) {
          // Editor lost text before we even clicked Send — re-insert it!
          currentAdapter.insertPromptText(edNow, job.prompt || '');
          await bgSleep(220);
          currentLen = readEditorText(edNow).length;
        }
        const sendBtn = typeof currentAdapter.getSendButton === 'function' ? currentAdapter.getSendButton(document) : null;
        lastSendBtnFound = Boolean(sendBtn);
        lastSendBtnReady = Boolean(sendBtn && !sendBtn.disabled && sendBtn.getAttribute?.('aria-disabled') !== 'true');

        // If Send button still didn't activate on attempt 2 or 5, re-poke the editor to wake React/ProseMirror/Quill
        if (!lastSendBtnReady && (attempt === 2 || attempt === 5)) {
          currentAdapter.insertPromptText(edNow, job.prompt || '');
          await bgSleep(250);
          currentLen = readEditorText(edNow).length;
          const recheckBtn = typeof currentAdapter.getSendButton === 'function' ? currentAdapter.getSendButton(document) : null;
          lastSendBtnFound = Boolean(recheckBtn);
          lastSendBtnReady = Boolean(recheckBtn && !recheckBtn.disabled && recheckBtn.getAttribute?.('aria-disabled') !== 'true');
        }

        if (currentLen > 0 && (lastSendBtnReady || attempt >= 4)) {
          currentAdapter.submitComposer(document, edNow);
          await bgSleep(350);
          if (isSubmissionConfirmed(true)) {
            submitted = true;
            break;
          }
        } else if (isSubmissionConfirmed(false)) {
          submitted = true;
          break;
        }
      }

      if (!submitted) {
        const remainingLen = readEditorText(editor).length;
        // Clear stale draft so it cannot corrupt the next turn
        try { currentAdapter.insertPromptText(currentAdapter.findPromptEditor(document) || editor, ''); } catch (_) {}
        statusText(`NWA Proxy: submit failed on ${currentAdapter.id}`);
        completedSent = true;
        await sendRuntimeMessage({
          type: 'NWA_WEB_PROXY_COMPLETE',
          jobId: jobId,
          humanInterventionRequired: false,
          error: `Prompt could not be submitted on ${currentAdapter.id} tab (sendBtnFound=${lastSendBtnFound}, sendBtnReady=${lastSendBtnReady}, remainingEditorChars=${remainingLen})`,
          errorCode: 'submit_unconfirmed',
          provider: currentAdapter.id,
          tabId,
          convId: getConvId()
        });
        return;
      }

      statusText('NWA Proxy: sent, waiting reply…');
      let stableSince = Date.now();
      let lastDeltaAt = Date.now();
      let previousText = '';
      let previousReasoningText = '';
      const startedAt = Date.now();
      const deadline = startedAt + Math.min(Number(job.timeoutMs) || 75000, 90000);
      let intervened = null;
      while (Date.now() < deadline && !contextInvalidated) {
        await bgSleep(350);
        // Periodic heartbeat while generating so the bridge never marks a busy tab offline
        if ((Date.now() - lastHeartbeatAt) >= 12000) {
          void sendHeartbeat(true, true);
        }
        const intervention = utils.detectHumanIntervention(document);
        if (intervention.required) {
          intervened = intervention;
          break;
        }
        const responsesNow = currentAdapter.getResponseContainers(document);
        const count = responsesNow.length;
        const latestEl = count > 0 ? responsesNow[count - 1] : null;
        const hasNewResponse = count > beforeCount && latestEl && latestEl !== beforeLastEl;
        const generatingNow = typeof currentAdapter.isGenerating === 'function' && currentAdapter.isGenerating(document);
        if (!hasNewResponse) {
          const waitedMs = Date.now() - startedAt;
          if (!generatingNow && waitedMs > 45000) {
            break;
          }
          stableSince = Date.now();
          continue;
        }
        const extracted = currentAdapter.extractResponse(latestEl);
        const text = extracted.bodyText || '';
        const reasoningText = extracted.reasoningText || '';
        const delta = text.slice(previousText.length);
        const reasoningDelta = reasoningText.slice(previousReasoningText.length);
        if (delta || reasoningDelta) {
          statusText(`NWA Proxy: streaming (${text.length} chars)`);
          lastHeartbeatAt = Date.now();
          lastDeltaAt = Date.now();
          sendRuntimeMessage({
            type: 'NWA_WEB_PROXY_CHUNK',
            jobId: jobId,
            delta,
            reasoningDelta,
            text,
            provider: currentAdapter.id,
            mode: currentAdapter.detectUiMode ? currentAdapter.detectUiMode(currentLocation(), document) : 'dom_loop',
            tabId
          });
          previousText = text;
          previousReasoningText = reasoningText;
          stableSince = Date.now();
        }
        const effectiveQuietMs = currentAdapter.id === 'deepseek' ? Math.max(quietMs, 2200) : quietMs;
        const fenceCount = (text.match(/```/g) || []).length;
        const parsedCheck = utils && typeof utils.parseFencedToolCalls === 'function' ? utils.parseFencedToolCalls(text) : { calls: [], truncated: false, errors: [] };
        const looksIncompleteJson = (fenceCount % 2 !== 0)
          || parsedCheck.truncated
          || (/(?:"tool"|"id")\s*:/.test(text) && parsedCheck.calls.length === 0 && (Date.now() - lastDeltaAt) < 10000)
          || (parsedCheck.errors.length > 0 && parsedCheck.calls.length === 0 && (Date.now() - lastDeltaAt) < 10000);
        if (!generatingNow && !looksIncompleteJson && text.length > 0 && Date.now() - stableSince >= effectiveQuietMs) {
          break;
        }
        // Safety override: if text has been completely idle for 4.5s with balanced fences & complete JSON, finish even if Stop-button heuristic stuck true
        const stuckQuietLimit = 4500;
        if (text.length > 0 && !looksIncompleteJson && (Date.now() - lastDeltaAt) >= stuckQuietLimit) {
          break;
        }
      }
      const finalResponses = currentAdapter.getResponseContainers(document);
      const finalCandidate = finalResponses.length > beforeCount ? finalResponses[finalResponses.length - 1] : null;
      const finalResponse = (finalCandidate && finalCandidate !== beforeLastEl) ? finalCandidate : null;
      const extracted = finalResponse ? currentAdapter.extractResponse(finalResponse) : { bodyText: '', reasoningText: '' };
      statusText(intervened ? 'NWA Proxy: paused (intervention)' : (extracted.bodyText ? 'NWA Proxy: completed!' : 'NWA Proxy: no reply'));
      completedSent = true;
      await sendRuntimeMessage({
        type: 'NWA_WEB_PROXY_COMPLETE',
        jobId: jobId,
        humanInterventionRequired: !!intervened,
        reason: intervened ? intervened.reason : '',
        errorCode: intervened ? intervened.code : '',
        error: !intervened && !extracted.bodyText ? `No reply captured on ${currentAdapter.id} tab (submitted=${submitted})` : '',
        text: extracted.bodyText || '',
        bodyText: extracted.bodyText || '',
        reasoningText: extracted.reasoningText || '',
        provider: currentAdapter.id,
        mode: currentAdapter.detectUiMode ? currentAdapter.detectUiMode(currentLocation(), document) : 'dom_loop',
        tabId,
        convId: getConvId()
      });
    } catch (err) {
      statusText(`NWA Proxy: recovered from error`);
      if (!completedSent) {
        await sendRuntimeMessage({
          type: 'NWA_WEB_PROXY_COMPLETE',
          jobId: jobId,
          humanInterventionRequired: false,
          error: err && err.message ? err.message : String(err),
          errorCode: 'dom_loop_exception',
          provider: currentAdapter.id,
          tabId,
          convId: getConvId()
        }).catch(() => {});
      }
    } finally {
      activeProxyJob = null;
      activeProxyStartedAt = 0;
    }
  }

  function onVisibilityOrFocus() {
    if (!started || contextInvalidated) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    ensureKeepalivePort(false);
    pollProxy().catch(() => {});
  }

  function wake() {
    if (contextInvalidated) return { ok: false, invalidated: true };
    if (!started) start({ autoExecute });
    ensureKeepalivePort(!keepalivePort);
    void sendHeartbeat(Boolean(activeProxyJob), true);
    pollProxy().catch(() => {});
    return { ok: true, started, activeProxyJob: !!activeProxyJob };
  }

  async function injectToolSystemPrompt() {
    const currentAdapter = resolveAdapter();
    if (!currentAdapter || typeof document === 'undefined') return { ok: false, error: 'Adapter unavailable' };
    const schemaResponse = await sendRuntimeMessage({ type: 'NWA_DOM_TOOL_SCHEMA', provider: currentAdapter.id });
    const prompt = (schemaResponse && schemaResponse.prompt)
      || 'Use these coding tools via fenced JSON blocks with ```nwa_tool_call` and complete JSON objects: workspace_bootstrap, run_command, read_file, write_file, and memory_record. Do not expose tool-call thoughts or execute draft thoughts.';
    const editor = currentAdapter.findPromptEditor(document);
    if (!editor) return { ok: false, error: 'Prompt editor not found' };
    currentAdapter.insertPromptText(editor, prompt);
    return { ok: true, schema: schemaResponse && schemaResponse.schema, prompt };
  }

  function start(options) {
    if (options) {
      if (typeof options.autoExecute === 'boolean') autoExecute = options.autoExecute;
      if (Number.isFinite(options.quietMs)) quietMs = Math.max(0, options.quietMs);
      if (Number.isFinite(options.tabId)) tabId = options.tabId;
    }
    if (started && !contextInvalidated) {
      ensureKeepalivePort(false);
      return getState();
    }
    contextInvalidated = false;
    started = true;
    ensureBadge();
    ensureKeepalivePort(false);
    statusText('NWA DOM Loop: running');
    if (!listenersBound) {
      listenersBound = true;
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityOrFocus);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', onVisibilityOrFocus);
        window.addEventListener('online', onVisibilityOrFocus);
      }
    }
    timer = setInterval(() => {
      if (typeof document !== 'undefined') runDomLoopOnce(document).catch(() => {});
    }, 500);
    proxyTimer = setInterval(() => {
      if (!keepalivePort && !contextInvalidated) ensureKeepalivePort(false);
      pollProxy().catch(() => {});
    }, 1200);
    // Fire an immediate poll/heartbeat on boot so the tab appears online right away
    pollProxy().catch(() => {});
    return getState();
  }

  function stop() {
    started = false;
    if (timer) clearInterval(timer);
    if (proxyTimer) clearInterval(proxyTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    timer = null;
    proxyTimer = null;
    reconnectTimer = null;
    if (keepalivePort) {
      try { keepalivePort.disconnect(); } catch (_) {}
      keepalivePort = null;
      portConnectedAt = 0;
    }
    if (listenersBound) {
      listenersBound = false;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onVisibilityOrFocus);
        window.removeEventListener('online', onVisibilityOrFocus);
      }
    }
    statusText('NWA DOM Loop: stopped');
    return getState();
  }

  function getState() {
    return {
      started,
      provider: adapter && adapter.id,
      autoExecute,
      quietMs,
      processedCallKeys: Array.from(processedCallKeys),
      activeProxyJob: !!activeProxyJob,
      portConnected: !!keepalivePort,
      contextInvalidated
    };
  }

  return {
    start,
    stop,
    wake,
    sendHeartbeat,
    getState,
    injectToolSystemPrompt,
    setAdapter(value) { adapter = value || null; },
    setAutoExecute(value) { autoExecute = !!value; },
    runDomLoopOnce,
    pollProxy,
    processedCallKeys
  };
});
