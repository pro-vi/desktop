import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('ui/control-center.js formats ChatGPT, Gemini, and Kimi scoped identities and includes all 3 in fallbackVendors', async () => {
  const source = await fs.readFile(new URL('../ui/control-center.js', import.meta.url), 'utf8');

  // Extract fallbackVendors and formatIdentity cleanly in an isolated sandbox without DOM execution.
  const vendorsMatch = source.match(/const fallbackVendors = \[[\s\S]*?\];/);
  assert.ok(vendorsMatch, 'fallbackVendors declaration missing');
  const formatMatch = source.match(/const SUPPORTED_IDENTITY_PROVIDERS[\s\S]*?function formatIdentity\(identity\) \{[\s\S]*?\n\}/);
  assert.ok(formatMatch, 'formatIdentity declaration missing');

  const ctx = vm.createContext({});
  vm.runInContext(`${vendorsMatch[0]}\n${formatMatch[0]}\nthis.fallbackVendors = fallbackVendors;\nthis.formatIdentity = formatIdentity;`, ctx);

  const vendorIds = ctx.fallbackVendors.map((v) => v.id);
  assert.ok(vendorIds.includes('chatgpt'));
  assert.ok(vendorIds.includes('gemini'));
  assert.ok(vendorIds.includes('kimi'));

  assert.equal(
    ctx.formatIdentity({ provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'conv-1' }),
    'chatgpt/profile-main/conv-1'
  );
  assert.equal(
    ctx.formatIdentity({ provider: 'gemini', profileScopeId: 'profile-main:acct-1', providerConversationId: '1234567890abcdef' }),
    'gemini/profile-main:acct-1/1234567890abcdef'
  );
  assert.equal(
    ctx.formatIdentity({ provider: 'kimi', profileScopeId: 'profile-main:kimi-ai', providerConversationId: 'chat-99' }),
    'kimi/profile-main:kimi-ai/chat-99'
  );
  assert.equal(
    ctx.formatIdentity({ provider: 'unknown-vendor', profileScopeId: 'profile-main', providerConversationId: 'x' }),
    'Unknown conversation'
  );
});
