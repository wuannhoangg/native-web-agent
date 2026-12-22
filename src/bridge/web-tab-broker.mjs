import { createHash } from 'node:crypto';
import { SUPPORTED_WEB_PROVIDERS } from './provider-profiles.mjs';

const TAB_TTL_MS = Number(process.env.NWA_TAB_TTL_MS || 90000);

const MAX_TOOL_RESULT_CHARS = Number(process.env.NWA_MAX_TOOL_RESULT_CHARS || 8000);
const DEFAULT_AUTO_NEW_CHAT_TURNS = Number(process.env.NWA_AUTO_NEW_CHAT_TURNS || 16);
const DEFAULT_AUTO_NEW_CHAT_CHARS = Number(process.env.NWA_AUTO_NEW_CHAT_CHARS || 55000);

function truncateMiddle(str, maxLen) {
  const s = String(str ?? '');
  if (s.length <= maxLen) return s;
  const head = Math.floor(maxLen * 0.65);
  const tail = Math.max(0, maxLen - head - 40);
  return `${s.slice(0, head)}\n...[truncated ${s.length - head - tail} chars]...\n${s.slice(s.length - tail)}`;
}

function compactHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function compactMessage(message) {
  if (!message || typeof message !== 'object') return String(message ?? '');
  const role = message.role || 'message';
  if (role === 'tool') {
    const id = String(message.tool_call_id || message.id || '').replace(/"/g, '&quot;');
    const name = String(message.name || 'tool').replace(/"/g, '&quot;');
    const body = truncateMiddle(
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
      MAX_TOOL_RESULT_CHARS
    );
    return `[NWA_TOOL_RESULT id="${id}" tool="${name}" ok=true]\n${body}\n[/NWA_TOOL_RESULT]`;
  }
  if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const blocks = message.tool_calls.map((tc, idx) => {
      const fnName = tc?.function?.name || tc?.name || 'tool';
      let args = tc?.function?.arguments ?? tc?.arguments ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch {}
      }
      return '```nwa_tool_call\n' + JSON.stringify({ id: tc?.id || `call_${idx + 1}`, tool: fnName, arguments: args }) + '\n```';
    }).join('\n');
    const lead = typeof message.content === 'string' && message.content.trim() ? `${message.content.trim()}\n` : '';
    return `assistant: ${lead}${blocks}`;
  }
  const content = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map(part => {
          if (typeof part === 'string') return part;
          if (part?.type === 'tool_result') {
            const id = String(part.tool_use_id || '').replace(/"/g, '&quot;');
            const body = truncateMiddle(
              typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''),
              MAX_TOOL_RESULT_CHARS
            );
            return `[NWA_TOOL_RESULT id="${id}" ok=${part.is_error ? 'false' : 'true'}]\n${body}\n[/NWA_TOOL_RESULT]`;
          }
          if (part?.type === 'tool_use') {
            return '```nwa_tool_call\n' + JSON.stringify({ id: part.id || 'call_1', tool: part.name || 'tool', arguments: part.input || {} }) + '\n```';
          }
          if (part?.text) return part.text;
          return '';
        }).filter(Boolean).join('\n')
      : JSON.stringify(message.content ?? '');
  return `${role}: ${content}`;
}

export function buildHandoffPrompt({ sessionKey, messages = [], tools = [], provider = '' } = {}) {
  const arr = Array.isArray(messages) ? messages : [];
  const sysMsgs = arr.filter(m => m?.role === 'system');
  const nonSys = arr.filter(m => m?.role !== 'system');
  const recentCount = 4;
  const older = nonSys.length > recentCount ? nonSys.slice(0, nonSys.length - recentCount) : [];
  const recent = nonSys.slice(-recentCount);
  const parts = [];
  for (const s of sysMsgs) parts.push(compactMessage(s));
  if (older.length > 0) {
    const summaryLines = older.slice(-12).map((m, idx) => {
      const txt = compactMessage(m).replace(/\s+/g, ' ').trim();
      return `${idx + 1}. ${txt.slice(0, 180)}${txt.length > 180 ? '...' : ''}`;
    });
    parts.push(`[PREVIOUS_CONVERSATION_SUMMARY (${older.length} earlier turns carried over to fresh chat)]\n${summaryLines.join('\n')}`);
  }
  for (const r of recent) parts.push(compactMessage(r));
  const toolNames = (Array.isArray(tools) ? tools : []).map(tool => tool?.name || tool?.function?.name).filter(Boolean);
  let out = `[NWA_WEB_SESSION provider="${provider}" session="${String(sessionKey || 'default')}" rotated=true]\n${parts.join('\n\n')}`;
  if (toolNames.length) out += `\n[AVAILABLE_LOCAL_TOOLS]\n${toolNames.join(', ')}`;
  return out;
}

