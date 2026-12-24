import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRetryableModeReadFailure,
  modeIntentForResponseModeEvidence,
  modeIntentForResponseModelSlug,
  responseModeFromConversation
} from '../chatgpt-response-mode.mjs';
import { captureNetworkJsonOverCdp } from '../network-json-capture.mjs';
import { readChatGptResponseMetadataFromPage } from '../providers/chatgpt/response-metadata.mjs';

const conversationUrl = 'https://chatgpt.com/c/conversation';
const providerMessageId = 'answer';
const payload = () => ({
  conversation_id: 'conversation',
  default_model_slug: 'gpt-6-thinking',
  messages: [{ id: 'answer', author: { role: 'assistant' }, metadata: { model_slug: 'gpt-5-6-pro', requested_model_slug: 'gpt-5-6-pro', default_model_slug: 'gpt-6-thinking' } }]
});

test('response mode uses the exact assistant message, not the conversation default', () => {
  const observed = responseModeFromConversation(payload(), { conversationUrl, providerMessageId });
  assert.equal(observed.modelSlug, 'gpt-5-6-pro');
  assert.equal(modeIntentForResponseModelSlug(observed.modelSlug), 'extended-pro');
  const fallback = payload();
  fallback.messages[0].metadata.model_slug = 'gpt-6-thinking';
  assert.equal(modeIntentForResponseModelSlug(responseModeFromConversation(fallback, { conversationUrl, providerMessageId }).modelSlug), 'thinking');
  fallback.messages[0].metadata.resolved_model_slug = 'gpt-6-pro';
  assert.equal(responseModeFromConversation(fallback, { conversationUrl, providerMessageId }).resolvedModelSlug, 'gpt-6-pro');
  assert.equal(modeIntentForResponseModelSlug('new-provider-model'), null);
});

test('a model slug names the answer mode, and a generation alone is Instant', () => {
  for (const [slug, mode] of [
    ['gpt-6-pro', 'extended-pro'],
    ['gpt-6-2-thinking', 'thinking'],
    ['gpt-6-instant', 'instant'],
    ['gpt-6-2', 'instant'],
    ['gpt-6', 'instant'],
    ['gpt-5.5', 'instant'],
    ['gpt-instant-fallback', 'instant'],
    ['gpt-pro-fallback', null],
    ['gpt-6-mini', null],
    ['gpt-4o', null],
    ['o3', null],
    ['', null]
  ]) {
    assert.equal(modeIntentForResponseModelSlug(slug), mode, slug);
  }
});

