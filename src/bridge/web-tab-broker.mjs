import { createHash } from 'node:crypto';
import { SUPPORTED_WEB_PROVIDERS } from './provider-profiles.mjs';

const TAB_TTL_MS = 30000;

function compactHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function compactMessage(message) {
  if (!message || typeof message !== 'object') return String(message ?? '');
  const role = message.role || 'message';
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => part?.text || (part?.type === 'tool_use' ? JSON.stringify(part) : '')).filter(Boolean).join('\n')
      : JSON.stringify(message.content ?? '');
  return `${role}: ${content}`;
}

export function computeDeltaPrompt({ sessionKey, messages = [], tools = [], provider = '' } = {}, state = new Map()) {
  const key = String(sessionKey || 'default');
  const prefixHash = compactHash(Array.isArray(messages) ? messages.map(compactMessage) : []);
  const previous = state.get(key);
  const canContinue = previous
    && previous.provider === provider
    && Array.isArray(messages)
    && messages.length > previous.lastMessageCount
    && previous.lastPrefixHash === compactHash(messages.slice(0, previous.lastMessageCount).map(compactMessage));

  let prompt;
  if (canContinue) {
    const delta = messages.slice(previous.lastMessageCount);
    prompt = delta.map(compactMessage).join('\n\n');
  } else {
    const framed = (Array.isArray(messages) ? messages : []).map(compactMessage).join('\n\n');
    const toolNames = (Array.isArray(tools) ? tools : []).map(tool => tool?.name || tool?.function?.name).filter(Boolean);
    prompt = `[NWA_WEB_SESSION provider="${provider}" session="${key}"]\n${framed}`;
    if (toolNames.length) prompt += `\n[AVAILABLE_LOCAL_TOOLS]\n${toolNames.join(', ')}`;
  }

  state.set(key, {
    lastMessageCount: Array.isArray(messages) ? messages.length : 0,
    lastPrefixHash: prefixHash,
    provider,
    tabId: previous?.tabId || ''
  });
  return prompt;
}

