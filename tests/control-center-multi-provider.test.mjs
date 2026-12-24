import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('ui/control-center.js formats ChatGPT, Gemini, and Kimi scoped identities', async () => {
  const source = await fs.readFile(new URL('../ui/control-center.js', import.meta.url), 'utf8');

  // Run formatIdentity alone; the rest of the page script needs a DOM.
  const formatMatch = source.match(/const SUPPORTED_IDENTITY_PROVIDERS[\s\S]*?function formatIdentity\(identity\) \{[\s\S]*?\n\}/);
  assert.ok(formatMatch, 'formatIdentity declaration missing');

  const ctx = vm.createContext({});
  vm.runInContext(`${formatMatch[0]}\nthis.formatIdentity = formatIdentity;`, ctx);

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