test('work-model (-wm) slugs verify only through their paired thinking_effort metadata', () => {
  // Observed live on ChatGPT web 2026-12-16: gpt-6.3-astra-wm backs Light,
  // Medium and Pro; gpt-6-2-thinking-wm backs Medium and High.
  for (const [slug, thinkingEffort, expected] of [
    ['gpt-6.3-astra-wm', 'ultra', 'extended-pro'],
    ['gpt-6.3-astra-wm', 'standard', 'thinking'],
    ['gpt-6.3-astra-wm', 'medium', 'thinking'],
    ['gpt-6-2-thinking-wm', 'standard', 'thinking'],
    ['gpt-6-2-thinking-wm', 'medium', 'thinking'],
    ['gpt-6.3-astra-wm', 'low', null],
    ['gpt-6.3-astra-wm', 'light', null],
    ['gpt-6-2-thinking-wm', 'high', null],
    ['gpt-6.3-astra-wm', null, null],
    ['gpt-6-2-thinking-wm', undefined, null]
  ]) {
    assert.equal(modeIntentForResponseModelSlug(slug, { thinkingEffort }), expected, `${slug}/${thinkingEffort}`);
  }

  const astraPro = payload();
  astraPro.messages[0].metadata = { model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' };
  const observedPro = responseModeFromConversation(astraPro, { conversationUrl, providerMessageId });
  assert.equal(observedPro.modelSlug, 'gpt-6.3-astra-wm');
  assert.equal(observedPro.thinkingEffort, 'ultra');
  assert.equal(modeIntentForResponseModeEvidence(observedPro), 'extended-pro');

  const solMedium = payload();
  solMedium.messages[0].metadata = { model_slug: 'gpt-6-2-thinking-wm', thinking_effort: 'standard' };
  const observedMedium = responseModeFromConversation(solMedium, { conversationUrl, providerMessageId });
  assert.equal(observedMedium.thinkingEffort, 'standard');
  assert.equal(modeIntentForResponseModeEvidence(observedMedium), 'thinking');

  const astraWithoutEffort = payload();
  astraWithoutEffort.messages[0].metadata = { model_slug: 'gpt-6.3-astra-wm' };
  const observedNoEffort = responseModeFromConversation(astraWithoutEffort, { conversationUrl, providerMessageId });
  assert.equal(Object.hasOwn(observedNoEffort, 'thinkingEffort'), false);
  assert.equal(modeIntentForResponseModeEvidence(observedNoEffort), null);
});

test('response mode names why it refuses a conversation payload', () => {
  for (const [change, reason] of [
    [(p) => { delete p.messages; }, 'conversation_messages_missing'],
    [(p) => { p.conversation_id = 'other'; }, 'answer_metadata_invalid'],
    [(p) => { p.messages[0].id = 'other'; }, 'answer_message_not_found'],
    [(p) => { p.messages[0].author.role = 'user'; }, 'answer_message_not_assistant'],
    [(p) => { p.messages.push({ ...p.messages[0] }); }, 'answer_message_ambiguous'],
    [(p) => { delete p.messages[0].metadata.model_slug; }, 'answer_model_slug_missing'],
    [(p) => { p.messages[0].metadata.model_slug = 'gpt 6'; }, 'answer_metadata_invalid']
  ]) {
    const data = payload();
    change(data);
    assert.deepEqual(responseModeFromConversation(data, { conversationUrl, providerMessageId }), { unavailable: reason });
  }
});

function transport({ omitResponse = false, invalidBody = false, unfinishedBody = false, refusedStatus = null, failingCommand = null, failure = new Error('Debugger is not attached') } = {}) {
  const handlers = new Map();
  const calls = [];
  const emit = async (method, params) => { for (const handler of handlers.get(method) || []) await handler(params); };
  return {
    calls,
    handlers,
    subscribe(method, handler) {
      const group = handlers.get(method) || [];
      handlers.set(method, [...group, handler]);
      return () => handlers.set(method, handlers.get(method).filter((item) => item !== handler));
    },
    async sendCommand(method, params) {
      calls.push({ method, params });
      if (method === failingCommand) throw failure;
      if (method === 'Page.reload' && refusedStatus) {
        await emit('Network.responseReceived', { requestId: 'owned', response: { status: refusedStatus, url: 'https://chatgpt.com/backend-api/conversations/conversation' } });
        await emit('Network.loadingFinished', { requestId: 'owned' });
      } else if (method === 'Page.reload' && unfinishedBody) {
        await emit('Network.responseReceived', { requestId: 'owned', response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/conversation' } });
      } else if (method === 'Page.reload' && !omitResponse) {
        await emit('Network.responseReceived', { requestId: 'foreign', response: { status: 200, url: 'https://example.test/backend-api/conversations/conversation' } });
        await emit('Network.loadingFinished', { requestId: 'foreign' });
        await emit('Network.responseReceived', { requestId: 'other', response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/other' } });
        await emit('Network.loadingFinished', { requestId: 'other' });
        await emit('Network.responseReceived', { requestId: 'owned', response: { status: 200, url: 'https://chatgpt.com/backend-api/conversations/conversation' } });
        await emit('Network.loadingFinished', { requestId: 'owned' });
      }
      if (method === 'Network.getResponseBody') return { base64Encoded: true, body: Buffer.from(invalidBody ? 'invalid' : JSON.stringify(payload())).toString('base64') };
      return {};
    }
  };
}

function readModeOverTransport(api, { conversationUrl: url, providerMessageId: messageId, timeoutMs = 30_000 }) {
  const rawPage = {
    captureNetworkJson: (options) => captureNetworkJsonOverCdp({
      ...options,
      sendCommand: api.sendCommand,
      subscribe: api.subscribe
    })
  };
  return readChatGptResponseMetadataFromPage(rawPage, {
    conversationUrl: url,
    providerMessageId: messageId,
    timeoutMs
  });
}

test('response metadata read reloads the completed conversation without submitting a prompt', async () => {
  const api = transport();
  const evidence = await readModeOverTransport(api, { conversationUrl, providerMessageId });
  assert.equal(evidence.modelSlug, 'gpt-5-6-pro');
  assert.deepEqual(api.calls.map(({ method }) => method), ['Network.enable', 'Page.reload', 'Network.getResponseBody', 'Network.disable']);
  assert.equal(api.calls.find(({ method }) => method === 'Network.getResponseBody').params.requestId, 'owned');
  assert.ok([...api.handlers.values()].every((group) => group.length === 0));
});

test('failed or missing response metadata stays unknown, names where it stopped, and disposes every listener', async () => {
  for (const [options, expected] of [
    [{ omitResponse: true }, { unavailable: 'conversation_response_not_seen' }],
    [{ unfinishedBody: true }, { unavailable: 'conversation_body_timeout' }],
    [{ refusedStatus: 404 }, { unavailable: 'conversation_response_status_404' }],
    [{ invalidBody: true }, { unavailable: 'conversation_body_not_json' }],
    [{ failingCommand: 'Network.getResponseBody' }, { unavailable: 'conversation_body_unreadable', detail: 'Debugger is not attached' }],
    [{ failingCommand: 'Network.enable' }, { unavailable: 'network_enable_failed', detail: 'Debugger is not attached' }],
    [{ failingCommand: 'Page.reload' }, { unavailable: 'page_reload_failed', detail: 'Debugger is not attached' }]
  ]) {
    const api = transport(options);
    assert.deepEqual(await readModeOverTransport(api, { conversationUrl, providerMessageId, timeoutMs: 5 }), expected);
    assert.ok([...api.handlers.values()].every((group) => group.length === 0));
    assert.equal(api.calls.at(-1).method, 'Network.disable');
  }
});

test('response metadata read does not reload unowned or non-conversation locations', async () => {
  for (const url of ['https://example.test/c/conversation', 'https://chatgpt.com/', 'https://chatgpt.com/dots/home']) {
    const api = transport();
    assert.deepEqual(await readModeOverTransport(api, { conversationUrl: url, providerMessageId }), { unavailable: 'conversation_url_unowned' });
    assert.equal(api.calls.length, 0);
  }
});

test('a failed browser command keeps its message as bounded printable text, and a missing message as null', async () => {
  const read = async (failure) => await readModeOverTransport(
    transport({ failingCommand: 'Network.getResponseBody', failure }),
    { conversationUrl, providerMessageId, timeoutMs: 5 }
  );
  const long = await read(new Error('x'.repeat(250)));
  assert.equal(long.unavailable, 'conversation_body_unreadable');
  assert.equal(long.detail, 'x'.repeat(200));
  const control = await read(new Error('No resource\u0000with\ngiven identifier \u00e9'));
  assert.equal(control.detail, 'No resource with given identifier');
  for (const failure of [null, {}, new Error(''), { message: 7 }]) {
    assert.deepEqual(await read(failure), { unavailable: 'conversation_body_unreadable', detail: null });
  }
});

test('only a failure another read may cure is retryable', () => {
  for (const reason of [
    'answer_message_not_found',
    'answer_model_slug_missing',
    'conversation_body_not_json',
    'conversation_body_timeout',
    'conversation_body_unreadable',
    'conversation_response_not_seen',
    'debugger_unavailable',
    'network_enable_failed',
    'page_reload_failed',
    'response_metadata_read_failed',
    'conversation_response_status_429',
    'conversation_response_status_500',
    'conversation_response_status_503'
  ]) {
    assert.equal(isRetryableModeReadFailure(reason), true, reason);
  }
  for (const reason of [
    'response_metadata_deadline',
    'model_slug_unrecognized',
    'answer_metadata_invalid',
    'answer_message_ambiguous',
    'answer_message_not_assistant',
    'conversation_url_unowned',
    'answer_message_id_missing',
    'response_metadata_unsupported',
    'response_metadata_unavailable',
    'conversation_messages_missing',
    'conversation_response_status_403',
    'conversation_response_status_404',
    'conversation_response_status_4290',
    'a_reason_added_later',
    '',
    null,
    undefined
  ]) {
    assert.equal(isRetryableModeReadFailure(reason), false, String(reason));
  }
});
