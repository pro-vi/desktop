import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodePersistedChatGptLocation,
  derivedChatKey,
  isTemporaryConversationUrl,
  parseChatGptEntryTarget,
  resolveChatGptLocation
} from '../providers/chatgpt/location.mjs';
import { extractConversationUrl } from '../http/conversation-locations.mjs';
import { extractConversationUrl as extractWaitConversationUrl } from '../providers/chatgpt/wait.mjs';

test('chatgpt-location: parses supported entry URL families', () => {
  assert.deepEqual(parseChatGptEntryTarget('https://chatgpt.com/c/abc?x=1'), {
    kind: 'canonical-conversation',
    chatUrl: 'https://chatgpt.com/c/abc'
  });
  assert.deepEqual(parseChatGptEntryTarget('https://chatgpt.com/share/shared-1'), {
    kind: 'shared-snapshot',
    chatUrl: 'https://chatgpt.com/share/shared-1'
  });
});

test('chatgpt-location: a chat still under its temporary id names no conversation', () => {
  for (const prefix of ['', '/g/g-p-agentify']) {
    for (const id of ['local-chatgpt%3A11111111-2222-4333-8444-555555555555', 'local-chatgpt:11111111-2222-4333-8444-555555555555']) {
      const url = `https://chatgpt.com${prefix}/c/${id}`;
      assert.throws(() => parseChatGptEntryTarget(url), /invalid_chatgpt_url/);
      assert.equal(isTemporaryConversationUrl(url), true);
      assert.equal(extractConversationUrl(url), null);
      assert.equal(extractWaitConversationUrl(url), null);
    }
  }
  assert.equal(isTemporaryConversationUrl('https://chatgpt.com/c/11111111-2222-4333-8444-555555555555'), false);
  assert.equal(isTemporaryConversationUrl('https://chatgpt.com/'), false);
});

test('chatgpt-location: rejects foreign malformed alternate-port and ambiguous URLs', () => {
  for (const value of [
    'http://chatgpt.com/c/a',
    'https://chatgpt.com:444/c/a',
    'https://example.com/c/a',
    'https://chatgpt.com/g/g-custom/c/a',
    'nope'
  ]) {
    assert.throws(() => parseChatGptEntryTarget(value), /invalid_chatgpt_url/);
  }
});

test('chatgpt-location: legacy standalone conversation clears stale project', () => {
  assert.deepEqual(decodePersistedChatGptLocation({
    projectUrl: 'https://chatgpt.com/g/g-p-agentify/project',
    conversationUrl: 'https://chatgpt.com/c/private-copy'
  }), {
    kind: 'standalone-conversation',
    conversationUrl: 'https://chatgpt.com/c/private-copy'
  });
});

test('chatgpt-location: explicit chat outranks saved and default project', () => {
  const resolved = resolveChatGptLocation({
    chatUrl: 'https://chatgpt.com/c/private-copy',
    savedMeta: { projectUrl: 'https://chatgpt.com/g/g-p-saved/project' },
    defaultProjectUrl: 'https://chatgpt.com/g/g-p-default/project'
  });
  assert.equal(resolved.source, 'explicit-chat');
  assert.equal(resolved.location.kind, 'standalone-conversation');
});

test('chatgpt-location: explicit chat and project conflict', () => {
  assert.throws(() => resolveChatGptLocation({
    chatUrl: 'https://chatgpt.com/c/a',
    projectUrl: 'https://chatgpt.com/g/g-p-a/project'
  }), /chatgpt_location_conflict/);
});

test('chatgpt-location: derives stable isolated keys', () => {
  assert.equal(derivedChatKey('https://chatgpt.com/share/a'), derivedChatKey('https://chatgpt.com/share/a#fragment'));
  assert.match(derivedChatKey('https://chatgpt.com/share/a'), /^chat-[a-f0-9]{16}$/);
});
