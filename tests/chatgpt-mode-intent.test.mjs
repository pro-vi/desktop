import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeChatGptModeIntent,
  normalizePersistedChatGptKeyMeta,
  resolveChatGptChatProfile,
  resolveChatGptImageProfile
} from '../chatgpt-mode-intent.mjs';

test('chatgpt-mode-intent: normalizes supported aliases', () => {
  assert.equal(normalizeChatGptModeIntent('pro'), 'extended-pro');
  assert.equal(normalizeChatGptModeIntent('extended_pro'), 'extended-pro');
  assert.equal(normalizeChatGptModeIntent('reasoning'), 'thinking');
  assert.equal(normalizeChatGptModeIntent('fast'), 'instant');
  assert.equal(normalizeChatGptModeIntent('unknown', { fallback: 'thinking' }), 'thinking');
  assert.equal(normalizeChatGptModeIntent('unknown', { fallback: null }), null);
});

test('chatgpt-mode-intent: none is an explicit opt-out that skips fallback', () => {
  assert.equal(normalizeChatGptModeIntent('none', { fallback: 'thinking' }), null);
  assert.equal(normalizeChatGptModeIntent(' None ', { fallback: 'extended-pro' }), null);
  assert.equal(normalizeChatGptModeIntent('off', { fallback: 'thinking' }), null);
  assert.equal(resolveChatGptImageProfile({ modeIntent: 'none', settings: { defaultImageModeIntent: 'thinking' } }).modeIntent, null);
});

test('chatgpt-mode-intent: passes live modelIntent strings through without a static allowlist and supports skipping default modeIntent', () => {
  const astra = resolveChatGptChatProfile({
    key: 'main',
    modelIntent: ' GPT-6.3 Astra ',
    skipDefaultModeIntent: true
  });
  assert.equal(astra.modelIntent, 'GPT-6.3 Astra');
  assert.equal(astra.modeIntent, null);

  const image = resolveChatGptImageProfile({
    modelIntent: '  GPT-6.2 Sol  ',
    skipDefaultModeIntent: true
  });
  assert.equal(image.modelIntent, 'GPT-6.2 Sol');
  assert.equal(image.modeIntent, null);
});

test('chatgpt-mode-intent: normalizes persisted key metadata', () => {
  assert.deepEqual(
    normalizePersistedChatGptKeyMeta({
      projectUrl: ' https://chatgpt.com/g/g-p-test/project ',
      conversationUrl: ' https://chatgpt.com/g/g-p-test/c/thread ',
      modeIntent: ' Pro ',
      modelIntent: ' legacy pro '
    }),
    {
      location: {
        kind: 'project-conversation',
        projectUrl: 'https://chatgpt.com/g/g-p-test/project',
        conversationUrl: 'https://chatgpt.com/g/g-p-test/c/thread'
      },
      projectUrl: 'https://chatgpt.com/g/g-p-test/project',
      conversationUrl: 'https://chatgpt.com/g/g-p-test/c/thread',
      modeIntent: 'extended-pro'
    }
  );
});

test('chatgpt-mode-intent: chat profile prefers saved key metadata and does not inherit model pins', () => {
  const profile = resolveChatGptChatProfile({
    key: 'main',
    settings: { defaultProjectUrl: 'https://chatgpt.com/g/g-p-default/project', defaultChatModeIntent: 'thinking' },
    savedMeta: {
      projectUrl: 'https://chatgpt.com/g/g-p-saved/project',
      conversationUrl: 'https://chatgpt.com/g/g-p-saved/c/thread',
      modeIntent: 'extended-pro',
      modelIntent: 'gpt-5.4-pro'
    }
  });

  assert.deepEqual(profile, {
    profile: 'chat',
    imageGeneration: false,
    requestedKey: 'main',
    requestedTabId: null,
    location: {
      kind: 'project-conversation',
      projectUrl: 'https://chatgpt.com/g/g-p-saved/project',
      conversationUrl: 'https://chatgpt.com/g/g-p-saved/c/thread'
    },
    entryTarget: null,
    locationSource: 'saved-key',
    projectUrl: 'https://chatgpt.com/g/g-p-saved/project',
    conversationUrl: 'https://chatgpt.com/g/g-p-saved/c/thread',
    modeIntent: 'extended-pro',
    modelIntent: null,
    modelIntentConfirmation: 'ui',
    persistKeyLocation: true
  });
});

test('chatgpt-mode-intent: model intent alone does not route text chats to a project', () => {
  const profile = resolveChatGptChatProfile({
    key: 'main',
    modelIntent: 'gpt-5.4-pro'
  });

  assert.equal(profile.projectUrl, null);
  assert.equal(profile.modelIntent, 'gpt-5.4-pro');
  assert.equal(profile.modelIntentConfirmation, 'ui');
});

test('chatgpt-mode-intent: default project is the text route for all model lanes', () => {
  const profile = resolveChatGptChatProfile({
    key: 'main',
    modelIntent: 'gpt-5.4-pro',
    settings: {
      defaultProjectUrl: 'https://chatgpt.com/g/g-p-agentify/project'
    }
  });

  assert.equal(profile.projectUrl, 'https://chatgpt.com/g/g-p-agentify/project');
  assert.equal(profile.modelIntent, 'gpt-5.4-pro');
  assert.equal(profile.modelIntentConfirmation, 'ui');
});

test('chatgpt-mode-intent: image profile injects the dedicated image key and thinking default', () => {
  const profile = resolveChatGptImageProfile({
    settings: {
      defaultImageProjectUrl: 'https://chatgpt.com/g/g-p-image/project',
      defaultImageModeIntent: 'thinking',
      defaultImageKey: 'image-lab'
    }
  });

  assert.deepEqual(profile, {
    profile: 'image',
    imageGeneration: true,
    requestedKey: 'image-lab',
    requestedTabId: null,
    projectUrl: 'https://chatgpt.com/g/g-p-image/project',
    conversationUrl: null,
    modeIntent: 'thinking',
    modelIntent: null,
    modelIntentConfirmation: 'ui',
    persistKeyLocation: false
  });
});
