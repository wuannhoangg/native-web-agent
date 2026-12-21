import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_SUBAGENT_SPECS,
  getSwitchyardTierCatalog,
  resolveConfiguredFallbackChain,
  DEFAULT_QUOTA_FALLBACK_CHAIN,
  parseCopilotQuotaExhaustedSignal,
  parseOpenCodeQuotaExhaustedSignal,
  resolveSubagentTarget
} from '../src/mesh/switchyard-router.mjs';
import { buildSubagentCliArgsForTest } from '../src/ide/ide-subagents.mjs';

test('switchyard includes Copilot and hydrogen-medium tiers', () => {
  assert.ok(SUPPORTED_SUBAGENT_SPECS.includes('copilot'));
  assert.ok(SUPPORTED_SUBAGENT_SPECS.includes('agy-hydrogen-medium'));

  const catalog = getSwitchyardTierCatalog();
  assert.equal(catalog.copilot.tier, 'copilot');
  assert.equal(catalog.copilot.backend, 'copilot');
  assert.equal(catalog.copilot.family, 'github-copilot');
  assert.equal(catalog['agy-hydrogen-medium'].tier, 'agy-hydrogen-medium');
  assert.equal(catalog['agy-hydrogen-medium'].model, 'gemini-4-hydrogen-medium');
});

test('configured fallback chain defaults and respects environment', () => {
  const prev = process.env.NWA_SUBAGENT_FALLBACK_CHAIN;
  try {
    delete process.env.NWA_SUBAGENT_FALLBACK_CHAIN;
    assert.deepEqual(resolveConfiguredFallbackChain(), [...DEFAULT_QUOTA_FALLBACK_CHAIN]);

    process.env.NWA_SUBAGENT_FALLBACK_CHAIN = 'opencode, copilot';
    assert.deepEqual(resolveConfiguredFallbackChain(), ['opencode', 'copilot']);
  } finally {
    if (prev === undefined) delete process.env.NWA_SUBAGENT_FALLBACK_CHAIN;
    else process.env.NWA_SUBAGENT_FALLBACK_CHAIN = prev;
  }
});

test('quota parsers detect Copilot and OpenCode limits only', () => {
  assert.equal(parseCopilotQuotaExhaustedSignal('premium requests exhausted').matched, true);
  assert.equal(parseCopilotQuotaExhaustedSignal('HTTP 429 rate limit').matched, true);
  assert.equal(parseCopilotQuotaExhaustedSignal('Implementation completed successfully').matched, false);

  assert.equal(parseOpenCodeQuotaExhaustedSignal('insufficient balance').matched, true);
  assert.equal(parseOpenCodeQuotaExhaustedSignal('429 quota exceeded').matched, true);
  assert.equal(parseOpenCodeQuotaExhaustedSignal('All checks passed').matched, false);
});

test('Copilot CLI args include prompt, safety flags, and optional model', () => {
  const base = buildSubagentCliArgsForTest('copilot', null, 'Audit the code');
  assert.equal(base[0], '-p');
  assert.equal(base[1], 'Audit the code');
  assert.ok(base.includes('--allow-all'));
  assert.ok(base.includes('--no-ask-user'));
  assert.ok(base.includes('--silent'));

  const modeled = buildSubagentCliArgsForTest('copilot', 'gpt-5.1-codex', 'Fix the bug');
  assert.deepEqual(modeled.slice(0, 5), ['-p', 'Fix the bug', '--allow-all', '--no-ask-user', '--silent']);
  assert.ok(modeled.includes('--model'));
  assert.ok(modeled.includes('gpt-5.1-codex'));
});

test('DEFAULT_HARNESS=copilot resolves auto to the Copilot backend', () => {
  const prev = process.env.DEFAULT_HARNESS;
  try {
    process.env.DEFAULT_HARNESS = 'copilot';
    const target = resolveSubagentTarget({
      requestedAgent: 'auto',
      prompt: 'Implement feature',
      backendAvailability: { antigravity: true, codex: true, opencode: true, copilot: true, claude: true, custom: true, dsh: false }
    });
    assert.equal(target.backend, 'copilot');
    assert.equal(target.tier, 'copilot');
  } finally {
    if (prev === undefined) delete process.env.DEFAULT_HARNESS;
    else process.env.DEFAULT_HARNESS = prev;
  }
});
