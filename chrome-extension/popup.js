const bridgeEl = document.getElementById('bridge-state');
const tabEl = document.getElementById('tab-state');
const cardsEl = document.getElementById('cards-state');
const msgEl = document.getElementById('msg');

function detectPopupProvider(tab) {
  const url = String(tab?.url || '');
  if (/^https:\/\/gemini\.google\.com\//i.test(url)) return 'Gemini';
  if (/^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i.test(url)) return 'ChatGPT';
  if (/^https:\/\/chat\.deepseek\.com\//i.test(url)) return 'DeepSeek';
  return '';
}

async function findSupportedTab() {
  if (!chrome?.tabs?.query) return null;
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (detectPopupProvider(activeTabs[0])) return activeTabs[0];
  for (const url of [
    'https://gemini.google.com/*',
    'https://chatgpt.com/*',
    'https://chat.openai.com/*',
    'https://chat.deepseek.com/*'
  ]) {
    const tabs = await chrome.tabs.query({ url });
    if (tabs[0]) return tabs[0];
  }
  return null;
}

async function ensureInjectedAndSend(tab, payload) {
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { target: 'MCP_POPUP_CONTROL', ...payload });
    if (res) return res;
  } catch {}
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  await new Promise(r => setTimeout(r, 150));
  return await chrome.tabs.sendMessage(tab.id, { target: 'MCP_POPUP_CONTROL', ...payload });
}

async function refreshStatus() {
  try {
    const r = await fetch('http://127.0.0.1:8788/api/autopilot/nudge?sinceMediaId=9007199254740991&omitDataUri=1', { cache: 'no-store' });
    if (r.ok) {
      const d = await r.json();
      bridgeEl.textContent = 'ONLINE (' + (d.activeWorkspace || 'mcp') + ')';
      bridgeEl.className = 'val pill-ok';
    } else {
      bridgeEl.textContent = 'HTTP ' + r.status;
      bridgeEl.className = 'val pill-warn';
    }
  } catch {
    bridgeEl.textContent = 'Offline (:8788)';
    bridgeEl.className = 'val pill-warn';
  }

  try {
    const tab = await findSupportedTab();
    if (!tab) {
      tabEl.textContent = 'No supported AI tab open';
      cardsEl.textContent = '—';
      return;
    }
    const provider = detectPopupProvider(tab);
    let modeLabel = provider;
    if (provider === 'Gemini') {
      modeLabel = /\/(?:u\/\d+\/)?tasks?\//i.test(tab.url) ? 'Gemini (Task)' : 'Gemini (Chat)';
    }
    const tagButton = document.getElementById('btn-tag');
    if (tagButton) tagButton.disabled = provider !== 'Gemini';
    tabEl.textContent = modeLabel;
    const st = await ensureInjectedAndSend(tab, { action: 'status' });
    if (st?.ok) {
      const statusText = provider === 'Gemini'
        ? (st.active ? 'ACTIVE (' + (st.approvedCount || 0) + ' ok / ' + (st.proceededCount || 0) + ' go)' : 'PAUSED')
        : (st.active ? `ACTIVE${st.autoExecute ? ' • Auto-Exec ON' : ''}` : 'PAUSED');
      tabEl.textContent = modeLabel + ' • ' + statusText;
      tabEl.className = 'val ' + (st.active ? 'pill-ok' : 'pill-warn');
      cardsEl.textContent = st.attachedCards?.length ? st.attachedCards.join(', ') : 'None in box';
    }
  } catch {
    tabEl.textContent = 'Ready to inject';
  }
}

document.getElementById('btn-activate').addEventListener('click', async () => {
  const tab = await findSupportedTab();
  if (!tab) {
    await chrome.tabs.create({ url: 'https://gemini.google.com/app' });
    window.close();
    return;
  }
  await chrome.tabs.update(tab.id, { active: true });
  const res = await ensureInjectedAndSend(tab, { action: 'resume' });
  msgEl.textContent = res?.ok ? 'Auto-Pilot active on Gemini tab.' : 'Injected into Gemini tab.';
  await refreshStatus();
});

document.getElementById('btn-tag').addEventListener('click', async () => {
  const tab = await findSupportedTab();
  if (detectPopupProvider(tab) !== 'Gemini') {
    msgEl.textContent = 'The MCP card button is Gemini-only.';
    return;
  }
  if (!tab) {
    msgEl.textContent = 'Open a Gemini chat tab first.';
    return;
  }
  msgEl.textContent = 'Selecting @Local MCP card…';
  const res = await ensureInjectedAndSend(tab, { action: 'tag_now' });
  if (res?.ok) {
    msgEl.textContent = res.attachedCards?.length
      ? 'Attached card: ' + res.attachedCards.join(' + ')
      : 'Checked composer (open @ menu if disconnected).';
  } else {
    msgEl.textContent = res?.error || 'Could not access prompt box.';
  }
  await refreshStatus();
});

document.getElementById('btn-cleanse')?.addEventListener('click', async () => {
  msgEl.textContent = 'Cleansing inactive tabs & caches…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'MCP_CLEANSE_MEMORY', aggressive: true, reason: 'popup_button' });
    if (res?.ok) {
      msgEl.textContent = `Freed ${res.discardedCount || 0} bg tabs, ${res.closedDuplicates || 0} dupes, ${res.purgedGeminiTabs || 0} caches.`;
    } else {
      msgEl.textContent = res?.error || 'Cleanse completed.';
    }
  } catch (err) {
    msgEl.textContent = String(err?.message || err);
  }
  await refreshStatus();
});

document.getElementById('btn-pause').addEventListener('click', async () => {
  const tab = await findSupportedTab();
  if (!tab) return;
  await ensureInjectedAndSend(tab, { action: 'pause' });
  msgEl.textContent = 'Auto-Pilot paused.';
  await refreshStatus();
});

document.getElementById('btn-inject-tools')?.addEventListener('click', async () => {
  const tab = await findSupportedTab();
  if (!tab) {
    msgEl.textContent = 'Open a ChatGPT or DeepSeek tab first.';
    return;
  }
  const provider = detectPopupProvider(tab);
  if (provider !== 'ChatGPT' && provider !== 'DeepSeek') {
    msgEl.textContent = 'Coding Tools Prompt injection is for ChatGPT or DeepSeek.';
    return;
  }
  const res = await ensureInjectedAndSend(tab, { action: 'inject_tools' });
  msgEl.textContent = res?.ok ? 'Coding tools prompt injected.' : (res?.error || 'Could not inject tools prompt.');
  await refreshStatus();
});

void refreshStatus();
