import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  SUPPORTED_PROVIDER_IDS,
  detectProviderFromUrl,
  getProviderDescriptor,
  parseProviderId
} from '../providers/descriptors.mjs';
import {
  conversationUrlForLocation,
  decodePersistedLocation,
  derivedChatKey,
  destinationFromUrl,
  freshChatUrlForProvider,
  locationFromConversationUrl,
  parseEntryTarget,
  resolveProviderLocation
} from '../provider-location.mjs';
import {
  assertIdentityMatchesLocation,
  formatConversationIdentity,
  identityFromOwnedLocation,
  parseConversationIdentity,
  sameConversationIdentity
} from '../conversation-identity.mjs';
import { readProjects, writeProjects } from '../state.mjs';
import { growsOnlyAsItsText } from './fixtures/cpu-time.mjs';

test('provider descriptors: an id finds its own descriptor and an unknown one is refused', () => {
  for (const id of SUPPORTED_PROVIDER_IDS) assert.equal(getProviderDescriptor(id).id, id);
  assert.throws(() => parseProviderId('unknown-site'), /invalid_provider_id/);
  assert.throws(() => getProviderDescriptor('unknown-site'), /unsupported_provider/);
});

test('provider location: slashes at the end are dropped, and a long row of them elsewhere is read once', () => {
  const address = 'https://chatgpt.com/c/abc-123';
  for (const slashes of ['', '/', '///', '/'.repeat(1_000)]) {
    assert.equal(locationFromConversationUrl(address + slashes).conversationUrl, address);
  }
  const read = (value) => assert.throws(() => locationFromConversationUrl(value));
  assert.ok(growsOnlyAsItsText(read, (times) => `${address}${'/'.repeat(400 * times)}x`));
});

test('provider location: ChatGPT, Gemini (/u/<digit>/), and Kimi (.ai/.com) round-trip cleanly', () => {
  // ChatGPT
  const gptStandalone = locationFromConversationUrl('https://chatgpt.com/c/abc-123?utm=1');
  assert.deepEqual(gptStandalone, {
    kind: 'standalone-conversation',
    conversationUrl: 'https://chatgpt.com/c/abc-123'
  });
  const gptProject = locationFromConversationUrl('https://chatgpt.com/g/g-p-proj123/c/abc-123');
  assert.equal(gptProject.kind, 'project-conversation');
  assert.equal(gptProject.projectUrl, 'https://chatgpt.com/g/g-p-proj123/project');
  assert.equal(parseEntryTarget('https://chatgpt.com/share/snap-1').kind, 'shared-snapshot');

  // Gemini — /u/1/ MUST NOT collapse to /app/
  const gemDefault = locationFromConversationUrl('https://gemini.google.com/app/0123456789abcdef?hl=en');
  assert.deepEqual(gemDefault, {
    kind: 'standalone-conversation',
    conversationUrl: 'https://gemini.google.com/app/0123456789abcdef',
    accountIndex: 0
  });
  const gemSlot1 = locationFromConversationUrl('https://gemini.google.com/u/1/app/0123456789abcdef/');
  assert.deepEqual(gemSlot1, {
    kind: 'standalone-conversation',
    conversationUrl: 'https://gemini.google.com/u/1/app/0123456789abcdef',
    accountIndex: 1
  });
  assert.equal(freshChatUrlForProvider('gemini', 'https://gemini.google.com/u/2/app/abc'), 'https://gemini.google.com/u/2/app');
  assert.equal(freshChatUrlForProvider('gemini', 'https://gemini.google.com/app/abc'), 'https://gemini.google.com/app');

  // Kimi — bare apex normalizes to www., while .ai vs .com stays strictly distinct
  const kimiAi = locationFromConversationUrl('https://kimi.ai/chat/thread-99?ref=1');
  assert.deepEqual(kimiAi, {
    kind: 'standalone-conversation',
    conversationUrl: 'https://www.kimi.ai/chat/thread-99',
    origin: 'https://www.kimi.ai'
  });
  const kimiCom = locationFromConversationUrl('https://kimi.com/chat/thread-99/');
  assert.deepEqual(kimiCom, {
    kind: 'standalone-conversation',
    conversationUrl: 'https://www.kimi.com/chat/thread-99',
    origin: 'https://www.kimi.com'
  });
  assert.notEqual(derivedChatKey(kimiAi.conversationUrl), derivedChatKey(kimiCom.conversationUrl));
  assert.equal(freshChatUrlForProvider('kimi', 'https://kimi.com/chat/x'), 'https://www.kimi.com/');
  assert.equal(freshChatUrlForProvider('kimi', 'https://www.kimi.ai/chat/x'), 'https://www.kimi.ai/');

  // URL detection
  assert.equal(detectProviderFromUrl('https://chatgpt.com/c/1'), 'chatgpt');
  assert.equal(detectProviderFromUrl('https://gemini.google.com/u/1/app/1'), 'gemini');
  assert.equal(detectProviderFromUrl('https://www.kimi.com/chat/1'), 'kimi');
  assert.equal(detectProviderFromUrl('https://example.com/chat/1'), null);
});