export function createWebTabBroker({
  now = () => Date.now(),
  minGapMs = Number(process.env.NWA_WEB_PROXY_MIN_GAP_MS || 1500),
  defaultTimeoutMs = 75000,
  noTabTimeoutMs = Number(process.env.NWA_WEB_PROXY_NO_TAB_TIMEOUT_MS || 8000)
} = {}) {
  const tabs = new Map();
  const queue = [];
  const inFlight = new Map();
  const waiters = new Map();
  const sessionState = new Map();
  const lastDispatchAt = new Map();
  const stats = { dispatched: 0, completed: 0, failed: 0, chunks: 0, cancelled: 0 };
  let sequence = 0;

  function purgeTabs() {
    const cutoff = now() - TAB_TTL_MS;
    for (const [tabId, tab] of tabs) {
      if (tab.lastHeartbeatAt < cutoff) tabs.delete(tabId);
    }
  }

  function registerTabHeartbeat({ provider, tabId, convId = '', mode = '', generating = false, url = '', title = '' } = {}) {
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider) || !tabId) return { ok: false };
    tabs.set(String(tabId), {
      provider,
      tabId: String(tabId),
      convId: String(convId || ''),
      mode: String(mode || ''),
      generating: Boolean(generating),
      url: String(url || ''),
      title: String(title || ''),
      lastHeartbeatAt: now()
    });
    const prior = [...tabs.keys()].length;
    return { ok: true, tabId: String(tabId), activeTabs: prior };
  }

  function listAvailableModels() {
    purgeTabs();
    const specs = [
      { id: 'gemini-web', provider: 'gemini', mode: 'chat' },
      { id: 'gemini-web-task', provider: 'gemini', mode: 'task' },
      { id: 'chatgpt-web', provider: 'chatgpt', mode: 'chat' },
      { id: 'deepseek-web', provider: 'deepseek', mode: 'chat' },
      { id: 'deepseek-web-think', provider: 'deepseek', mode: 'think' }
    ];
    return specs.map(spec => {
      const activeTabs = [...tabs.values()].filter(tab => tab.provider === spec.provider
        && (!spec.mode || spec.mode === 'chat' || tab.mode === spec.mode)).length;
      return { id: spec.id, object: 'model', owned_by: 'native-web-agent', provider: spec.provider, mode: spec.mode, online: activeTabs > 0, activeTabs };
    });
  }

  function resolveModelSpec(modelId) {
    const raw = String(modelId || '').trim();
    const id = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
    if (id === 'gemini-web-task') return { provider: 'gemini', mode: 'task', modelId: id };
    if (id === 'deepseek-web-think') return { provider: 'deepseek', mode: 'think', modelId: id };
    if (id === 'chatgpt-web') return { provider: 'chatgpt', mode: 'chat', modelId: id };
    if (id === 'deepseek-web') return { provider: 'deepseek', mode: 'chat', modelId: id };
    if (id === 'gemini-web') return { provider: 'gemini', mode: 'chat', modelId: id };
    return { provider: 'gemini', mode: 'chat', modelId: id || 'gemini-web' };
  }

  function enqueueTurn({ provider, mode = 'chat', prompt, sessionKey = 'default', conversationHash = '', timeoutMs, onChunk, onJobCreated } = {}) {
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider)) return Promise.reject(Object.assign(new Error(`Unsupported web provider: ${provider}`), { status: 400 }));
    purgeTabs();
    const hasOnlineTab = [...tabs.values()].some(t => t.provider === provider);
    return new Promise((resolve, reject) => {
      const jobId = `web-${Date.now().toString(36)}-${++sequence}`;
      const effTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : defaultTimeoutMs;
      const job = {
        jobId,
        id: jobId,
        provider,
        mode,
        prompt: String(prompt ?? ''),
        sessionKey: String(sessionKey || 'default'),
        conversationHash: String(conversationHash || ''),
        createdAt: now(),
        timeoutMs: effTimeoutMs
      };
      queue.push(job);
      waiters.set(jobId, { resolve, reject, onChunk: typeof onChunk === 'function' ? onChunk : null, timer: null, claimTimer: null });
      if (typeof onJobCreated === 'function') {
        try { onJobCreated(jobId); } catch {}
      }
      const waiter = waiters.get(jobId);
      // Fail fast if no browser tab claims the job when no tab for this provider is online
      if (!hasOnlineTab && noTabTimeoutMs > 0 && noTabTimeoutMs < effTimeoutMs) {
        waiter.claimTimer = setTimeout(() => {
          if (inFlight.has(jobId)) return;
          const queuedIndex = queue.findIndex(item => item.jobId === jobId);
          if (queuedIndex < 0) return;
          queue.splice(queuedIndex, 1);
          clearTimeout(waiter.timer);
          waiters.delete(jobId);
          stats.failed++;
          const urlHint = provider === 'deepseek'
            ? 'https://chat.deepseek.com/'
            : (provider === 'chatgpt' ? 'https://chatgpt.com/' : 'https://gemini.google.com/app');
          reject(Object.assign(
            new Error(`No active ${provider}-web browser tab connected. Open or press F5 on ${urlHint} in your browser with the Native Web Agent extension enabled.`),
            { status: 503, errorCode: 'no_active_web_tab' }
          ));
        }, noTabTimeoutMs);
      }
      waiter.timer = setTimeout(() => {
        clearTimeout(waiter.claimTimer);
        const queuedIndex = queue.findIndex(item => item.jobId === jobId);
        if (queuedIndex >= 0) queue.splice(queuedIndex, 1);
        inFlight.delete(jobId);
        waiters.delete(jobId);
        stats.failed++;
        reject(Object.assign(new Error(`The ${provider}-web tab timed out waiting for a response (${Math.round(effTimeoutMs / 1000)}s). Press F5 on the ${provider} tab if it is stuck.`), { status: 504, errorCode: 'web_timeout' }));
      }, effTimeoutMs);
    });
  }

  function claimNextJob({ provider, tabId = '', convId = '', mode = '' } = {}) {
    purgeTabs();
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider)) return { ok: true, job: null };
    if (tabId) {
      registerTabHeartbeat({ provider, tabId, convId, mode });
    }
    const serialBusy = [...inFlight.values()].some(job => job.provider === provider);
    if (serialBusy) return { ok: true, job: null };
    const last = lastDispatchAt.get(provider) || 0;
    if (now() - last < minGapMs) return { ok: true, job: null };

    let index = queue.findIndex(job => job.provider === provider);
    if (index < 0) return { ok: true, job: null };
    if (tabId) {
      const sessionMatching = queue.findIndex(job => sessionState.get(job.sessionKey)?.tabId === String(tabId) && job.provider === provider);
      if (sessionMatching >= 0) index = sessionMatching;
    }
    const [job] = queue.splice(index, 1);
    job.tabId = String(tabId || '');
    job.convId = String(convId || '');
    if (tabId) {
      const state = sessionState.get(job.sessionKey);
      sessionState.set(job.sessionKey, { ...(state || {}), tabId: String(tabId) });
    }
    inFlight.set(job.jobId, job);
    const waiter = waiters.get(job.jobId);
    if (waiter?.claimTimer) {
      clearTimeout(waiter.claimTimer);
      waiter.claimTimer = null;
    }
    lastDispatchAt.set(provider, now());
    stats.dispatched++;
    return { ok: true, job };
  }

  function pushJobChunk({ jobId, delta = '', reasoningDelta = '', provider = '', tabId = '' } = {}) {
    const waiter = waiters.get(jobId);
    if (!waiter) return { ok: false };
    const job = inFlight.get(jobId);
    const effProvider = provider || job?.provider || '';
    const effTabId = tabId || job?.tabId || '';
    if (effProvider && effTabId) {
      registerTabHeartbeat({ provider: effProvider, tabId: effTabId, convId: job?.convId || '', mode: job?.mode || '', generating: true });
    }
    if (waiter.onChunk) {
      try { waiter.onChunk({ delta: String(delta || ''), reasoningDelta: String(reasoningDelta || '') }); } catch {}
    }
    stats.chunks++;
    return { ok: true };
  }

  function completeJob({ jobId, text = '', bodyText = '', reasoningText = '', error = '', reason = '', errorCode = '', humanInterventionRequired = false, tabId = '', convId = '' } = {}) {
    const finalText = text || bodyText || '';
    const finalError = error || reason || '';
    const waiter = waiters.get(jobId);
    const job = inFlight.get(jobId);
    if (!waiter) return { ok: false, error: 'Unknown or already completed job' };
    clearTimeout(waiter.timer);
    clearTimeout(waiter.claimTimer);
    waiters.delete(jobId);
    inFlight.delete(jobId);
    if (job) {
      if (tabId) job.tabId = String(tabId);
      if (convId) job.convId = String(convId);
    }
    if (finalError || errorCode || humanInterventionRequired) {
      stats.failed++;
      const intervention = /captcha|login|sign.?in|rate.?limit|server.?busy/i.test(`${finalError} ${errorCode}`);
      const status = humanInterventionRequired || intervention
        ? (/captcha|human|login|sign.?in/i.test(`${finalError} ${errorCode}`) ? 503 : 429)
        : 502;
      const message = humanInterventionRequired
        ? `Please resolve the CAPTCHA, login, or rate limit in the browser tab, then retry. ${finalError}`.trim()
        : String(finalError || `Web provider request failed${errorCode ? ` (${errorCode})` : ''}`);
      waiter.reject(Object.assign(new Error(message), { status, errorCode: errorCode || (status === 503 ? 'human_intervention_required' : 'web_provider_error') }));
    } else {
      stats.completed++;
      waiter.resolve({ text: String(finalText || ''), reasoningText: String(reasoningText || '') });
    }
    return { ok: true };
  }

  function cancelJob(jobId) {
    const waiter = waiters.get(jobId);
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    clearTimeout(waiter.claimTimer);
    waiters.delete(jobId);
    inFlight.delete(jobId);
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].jobId === jobId) queue.splice(i, 1);
    stats.cancelled++;
    stats.failed++;
    waiter.reject(Object.assign(new Error('Web proxy job cancelled'), { status: 499, errorCode: 'cancelled' }));
    return true;
  }

  function getStatus() {
    purgeTabs();
    return {
      activeTabs: tabs.size,
      tabs: [...tabs.values()],
      queuedJobs: queue.length,
      inFlightJobs: inFlight.size,
      queue: [...queue],
      inFlight: [...inFlight.values()].map(job => ({ ...job })),
      stats: { ...stats },
      completed: stats.completed,
      failed: stats.failed
    };
  }

  return {
    registerTabHeartbeat,
    listAvailableModels,
    resolveModelSpec,
    enqueueTurn,
    claimNextJob,
    pushJobChunk,
    completeJob,
    cancelJob,
    getStatus,
    computeDeltaPrompt(args) {
      return computeDeltaPrompt(args, sessionState);
    }
  };
}
