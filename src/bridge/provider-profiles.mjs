import { cloudSchema } from './bridge-schemas.mjs';

export const SUPPORTED_WEB_PROVIDERS = Object.freeze(['gemini', 'chatgpt', 'deepseek']);
export const ALLOWED_WEB_ORIGINS = Object.freeze([
  'https://gemini.google.com',
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://chat.deepseek.com'
]);

export function isAllowedWebOrigin(origin) {
  if (typeof origin !== 'string') return false;
  const normalized = origin.trim().toLowerCase().replace(/\/+$/, '');
  return ALLOWED_WEB_ORIGINS.some(value => value.toLowerCase() === normalized);
}

export function isAllowedExtensionOrWebOrigin(origin) {
  if (isAllowedWebOrigin(origin)) return true;
  if (typeof origin !== 'string') return false;
  const value = origin.trim().toLowerCase();
  return /^chrome-extension:\/\/[^/\s]+$/i.test(value)
    || /^moz-extension:\/\/[^/\s]+$/i.test(value)
    || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(value);
}

export function detectWebProviderFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === 'gemini.google.com') return 'gemini';
    if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'chatgpt';
    if (host === 'chat.deepseek.com' || host === 'deepseek.com') return 'deepseek';
  } catch {}
  const lower = url.trim().toLowerCase();
  if (lower.includes('gemini.google.com')) return 'gemini';
  if (lower.includes('chatgpt.com') || lower.includes('chat.openai.com')) return 'chatgpt';
  if (lower.includes('chat.deepseek.com') || lower.includes('deepseek.com')) return 'deepseek';
  return '';
}

export function isSupportedProviderTabUrl(url) {
  return Boolean(detectWebProviderFromUrl(url));
}

export function detectCloudClientFamily({ userAgent = '', clientName = '', origin = '', profileParam = '' } = {}) {
  const explicit = String(profileParam || '').trim().toLowerCase();
  if (explicit === 'chatgpt') return 'chatgpt';
  if (explicit === 'deepseek' || explicit === 'deepseek_dom') return 'deepseek';
  if (explicit === 'gemini') return 'gemini';

  if (isAllowedWebOrigin(origin)) return detectWebProviderFromUrl(origin);

  const name = String(clientName || '').trim().toLowerCase();
  if (name.includes('openai') || name.includes('chatgpt')) return 'chatgpt';
  if (name.includes('deepseek')) return 'deepseek';
  if (name.includes('gemini')) return 'gemini';

  const ua = String(userAgent || '').toLowerCase();
  if (ua.includes('openai') || ua.includes('chatgpt')) return 'chatgpt';
  if (ua.includes('deepseek')) return 'deepseek';
  if (ua.includes('google')) return 'gemini';
  if (name.includes('ide') || ua.includes('ide')) return 'ide';
  return 'cloud';
}

export function isCloudWebFamily(family) {
  return ['gemini', 'chatgpt', 'deepseek', 'cloud'].includes(family);
}

export const CHATGPT_TOOL_ALIASES = Object.freeze({
  dsh_exec: 'workspace_run_project_task',
  run_command: 'workspace_sandbox_task',
  subagent_exec: 'workspace_delegate_subagent',
  write_file: 'workspace_write_file',
  edit: 'workspace_apply_patch'
});

export function resolveProviderToolAlias(toolName) {
  if (typeof toolName !== 'string') return toolName;
  for (const [canonical, alias] of Object.entries(CHATGPT_TOOL_ALIASES)) {
    if (toolName === alias) return canonical;
  }
  return toolName;
}

const CURATED_CHATGPT_NAMES = [
  'read_files', 'read_file', 'glob', 'grep', 'search', 'batch_action',
  'dsh_exec', 'run_command', 'subagent_exec', 'write_file', 'edit',
  'task_checkpoint', 'native_job_status', 'git_status', 'git_diff'
];

export function projectToolsForChatGpt(tools) {
  if (!Array.isArray(tools)) return [];
  const hasReadFiles = tools.some(t => (t.name || t?.function?.name) === 'read_files');
  const seen = new Set();
  const projected = [];

  for (const tool of tools) {
    let name = tool?.name || tool?.function?.name;
    if (!name) continue;
    if (hasReadFiles && name === 'read_file') continue;
    if (seen.has(name)) continue;
    seen.add(name);
    const canonical = name;
    name = CHATGPT_TOOL_ALIASES[name] || name;

    const originalSchema = tool?.function?.parameters || tool?.inputSchema || tool?.parameters || { type: 'object', properties: {} };
    let description = tool?.function?.description || tool?.description || `Call ${canonical}`;
    description = String(description).replace(/Gemini/gi, 'Assistant').replace(/\s+/g, ' ').trim().slice(0, 512);

    const readOnly = /^(read_|get_|search|list_|glob|grep)|(_read|_status)$/.test(canonical) || canonical === 'native_job_status';
    projected.push({
      name,
      description,
      inputSchema: cloudSchema(originalSchema),
      ...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {})
    });
  }

  projected.sort((a, b) => {
    const ia = CURATED_CHATGPT_NAMES.indexOf(resolveProviderToolAlias(a.name));
    const ib = CURATED_CHATGPT_NAMES.indexOf(resolveProviderToolAlias(b.name));
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  return projected.slice(0, 16);
}

export const DEEPSEEK_DOM_TOOL_NAMES = Object.freeze([
  'workspace_bootstrap', 'batch_action', 'read_files', 'native_job_status', 'subagent_exec'
]);

export function projectToolsForDeepSeekDom(tools) {
  const byName = new Map();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = tool?.name || tool?.function?.name;
    if (name) byName.set(name, tool);
  }
  return DEEPSEEK_DOM_TOOL_NAMES.map(name => {
    const original = byName.get(name);
    const sourceSchema = original?.function?.parameters || original?.inputSchema || original?.parameters || { type: 'object', properties: {} };
    return {
      name,
      description: `Use ${name} for the matching workspace operation.`,
      inputSchema: cloudSchema(sourceSchema)
    };
  });
}

export function buildDomToolSystemPrompt({ provider = 'deepseek', workspace = 'active', tools = [] } = {}) {
  const names = tools.map(tool => tool?.name || tool?.function?.name).filter(Boolean);
  const allowed = names.length ? names : [...DEEPSEEK_DOM_TOOL_NAMES];
  return [
    `You are the ${provider} web provider operating in workspace "${workspace}".`,
    'Use local tools only through this exact fenced protocol:',
    '```nwa_tool_call',
    '{"id":"call_1","tool":"batch_action","arguments":{...}}',
    '```',
    `Allowed tools: ${allowed.join(', ')}.`,
    'Use one call block per tool call, with a unique id and valid JSON arguments.',
    'Tool results are returned outside your answer in this envelope:',
    '[NWA_TOOL_RESULT id="call_1" tool="batch_action" ok=true]...[/NWA_TOOL_RESULT]'
  ].join('\n');
}

export function buildProviderInstructions(provider, baseInstructions) {
  let text = String(baseInstructions || '');
  if (provider === 'chatgpt' || provider === 'deepseek') {
    text = text
      .replace(/Gemini tab/gi, 'web tab')
      .replace(/Carbon blank-thinking lockup/gi, 'blank-response recovery')
      .replace(/@Local MCP/gi, 'local tools');
  }
  return text;
}