test('conversation identity: canonical scoped identity separates Gemini slots and Kimi origins and rejects mismatches', () => {
  const gem0 = locationFromConversationUrl('https://gemini.google.com/app/sameid1234567890');
  const gem1 = locationFromConversationUrl('https://gemini.google.com/u/1/app/sameid1234567890');
  const idGem0 = identityFromOwnedLocation('profile-main', gem0);
  const idGem1 = identityFromOwnedLocation('profile-main', gem1);
  assert.equal(formatConversationIdentity(idGem0), 'gemini/profile-main:acct-0/sameid1234567890');
  assert.equal(formatConversationIdentity(idGem1), 'gemini/profile-main:acct-1/sameid1234567890');
  assert.equal(sameConversationIdentity(idGem0, idGem1), false);

  const kimiAi = locationFromConversationUrl('https://www.kimi.ai/chat/same-id');
  const kimiCom = locationFromConversationUrl('https://www.kimi.com/chat/same-id');
  const idKimiAi = identityFromOwnedLocation('profile-main', kimiAi);
  const idKimiCom = identityFromOwnedLocation('profile-main', kimiCom);
  assert.equal(formatConversationIdentity(idKimiAi), 'kimi/profile-main:kimi-ai/same-id');
  assert.equal(formatConversationIdentity(idKimiCom), 'kimi/profile-main:kimi-com/same-id');
  assert.equal(sameConversationIdentity(idKimiAi, idKimiCom), false);

  // Unscoped Gemini/Kimi identities fail closed at parseConversationIdentity.
  assert.throws(
    () => parseConversationIdentity({ provider: 'gemini', profileScopeId: 'profile-main', providerConversationId: 'abc' }),
    /invalid_profile_scope_id/
  );
  assert.throws(
    () => parseConversationIdentity({ provider: 'kimi', profileScopeId: 'profile-main', providerConversationId: 'abc' }),
    /invalid_profile_scope_id/
  );

  // Cross-account / cross-origin / cross-provider disagreements fail closed.
  assert.throws(() => assertIdentityMatchesLocation(idGem0, gem1), /conversation_scope_mismatch/);
  assert.throws(() => assertIdentityMatchesLocation(idKimiAi, kimiCom), /conversation_scope_mismatch/);
  assert.throws(() => assertIdentityMatchesLocation(idKimiAi, gem0), /conversation_scope_mismatch/);
  assert.throws(
    () => identityFromOwnedLocation('profile-main:acct-0', gem1),
    /conversation_scope_mismatch/
  );
  assert.throws(
    () => identityFromOwnedLocation('profile-main:kimi-ai', kimiCom),
    /conversation_scope_mismatch/
  );
  assert.throws(
    () => parseEntryTarget('https://www.kimi.com/chat/1', { provider: 'gemini' }),
    /conversation_scope_mismatch/
  );
  assert.throws(
    () => resolveProviderLocation({ provider: 'gemini', chatUrl: 'https://chatgpt.com/c/1' }),
    /conversation_scope_mismatch/
  );
});

test('provider location: malformed and foreign URLs fail closed', () => {
  for (const bad of [
    'http://gemini.google.com/app/abc',
    'https://gemini.google.com:8443/app/abc',
    'https://gemini.google.com/u/bad/app/abc',
    'https://gemini.google.com/app',
    'http://www.kimi.ai/chat/abc',
    'https://evil.kimi.ai/chat/abc',
    'https://www.kimi.com/other/abc',
    'https://example.com/c/abc'
  ]) {
    assert.throws(() => parseEntryTarget(bad), /invalid_provider_url|invalid_chatgpt_url/, bad);
  }
});