export function computeDeltaPrompt({ sessionKey, messages = [], tools = [], provider = '', forceNewChat = false } = {}, state = new Map()) {
  const key = String(sessionKey || 'default');
  const prefixHash = compactHash(Array.isArray(messages) ? messages.map(compactMessage) : []);
  const previous = state.get(key);
  const canContinue = !forceNewChat
    && previous
    && previous.provider === provider
    && Array.isArray(messages)
    && messages.length > previous.lastMessageCount
    && previous.lastPrefixHash === compactHash(messages.slice(0, previous.lastMessageCount).map(compactMessage));

  let prompt;
  if (canContinue) {
    const delta = messages.slice(previous.lastMessageCount);
    prompt = delta.map(compactMessage).join('\n\n');
  } else if (forceNewChat && Array.isArray(messages) && messages.length > 4) {
    prompt = buildHandoffPrompt({ sessionKey: key, messages, tools, provider });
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
  noTabTimeoutMs = Number(process.env.NWA_WEB_PROXY_NO_TAB_TIMEOUT_MS || 8000),
  maxTurnsBeforeRotate = DEFAULT_AUTO_NEW_CHAT_TURNS,
  maxCharsBeforeRotate = DEFAULT_AUTO_NEW_CHAT_CHARS
} = {}) {
  const tabs = new Map();
  const tabUsage = new Map(); // provider -> { turns, totalChars, lastSessionKey }
  const queue = [];
  const inFlight = new Map();
  const waiters = new Map();
  const sessionState = new Map();
  const lastDispatchAt = new Map();
  const stats = { dispatched: 0, completed: 0, failed: 0, chunks: 0, cancelled: 0, rotations: 0 };
  let sequence = 0;

  function purgeTabs() {
    const cutoff = now() - TAB_TTL_MS;
    for (const [tabId, tab] of tabs) {
      if (tab.lastHeartbeatAt < cutoff) tabs.delete(tabId);
    }
  }

  function registerTabHeartbeat({ provider, tabId, convId = '', mode = '', activeModel = '', generating = false, url = '', title = '' } = {}) {
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider) || !tabId) return { ok: false };
    tabs.set(String(tabId), {
      provider,
      tabId: String(tabId),
      convId: String(convId || ''),
      mode: String(mode || ''),
      activeModel: String(activeModel || ''),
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
      { id: 'web-auto', provider: 'auto', mode: 'chat' },
      { id: 'gemini-web', provider: 'gemini', mode: 'chat' },
      { id: 'gemini-web-heli-low', provider: 'gemini', mode: 'chat', modelTier: 'heli', thinkingLevel: 'low' },
      { id: 'gemini-web-heli-medium', provider: 'gemini', mode: 'chat', modelTier: 'heli', thinkingLevel: 'medium' },
      { id: 'gemini-web-heli-high', provider: 'gemini', mode: 'chat', modelTier: 'heli', thinkingLevel: 'high' },
      { id: 'gemini-web-neon-low', provider: 'gemini', mode: 'chat', modelTier: 'neon', thinkingLevel: 'low' },
      { id: 'gemini-web-neon-medium', provider: 'gemini', mode: 'chat', modelTier: 'neon', thinkingLevel: 'medium' },
      { id: 'gemini-web-neon-high', provider: 'gemini', mode: 'chat', modelTier: 'neon', thinkingLevel: 'high' },
      { id: 'gemini-web-task', provider: 'gemini', mode: 'task', uiMode: 'task' },
      { id: 'chatgpt-web', provider: 'chatgpt', mode: 'chat' },
      { id: 'deepseek-web', provider: 'deepseek', mode: 'chat' },
      { id: 'deepseek-web-think', provider: 'deepseek', mode: 'think' }
    ];
    return specs.map(spec => {
      const matchingTabs = spec.provider === 'auto'
        ? [...tabs.values()]
        : [...tabs.values()].filter(tab => tab.provider === spec.provider);
      const activeTabs = matchingTabs.length;
      const detectedModels = [...new Set(matchingTabs.map(t => t.activeModel).filter(Boolean))];
      return {
        id: spec.id,
        object: 'model',
        owned_by: 'native-web-agent',
        provider: spec.provider,
        mode: spec.mode,
        ...(spec.modelTier ? { modelTier: spec.modelTier } : {}),
        ...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
        ...(detectedModels.length ? { detectedModels } : {}),
        online: activeTabs > 0,
        activeTabs
      };
    });
  }

  function pickAutoProvider(preferredOrder) {
    purgeTabs();
    const order = Array.isArray(preferredOrder) && preferredOrder.length
      ? preferredOrder
      : String(process.env.NWA_WEB_SUBAGENT_ORDER || 'gemini,chatgpt,deepseek').split(',').map(s => s.trim().toLowerCase().replace(/-web.*$/, '')).filter(Boolean);
    for (const p of order) {
      if (SUPPORTED_WEB_PROVIDERS.includes(p) && [...tabs.values()].some(t => t.provider === p)) {
        return p;
      }
    }
    const anyTab = [...tabs.values()][0];
    return anyTab?.provider || 'gemini';
  }

  function resolveModelSpec(modelId) {
    const raw = String(modelId || '').trim();
    const id = (raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw).toLowerCase();
    if (id === 'web-auto' || id === 'auto' || id === 'web') {
      const picked = pickAutoProvider();
      return { provider: picked, mode: 'chat', modelId: `${picked}-web`, autoPicked: true };
    }
    if (id === 'gemini-web-heli-low' || id === 'gemini-web-fast') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-heli-low', modelTier: 'heli', thinkingLevel: 'low', uiMode: 'chat' };
    }
    if (id === 'gemini-web-heli' || id === 'gemini-web-helium' || id === 'gemini-web-heli-medium') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-heli-medium', modelTier: 'heli', thinkingLevel: 'medium', uiMode: 'chat' };
    }
    if (id === 'gemini-web-heli-high') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-heli-high', modelTier: 'heli', thinkingLevel: 'high', uiMode: 'chat' };
    }
    if (id === 'gemini-web-neon-low') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-neon-low', modelTier: 'neon', thinkingLevel: 'low', uiMode: 'chat' };
    }
    if (id === 'gemini-web-neon' || id === 'gemini-web-neon-medium') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-neon-medium', modelTier: 'neon', thinkingLevel: 'medium', uiMode: 'chat' };
    }
    if (id === 'gemini-web-neon-high') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-neon-high', modelTier: 'neon', thinkingLevel: 'high', uiMode: 'chat' };
    }
    if (id === 'gemini-web-auto') {
      return { provider: 'gemini', mode: 'chat', modelId: 'gemini-web-auto', modelTier: 'auto', thinkingLevel: '', uiMode: 'chat' };
    }
    if (id === 'gemini-web-task') {
      return { provider: 'gemini', mode: 'task', modelId: id, modelTier: '', thinkingLevel: '', uiMode: 'task' };
    }
    if (id === 'deepseek-web-think') return { provider: 'deepseek', mode: 'think', modelId: id };
    if (id === 'chatgpt-web' || id === 'gpt-web') return { provider: 'chatgpt', mode: 'chat', modelId: 'chatgpt-web' };
    if (id === 'deepseek-web') return { provider: 'deepseek', mode: 'chat', modelId: id };
    if (id === 'gemini-web') return { provider: 'gemini', mode: 'chat', modelId: id };
    return { provider: 'gemini', mode: 'chat', modelId: id || 'gemini-web' };
  }

  function shouldRotateChat({ provider, sessionKey = 'default', forceNewChat = false } = {}) {
    if (forceNewChat) return { rotate: true, reason: 'explicit_new_chat' };
    const usage = tabUsage.get(provider);
    if (!usage || usage.turns === 0) return { rotate: false, reason: '' };
    if (maxTurnsBeforeRotate > 0 && usage.turns >= maxTurnsBeforeRotate) {
      return { rotate: true, reason: `turn_limit(${usage.turns}/${maxTurnsBeforeRotate})` };
    }
    if (maxCharsBeforeRotate > 0 && usage.totalChars >= maxCharsBeforeRotate) {
      return { rotate: true, reason: `char_limit(${usage.totalChars}/${maxCharsBeforeRotate})` };
    }
    const rotateOnSessionChange = process.env.NWA_AUTO_NEW_CHAT_ON_SESSION_CHANGE !== '0';
    // Avoid thrashing "New chat" on short/fresh sessions (which triggers DeepSeek CAPTCHA/logout & slow reloads)
    if (rotateOnSessionChange && provider !== 'deepseek' && usage.turns >= 4 && sessionKey && sessionKey !== 'openai-default' && sessionKey !== 'anthropic-default' && usage.lastSessionKey && usage.lastSessionKey !== sessionKey) {
      return { rotate: true, reason: 'session_changed' };
    }
    return { rotate: false, reason: '' };
  }

  function clearQueue(providerFilter = '') {
    let cleared = 0;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!providerFilter || queue[i].provider === providerFilter) {
        const [item] = queue.splice(i, 1);
        cancelJob(item.jobId);
        cleared++;
      }
    }
    for (const [jobId, job] of [...inFlight.entries()]) {
      if (!providerFilter || job.provider === providerFilter) {
        cancelJob(jobId);
        cleared++;
      }
    }
    return { ok: true, cleared };
  }

  function enqueueTurn({ provider, mode = 'chat', modelTier = '', thinkingLevel = '', uiMode = '', prompt, sessionKey = 'default', conversationHash = '', timeoutMs, startNewChat = false, onChunk, onJobCreated } = {}) {
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider)) return Promise.reject(Object.assign(new Error(`Unsupported web provider: ${provider}`), { status: 400 }));
    purgeTabs();
    const hasOnlineTab = [...tabs.values()].some(t => t.provider === provider);
    if (startNewChat) {
      tabUsage.set(provider, { turns: 0, totalChars: 0, lastSessionKey: String(sessionKey || 'default') });
      stats.rotations++;
    }
    return new Promise((resolve, reject) => {
      const jobId = `web-${Date.now().toString(36)}-${++sequence}`;
      const effTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : defaultTimeoutMs;
      const job = {
        jobId,
        id: jobId,
        provider,
        mode,
        ...(modelTier ? { modelTier } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(uiMode ? { uiMode } : {}),
        prompt: String(prompt ?? ''),
        startNewChat: Boolean(startNewChat),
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

  function claimNextJob({ provider, tabId = '', convId = '', mode = '', activeModel = '' } = {}) {
    purgeTabs();
    if (!SUPPORTED_WEB_PROVIDERS.includes(provider)) return { ok: true, job: null };
    if (tabId) {
      registerTabHeartbeat({ provider, tabId, convId, mode, activeModel });
    }
    // Allow parallel execution across MULTIPLE tabs of the same provider when each tab holds a different model!
    const busyOnThisTab = tabId && [...inFlight.values()].some(job => job.provider === provider && job.tabId === String(tabId));
    if (busyOnThisTab) return { ok: true, job: null };
    const providerTabCount = [...tabs.values()].filter(t => t.provider === provider).length;
    const serialBusy = providerTabCount <= 1 && [...inFlight.values()].some(job => job.provider === provider);
    if (serialBusy) return { ok: true, job: null };
    const last = lastDispatchAt.get(provider) || 0;
    const effectiveMinGap = (provider === 'deepseek' && minGapMs > 0) ? Math.max(minGapMs, 2500) : minGapMs;
    if (providerTabCount <= 1 && now() - last < effectiveMinGap) return { ok: true, job: null };

    // Prefer a job whose requested modelTier matches this tab's currently activeModel!
    let index = -1;
    const normActive = String(activeModel || '').trim().toLowerCase();
    if (normActive) {
      index = queue.findIndex(job => job.provider === provider && job.modelTier && job.modelTier === normActive);
    }
    if (index < 0 && tabId) {
      index = queue.findIndex(job => sessionState.get(job.sessionKey)?.tabId === String(tabId) && job.provider === provider);
    }
    if (index < 0) {
      // If another online tab already matches job.modelTier, let that tab take it unless it's been waiting >2s
      index = queue.findIndex(job => {
        if (job.provider !== provider) return false;
        if (job.modelTier && normActive && job.modelTier !== normActive) {
          const betterTabExists = [...tabs.values()].some(t => t.provider === provider && t.activeModel === job.modelTier && t.tabId !== String(tabId));
          if (betterTabExists && (now() - job.createdAt) < 2500) return false;
        }
        return true;
      });
    }
    if (index < 0) return { ok: true, job: null };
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
      if (job.provider && job.tabId) {
        registerTabHeartbeat({ provider: job.provider, tabId: job.tabId, convId: job.convId || '', mode: job.mode || '', generating: false });
      }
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
      if (job?.provider) {
        const prev = tabUsage.get(job.provider) || { turns: 0, totalChars: 0, lastSessionKey: '' };
        tabUsage.set(job.provider, {
          turns: prev.turns + 1,
          totalChars: prev.totalChars + (job.prompt?.length || 0) + finalText.length,
          lastSessionKey: job.sessionKey || prev.lastSessionKey
        });
      }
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
      tabUsage: Object.fromEntries(tabUsage.entries()),
      stats: { ...stats },
      completed: stats.completed,
      failed: stats.failed
    };
  }

  return {
    registerTabHeartbeat,
    listAvailableModels,
    pickAutoProvider,
    resolveModelSpec,
    shouldRotateChat,
    clearQueue,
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