test('destinations: an address says where a prompt goes, or null when it is no such place', () => {
  const project = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-reports';
  for (const [url, kind, place = url] of [
    ['https://chatgpt.com/c/abc', 'conversation'],
    ['https://chatgpt.com/c/abc?model=x#end', 'conversation', 'https://chatgpt.com/c/abc'],
    [`${project}/c/abc`, 'conversation'],
    [`${project}/project`, 'project'],
    ['https://chatgpt.com/share/abc', 'shared-snapshot'],
    ['https://chatgpt.com', 'new-chat', 'https://chatgpt.com/'],
    ['https://gemini.google.com/u/2/app/0123456789abcdef', 'conversation'],
    ['https://gemini.google.com/app', 'new-chat'],
    ['https://gemini.google.com/u/2/app', 'new-chat'],
    ['https://www.kimi.com/chat/abc', 'conversation'],
    ['https://www.kimi.com/', 'new-chat']
  ]) {
    assert.deepEqual(destinationFromUrl(url), { kind, url: place }, url);
  }
  for (const url of [
    null, '', 'about:blank', 'http://chatgpt.com/c/abc', 'https://auth.openai.com/log-in', 'https://example.com/',
    'https://chatgpt.com/auth/login', 'https://chatgpt.com/?temporary-chat=true', 'https://chatgpt.com/g/g-abc-a-custom-gpt',
    'https://chatgpt.com/c/local-chatgpt%3A0b1c', `${project}/c/local-chatgpt%3A0b1c`, 'https://chatgpt.com/dots/abc',
    'https://gemini.google.com/', 'https://gemini.google.com/gems/view'
  ]) {
    assert.equal(destinationFromUrl(url), null, String(url));
  }
});

test('state persistence: projects.json preserves ChatGPT legacy, Gemini /u/<digit>/, and Kimi .ai/.com keys across restarts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-projects-multi-'));
  t.after(async () => await fs.rm(dir, { recursive: true, force: true }));

  await writeProjects({
    legacyString: 'https://chatgpt.com/g/g-p-legacy/project',
    legacyChatGpt: { conversationUrl: 'https://chatgpt.com/c/gpt-old', modeIntent: 'thinking' },
    geminiWork: {
      vendorId: 'gemini',
      conversationUrl: 'https://gemini.google.com/u/1/app/abcdef0123456789',
      modeIntent: 'deeper',
      pickerIntent: { model: '4 Neon', effort: 'high' }
    },
    kimiCn: {
      vendorId: 'kimi',
      conversationUrl: 'https://kimi.com/chat/k-room-1',
      modeIntent: 'k3.1-pro',
      pickerIntent: { model: 'K3', effort: 'Standard' }
    }
  }, dir);

  const loaded = await readProjects(dir);
  assert.equal(loaded.legacyString.projectUrl, 'https://chatgpt.com/g/g-p-legacy/project');
  assert.equal(loaded.legacyChatGpt.conversationUrl, 'https://chatgpt.com/c/gpt-old');
  assert.equal(loaded.legacyChatGpt.modeIntent, 'thinking');

  assert.equal(loaded.geminiWork.vendorId, 'gemini');
  assert.equal(loaded.geminiWork.conversationUrl, 'https://gemini.google.com/u/1/app/abcdef0123456789');
  assert.equal(loaded.geminiWork.location.accountIndex, 1);
  assert.deepEqual(loaded.geminiWork.pickerIntent, { model: '4 Neon', effort: 'high' });

  assert.equal(loaded.kimiCn.vendorId, 'kimi');
  assert.equal(loaded.kimiCn.conversationUrl, 'https://www.kimi.com/chat/k-room-1');
  assert.equal(loaded.kimiCn.location.origin, 'https://www.kimi.com');
  assert.deepEqual(loaded.kimiCn.pickerIntent, { model: 'K3', effort: 'Standard' });

  assert.equal(
    conversationUrlForLocation(decodePersistedLocation(loaded.geminiWork)),
    'https://gemini.google.com/u/1/app/abcdef0123456789'
  );
  assert.equal(
    conversationUrlForLocation(decodePersistedLocation(loaded.kimiCn)),
    'https://www.kimi.com/chat/k-room-1'
  );
});
