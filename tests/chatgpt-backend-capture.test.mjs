import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { AppClock } from './fixtures/app-clock.mjs';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { detectForbiddenSecret } from '../privacy-projection.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import {
  captureChatGptBackendConversation,
  projectChatGptBackendPages
} from '../providers/chatgpt/backend-parser.mjs';
import { captureChatGptConversationV2 } from '../providers/chatgpt/capture.mjs';

const CONV_ID = '6941a0b1-1111-4222-8333-444455556666';
const CONV_URL = `https://chatgpt.com/c/${CONV_ID}`;
const IDENTITY = identityFromOwnedLocation('profile-main', locationFromConversationUrl(CONV_URL));

test('regenerated reply does not attach abandoned branch image to active text answer', () => {
  const payload = {
    conversation_id: CONV_ID,
    current_node: 'asst-active',
    mapping: {
      root: { id: 'root', parent: null, message: null },
      'user-1': {
        id: 'user-1',
        parent: 'root',
        message: {
          id: 'user-1',
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Draw or describe a triangle'] },
          metadata: { turn_exchange_id: 'ex-1' }
        }
      },
      'tool-abandoned': {
        id: 'tool-abandoned',
        parent: 'user-1',
        message: {
          id: 'tool-abandoned',
          author: { role: 'tool' },
          content: {
            content_type: 'multimodal_text',
            parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_abandoned_img', width: 1024, height: 1024 }]
          },
          metadata: { turn_exchange_id: 'ex-1' }
        }
      },
      'asst-abandoned': {
        id: 'asst-abandoned',
        parent: 'tool-abandoned',
        message: {
          id: 'asst-abandoned',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Old image reply'] },
          metadata: { turn_exchange_id: 'ex-1' }
        }
      },
      'asst-active': {
        id: 'asst-active',
        parent: 'user-1',
        message: {
          id: 'asst-active',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['A triangle has three sides.'] },
          metadata: { turn_exchange_id: 'ex-1', model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' }
        }
      }
    }
  };

  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.equal(projected.complete, true);
  assert.equal(projected.turns.length, 2);
  assert.equal(projected.turns[1].text, 'A triangle has three sides.');
  assert.deepEqual(projected.turns[1].artifacts, [], 'abandoned branch image must never leak onto active reply');
  assert.equal(projected.filesStateByTurn['provider:asst-active'], 'verified_empty');
});

test('edited user prompt keeps only edited active branch and drops sibling subtree', () => {
  const payload = {
    conversation_id: CONV_ID,
    current_node: 'asst-v2',
    mapping: {
      root: { id: 'root', parent: null, message: null },
      'user-v1': {
        id: 'user-v1',
        parent: 'root',
        message: { id: 'user-v1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Original draft prompt'] } }
      },
      'asst-v1': {
        id: 'asst-v1',
        parent: 'user-v1',
        message: { id: 'asst-v1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Original answer'] } }
      },
      'user-v2': {
        id: 'user-v2',
        parent: 'root',
        message: { id: 'user-v2', author: { role: 'user' }, content: { content_type: 'text', parts: ['Edited final prompt'] } }
      },
      'asst-v2': {
        id: 'asst-v2',
        parent: 'user-v2',
        message: { id: 'asst-v2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Edited final answer'] } }
      }
    }
  };
  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.deepEqual(projected.turns.map((t) => t.text), ['Edited final prompt', 'Edited final answer']);
});

test('multiple assistant messages per exchange and missing turn_exchange_id group cleanly along parent chain', () => {
  const payload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Step by step please'] }, metadata: {} },
      { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Part 1'] }, metadata: {} },
      { id: 'a2', parent_id: 'a1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Part 2'] }, metadata: {} }
    ]
  };
  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.equal(projected.turns.length, 3);
  assert.equal(projected.turns[0].exchangeId, 'chain-ex:u1');
  assert.equal(projected.turns[1].exchangeId, 'chain-ex:u1');
  assert.equal(projected.turns[2].exchangeId, 'chain-ex:u1');
});

test('tool output and assistant text split across page boundary join without duplicate synthetic turn', () => {
  const olderPage = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false, previous_cursor: null },
    messages: [
      {
        id: 'u-1',
        parent_id: null,
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['Generate chart'] },
        metadata: { turn_exchange_id: 'ex-split' }
      },
      {
        id: 'tool-1',
        parent_id: 'u-1',
        author: { role: 'tool' },
        content: {
          content_type: 'multimodal_text',
          parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_chart_1', width: 800, height: 600, metadata: { name: 'chart.png' } }]
        },
        metadata: { turn_exchange_id: 'ex-split' }
      }
    ]
  };
  const newerPage = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: true, previous_cursor: 'cur-page-1', has_next_page: false },
    messages: [
      {
        id: 'a-1',
        parent_id: 'tool-1',
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['Here is your chart.'] },
        metadata: { turn_exchange_id: 'ex-split', model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' }
      }
    ]
  };
  const projected = projectChatGptBackendPages({
    pages: [olderPage, newerPage],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  assert.equal(projected.ok, true);
  assert.equal(projected.complete, true);
  assert.equal(projected.turns.length, 2, 'must NOT synthesize a duplicate turn across page boundary');
  assert.equal(projected.turns[1].text, 'Here is your chart.');
  assert.equal(projected.turns[1].artifacts.length, 1);
  assert.equal(projected.turns[1].artifacts[0].name, 'chart.png');
});

test('asset-only active exchange synthesizes one assistant turn and deduplicates duplicate user uploads', () => {
  const payload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      {
        id: 'u-upload',
        parent_id: null,
        author: { role: 'user' },
        content: {
          content_type: 'multimodal_text',
          parts: [
            { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_abc123', width: 640, height: 480, size_bytes: 12000 },
            'Restyle this image'
          ]
        },
        metadata: {
          turn_exchange_id: 'ex-img',
          attachments: [
            { id: 'file_abc123', name: 'photo.webp', mime_type: 'image/webp', size: 12000, width: 640, height: 480 }
          ]
        }
      },
      {
        id: 'tool-out',
        parent_id: 'u-upload',
        author: { role: 'tool' },
        content: {
          content_type: 'multimodal_text',
          parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_out999', width: 1024, height: 1024, metadata: { name: 'restyled.png' } }]
        },
        metadata: { turn_exchange_id: 'ex-img' }
      }
    ]
  };
  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.equal(projected.turns.length, 2);
  // Duplicate upload in metadata.attachments + multimodal_text merged into 1 TurnFileDescriptor!
  assert.equal(projected.turns[0].attachments.length, 1);
  assert.equal(projected.turns[0].attachments[0].name, 'photo.webp');
  assert.equal(projected.turns[0].attachments[0].width, 640);
  // Asset-only active exchange synthesized 1 assistant turn carrying the generated artifact.
  assert.equal(projected.turns[1].role, 'assistant');
  assert.equal(projected.turns[1].artifacts.length, 1);
  assert.equal(projected.turns[1].artifacts[0].name, 'restyled.png');
});

test('chatgpt_backend_keeps_visible_text_and_code_blocks while excluding internal thoughts and unknown types', () => {
  const payload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Share thoughts and code'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'thoughts', parts: ['SECRET INTERNAL THOUGHT'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't2', parent_id: 't1', author: { role: 'assistant' }, content: { content_type: 'reasoning_recap', parts: ['Thought for 5s'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't3', parent_id: 't2', author: { role: 'assistant' }, content: { content_type: 'code', parts: ['internal_python_exec()'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't4', parent_id: 't3', author: { role: 'assistant' }, content: { content_type: 'execution_output', parts: ['raw stdout'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't5', parent_id: 't4', author: { role: 'assistant' }, content: { content_type: 'mystery_internal_v9', parts: ['unknown blob'] }, metadata: { turn_exchange_id: 'e1' } },
      { id: 't6', parent_id: 't5', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Hidden preamble'] }, metadata: { turn_exchange_id: 'e1', is_thinking_preamble_message: true } },
      {
        id: 'a1',
        parent_id: 't6',
        author: { role: 'assistant' },
        content: {
          content_type: 'text',
          parts: ['My thoughts on this:\n```js\nconst ok = true;\n```\nSee [file](https://files.oaiusercontent.com/f1?sig=secret123)']
        },
        metadata: { turn_exchange_id: 'e1' }
      }
    ]
  };
  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.equal(projected.turns.length, 2);
  assert.ok(projected.turns[1].text.includes('My thoughts on this:'));
  assert.ok(projected.turns[1].text.includes('```js\nconst ok = true;\n```'));
  assert.equal(projected.turns[1].text.includes('SECRET INTERNAL THOUGHT'), false);
  assert.equal(projected.turns[1].text.includes('internal_python_exec'), false);
  assert.equal(detectForbiddenSecret(JSON.stringify(projected)).forbidden, false);
});

test('complete_tail_capture_commits_when_all_bounds_verified and partial/invalid pages fail closed cleanly', () => {
  // 2-turn work_pro chat where tail page proves has_previous_page: false -> complete!
  const twoTurnComplete = projectChatGptBackendPages({
    pages: [{
      conversation_id: CONV_ID,
      page_info: { has_previous_page: false, has_next_page: false },
      messages: [
        { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Hello'] }, metadata: {} },
        { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Hi'] }, metadata: { model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' } }
      ]
    }],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  assert.equal(twoTurnComplete.ok, true);
  assert.equal(twoTurnComplete.complete, true);
  assert.equal(twoTurnComplete.hasEarlier, false);

  // Long 182-turn chat tail page with has_previous_page: true -> complete: false (tail-only)!
  const tailOnly = projectChatGptBackendPages({
    pages: [{
      conversation_id: CONV_ID,
      page_info: { has_previous_page: true, previous_cursor: 'cur-172' },
      messages: [
        { id: 'u181', parent_id: 'a180', author: { role: 'user' }, content: { content_type: 'text', parts: ['Latest Q'] }, metadata: {} },
        { id: 'a181', parent_id: 'u181', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Latest A'] }, metadata: {} }
      ]
    }],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  assert.equal(tailOnly.ok, true);
  assert.equal(tailOnly.complete, false);
  assert.equal(tailOnly.hasEarlier, true);

  // Missing page_info forces paginationMetadataValid: false -> complete: false!
  const missingPageInfo = projectChatGptBackendPages({
    pages: [{
      conversation_id: CONV_ID,
      messages: [
        { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Q'] }, metadata: {} },
        { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['A'] }, metadata: {} }
      ]
    }],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  assert.equal(missingPageInfo.ok, true);
  assert.equal(missingPageInfo.complete, false);
  assert.equal(missingPageInfo.completeness.paginationMetadataValid, false);

  // Wrong conversation_id, cyclic cursor, and ambiguous multi-branch without active head return ok: false for DOM fallback!
  assert.equal(
    projectChatGptBackendPages({
      pages: [{ conversation_id: 'wrong-id', page_info: { has_previous_page: false }, messages: [] }],
      identity: IDENTITY,
      expectedConversationId: CONV_ID
    }).ok,
    false
  );
  assert.equal(
    projectChatGptBackendPages({
      pages: [
        { conversation_id: CONV_ID, page_info: { has_previous_page: true, previous_cursor: 'same-cur' }, messages: [{ id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['a'] } }] },
        { conversation_id: CONV_ID, page_info: { has_previous_page: true, previous_cursor: 'same-cur' }, messages: [{ id: 'm2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['b'] } }] }
      ],
      identity: IDENTITY,
      expectedConversationId: CONV_ID
    }).reason,
    'cyclic_pagination_cursor'
  );
  assert.equal(
    projectChatGptBackendPages({
      pages: [{
        conversation_id: CONV_ID,
        page_info: { has_previous_page: false },
        messages: [
          { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['q'] } },
          { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['branch A'] } },
          { id: 'a2', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['branch B'] } }
        ]
      }],
      identity: IDENTITY,
      expectedConversationId: CONV_ID
    }).reason,
    'ambiguous_branch_without_active_head'
  );
});

test('captureChatGptBackendConversation paginates via captureNetworkJson and captureChatGptConversationV2 falls back cleanly on error', async () => {
  const url = `https://chatgpt.com/c/${CONV_ID}`;
  let matchedUrl = false;
  const pageWithBackend = {
    getUrl: async () => url,
    captureNetworkJson: async ({ matchUrl }) => {
      matchedUrl = matchUrl(`https://chatgpt.com/backend-api/conversations/${CONV_ID}`) &&
        !matchUrl(`https://chatgpt.com/backend-api/conversations/other-id`);
      return {
        ok: true,
        status: 200,
        body: {
          conversation_id: CONV_ID,
          page_info: { has_previous_page: true, previous_cursor: 'cur-1' },
          messages: [
            { id: 'u2', parent_id: 'a1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Second Q'] }, metadata: {} },
            { id: 'a2', parent_id: 'u2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Second A'] }, metadata: {} }
          ]
        }
      };
    }
  };

  // Tail mode reads only page 1 and reports complete: false, coverage: tail.
  const tail = await captureChatGptBackendConversation({
    page: pageWithBackend,
    conversationUrl: url,
    identity: IDENTITY,
    mode: 'tail'
  });
  assert.equal(matchedUrl, true);
  assert.equal(tail.ok, true);
  assert.equal(tail.complete, false);
  assert.equal(tail.coverage, 'tail');
  assert.equal(tail.turns.length, 2);

  // Full mode with fetchOlderPage stitches both pages and proves complete: true.
  const full = await captureChatGptBackendConversation({
    page: pageWithBackend,
    conversationUrl: url,
    identity: IDENTITY,
    mode: 'full',
    fetchOlderPage: async ({ cursor }) => {
      assert.equal(cursor, 'cur-1');
      return {
        ok: true,
        status: 200,
        body: {
          conversation_id: CONV_ID,
          page_info: { has_previous_page: false },
          messages: [
            { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['First Q'] }, metadata: {} },
            { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['First A'] }, metadata: {} }
          ]
        }
      };
    }
  });
  assert.equal(full.ok, true);
  assert.equal(full.complete, true);
  assert.equal(full.coverage, 'full');
  assert.equal(full.turns.length, 4);

  // Backend HTTP 500 discards cleanly and falls back to DOM capture without leaking backend state.
  let domCalled = false;
  const fallbackChatPage = {
    page: {
      getUrl: async () => url,
      captureNetworkJson: async () => ({ ok: false, reason: 'http_error', status: 500 })
    },
    getUrl: async () => url,
    selectors: {},
    transcriptDependencySelector: () => '[data-message-author-role]',
    eval: async () => {
      domCalled = true;
      return { status: 'partial', reason: 'conversation_messages_not_found', rawTurns: [], evidence: { messageCount: 0 } };
    },
    evalCapture: async () => {
      domCalled = true;
      return {
        status: 'partial',
        reason: 'conversation_messages_not_found',
        rawTurns: [],
        evidence: {
          topBoundary: false,
          bottomBoundary: false,
          orderedWindowStitching: false,
          scrollPasses: 0,
          windowCount: 1,
          messageCount: 0,
          providerIdCount: 0,
          byteCount: 0
        }
      };
    },
    runCaptureWithHostDeadline: async (op) => await op(),
    runCompatibilityCapability: async (_cap, fn) => await fn()
  };
  const fallback = await captureChatGptConversationV2(fallbackChatPage, {
    mode: 'full',
    identity: IDENTITY,
    firstMessageWaitMs: 0
  });
  assert.equal(domCalled, true);
  assert.equal(fallback.captureSource, 'dom');
  assert.equal(fallback.fallbackReason, 'http_error');
});

test('pre-linearized backend messages[] with null parent_id and cursor bounds keeps every visible turn', () => {
  const payload = {
    conversation_id: CONV_ID,
    current_node: 'asst-2',
    page_info: {
      start_cursor: 'user-1',
      end_cursor: 'asst-2',
      has_previous_page: false,
      has_next_page: false
    },
    messages: [
      { id: 'user-1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['First question'] }, metadata: { turn_exchange_id: 'ex-1' } },
      { id: 'thought-1', parent_id: null, author: { role: 'assistant' }, content: { content_type: 'thoughts', parts: ['hidden'] }, metadata: { turn_exchange_id: 'ex-1' } },
      { id: 'asst-1', parent_id: null, author: { role: 'assistant' }, content: { content_type: 'text', parts: ['First answer'] }, metadata: { turn_exchange_id: 'ex-1' } },
      { id: 'user-2', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Follow-up question'] }, metadata: { turn_exchange_id: 'ex-2' } },
      { id: 'thought-2', parent_id: null, author: { role: 'assistant' }, content: { content_type: 'thoughts', parts: ['hidden 2'] }, metadata: { parent_id: 'user-2', turn_exchange_id: 'ex-2' } },
      { id: 'asst-2', parent_id: null, author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Second answer'] }, metadata: { turn_exchange_id: 'ex-2' } }
    ]
  };
  const projected = projectChatGptBackendPages({ pages: [payload], identity: IDENTITY, expectedConversationId: CONV_ID });
  assert.equal(projected.ok, true);
  assert.equal(projected.complete, true);
  assert.deepEqual(
    projected.turns.map((t) => [t.role, t.text]),
    [
      ['user', 'First question'],
      ['assistant', 'First answer'],
      ['user', 'Follow-up question'],
      ['assistant', 'Second answer']
    ]
  );
});

test('captureChatGptConversationV2 uses page.raw.captureNetworkJson and reads dom.rawTurns on fallback', async () => {
  const url = CONV_URL;
  let rawCaptured = false;
  const rawBackedChatPage = {
    raw: {
      getUrl: async () => url,
      captureNetworkJson: async () => {
        rawCaptured = true;
        return {
          ok: true,
          status: 200,
          body: {
            conversation_id: CONV_ID,
            current_node: 'a1',
            page_info: { start_cursor: 'u1', end_cursor: 'a1', has_previous_page: false, has_next_page: false },
            messages: [
              { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Hi'] }, metadata: {} },
              { id: 'a1', parent_id: null, author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Hello'] }, metadata: {} }
            ]
          }
        };
      }
    },
    getUrl: async () => url
  };
  const live = await captureChatGptConversationV2(rawBackedChatPage, { mode: 'full', identity: IDENTITY });
  assert.equal(rawCaptured, true);
  assert.equal(live.captureSource, 'backend');
  assert.equal(live.turns.length, 2);

  // When backend fails, DOM fallback maps dom.rawTurns and redacts inline signed URLs.
  const domChatPage = {
    raw: {
      getUrl: async () => url,
      captureNetworkJson: async () => ({ ok: false, reason: 'http_error', status: 503 })
    },
    getUrl: async () => url,
    selectors: {},
    transcriptDependencySelector: () => '[data-message-author-role]',
    eval: async () => ({ status: 'served', visibleTurnCount: 2 }),
    evalCapture: async () => {
      const rawTurns = [
        { ordinal: 0, providerMessageId: 'u1', role: 'user', text: 'Check this link' },
        { ordinal: 1, providerMessageId: 'a1', role: 'assistant', text: 'Done https://files.oaiusercontent.com/file-abc?sig=secret' }
      ];
      return {
        status: 'complete',
        conversationUrl: url,
        capturedAt: '2026-12-17T12:00:00.000Z',
        rawTurns,
        evidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          scrollPasses: 1,
          windowCount: 1,
          messageCount: rawTurns.length,
          providerIdCount: rawTurns.length,
          byteCount: rawTurns.reduce((sum, t) => sum + Buffer.byteLength(t.role) + Buffer.byteLength(t.text) + Buffer.byteLength(t.providerMessageId), 0)
        }
      };
    },
    runCaptureWithHostDeadline: async (op) => await op(),
    runCompatibilityCapability: async (_cap, fn) => await fn()
  };
  const domFallback = await captureChatGptConversationV2(domChatPage, { mode: 'full', identity: IDENTITY, firstMessageWaitMs: 0 });
  assert.equal(domFallback.captureSource, 'dom');
  assert.equal(domFallback.complete, true);
  assert.equal(domFallback.turns.length, 2);
  assert.equal(detectForbiddenSecret(domFallback.turns[1].text).forbidden, false);
});

test('asset-only exchange deduplicates identical pending artifacts emitted across tool and silent assistant nodes', () => {
  const payload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false, has_next_page: false },
    messages: [
      {
        id: 'u-gen',
        parent_id: null,
        author: { role: 'user' },
        content: { content_type: 'text', parts: ['Generate two charts'] },
        metadata: { turn_exchange_id: 'ex-dedupe' }
      },
      {
        id: 'tool-gen',
        parent_id: 'u-gen',
        author: { role: 'tool' },
        content: {
          content_type: 'multimodal_text',
          parts: [
            { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_dup_1', width: 1024, height: 1024, metadata: { name: 'chart-a.png' } },
            { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_unique_2', width: 800, height: 600, metadata: { name: 'chart-b.png' } }
          ]
        },
        metadata: { turn_exchange_id: 'ex-dedupe' }
      },
      {
        id: 'asst-silent',
        parent_id: 'tool-gen',
        author: { role: 'assistant' },
        content: {
          content_type: 'multimodal_text',
          parts: [
            { content_type: 'image_asset_pointer', asset_pointer: 'file_dup_1', width: 1024, height: 1024, metadata: { name: 'chart-a.png' } }
          ]
        },
        metadata: {
          turn_exchange_id: 'ex-dedupe',
          attachments: [
            { id: 'file_dup_1', name: 'chart-a.png', mime_type: 'image/png', width: 1024, height: 1024 }
          ]
        }
      }
    ]
  };
  const projected = projectChatGptBackendPages({
    pages: [payload],
    identity: IDENTITY,
    expectedConversationId: CONV_ID
  });
  assert.equal(projected.ok, true);
  assert.equal(projected.complete, true);
  assert.equal(projected.turns.length, 2);
  assert.equal(projected.turns[1].role, 'assistant');
  assert.equal(projected.turns[1].artifacts.length, 2);
  assert.deepEqual(
    projected.turns[1].artifacts.map((artifact) => artifact.name),
    ['chart-a.png', 'chart-b.png']
  );
  assert.equal(projected.turns[1].text, '[Generated files: chart-a.png, chart-b.png]');
});

test('captureChatGptBackendConversation honors byteLength without re-stringifying payloads', async () => {
  const realStringify = JSON.stringify;
  const stringified = [];
  JSON.stringify = (value, ...rest) => {
    stringified.push(value);
    return realStringify(value, ...rest);
  };
  const firstBody = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: true, previous_cursor: 'cur-older' },
    messages: [
      { id: 'u2', parent_id: 'a1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Second Q'] }, metadata: {} },
      { id: 'a2', parent_id: 'u2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Second A'] }, metadata: {} }
    ]
  };
  const olderBody = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false },
    messages: [
      { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['First Q'] }, metadata: {} },
      { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['First A'] }, metadata: {} }
    ]
  };
  try {
    const page = {
      captureNetworkJson: async () => ({
        ok: true,
        status: 200,
        byteLength: 512,
        body: firstBody
      })
    };
    const withinBudget = await captureChatGptBackendConversation({
      page,
      conversationUrl: CONV_URL,
      identity: IDENTITY,
      mode: 'full',
      maxBytes: 1_024,
      fetchOlderPage: async () => ({
        ok: true,
        status: 200,
        byteLength: 400,
        body: olderBody
      })
    });
    assert.equal(withinBudget.ok, true);
    assert.equal(withinBudget.complete, true);
    assert.equal(withinBudget.turns.length, 4);
    assert.equal(stringified.includes(firstBody), false, 'byteLength from captureNetworkJson must avoid JSON.stringify(first.body)');
    assert.equal(stringified.includes(olderBody), false, 'byteLength from fetchOlderPage must avoid JSON.stringify(older.body)');

    // Oversized byteLength trips byteBudgetExceeded even when the stub payload object is tiny.
    const overBudget = await captureChatGptBackendConversation({
      page: {
        captureNetworkJson: async () => ({
          ok: true,
          status: 200,
          byteLength: 2_000,
          body: {
            conversation_id: CONV_ID,
            page_info: { has_previous_page: false },
            messages: [
              { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Hi'] }, metadata: {} }
            ]
          }
        })
      },
      conversationUrl: CONV_URL,
      identity: IDENTITY,
      mode: 'full',
      maxBytes: 1_024
    });
    assert.equal(overBudget.ok, true);
    assert.equal(overBudget.completeness.byteBudgetExceeded, true);
    assert.equal(overBudget.complete, false);
  } finally {
    JSON.stringify = realStringify;
  }
});

test('captureChatGptConversationV2 wires default authenticated in-page pagination and falls back to DOM on non-2xx', async () => {
  const olderPayload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: false },
    messages: [
      { id: 'u1', parent_id: null, author: { role: 'user' }, content: { content_type: 'text', parts: ['Older Q'] }, metadata: {} },
      { id: 'a1', parent_id: 'u1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Older A'] }, metadata: {} }
    ]
  };
  const newerPayload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: true, previous_cursor: 'cur-page-1' },
    messages: [
      { id: 'u2', parent_id: 'a1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Newer Q'] }, metadata: {} },
      { id: 'a2', parent_id: 'u2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Newer A'] }, metadata: {} }
    ]
  };

  // 1. Default in-page fetchOlderPage authenticates via /api/auth/session and stitches older pages.
  const fetchedCalls = [];
  const paginatedPage = {
    raw: {
      getUrl: async () => CONV_URL,
      captureNetworkJson: async () => ({ ok: true, status: 200, byteLength: 256, body: newerPayload }),
      evaluate: async (script) => vm.runInNewContext(script, {
        AbortController,
        setTimeout,
        clearTimeout,
        TextEncoder,
        encodeURIComponent,
        fetch: async (url, init = {}) => {
          fetchedCalls.push({ url: String(url), headers: init.headers || {} });
          if (url === '/api/auth/session') {
            return { ok: true, json: async () => ({ accessToken: 'session-jwt-secret' }) };
          }
          if (String(url) === `/backend-api/conversations/${CONV_ID}?cursor=cur-page-1`) {
            return {
              ok: true,
              status: 200,
              headers: new Map([['content-type', 'application/json']]),
              text: async () => JSON.stringify(olderPayload)
            };
          }
          return { ok: false, status: 404, headers: new Map(), text: async () => '' };
        }
      })
    },
    getUrl: async () => CONV_URL
  };
  const full = await captureChatGptConversationV2(paginatedPage, { mode: 'full', identity: IDENTITY });
  assert.equal(full.captureSource, 'backend');
  assert.equal(full.complete, true);
  assert.deepEqual(full.turns.map((t) => t.text), ['Older Q', 'Older A', 'Newer Q', 'Newer A']);
  assert.equal(fetchedCalls.some((c) => c.url === `/backend-api/conversations/${CONV_ID}?cursor=cur-page-1` && c.headers.Authorization === 'Bearer session-jwt-secret'), true);
  assert.equal(JSON.stringify(full).includes('session-jwt-secret'), false);

  // 2. Non-2xx from older-page fetch gracefully returns null and falls back to DOM capture.
  let domFallbackUsed = false;
  const failingOlderPage = {
    raw: {
      getUrl: async () => CONV_URL,
      captureNetworkJson: async () => ({ ok: true, status: 200, byteLength: 256, body: newerPayload }),
      evaluate: async (script) => vm.runInNewContext(script, {
        AbortController,
        setTimeout,
        clearTimeout,
        TextEncoder,
        encodeURIComponent,
        fetch: async (url) => {
          if (url === '/api/auth/session') return { ok: true, json: async () => ({}) };
          return { ok: false, status: 503, headers: new Map(), text: async () => 'unavailable' };
        }
      })
    },
    getUrl: async () => CONV_URL,
    selectors: {},
    transcriptDependencySelector: () => '[data-message-author-role]',
    eval: async () => ({ status: 'served', visibleTurnCount: 2 }),
    evalCapture: async () => {
      domFallbackUsed = true;
      const rawTurns = [
        { ordinal: 0, providerMessageId: 'u1', role: 'user', text: 'DOM Older Q' },
        { ordinal: 1, providerMessageId: 'a1', role: 'assistant', text: 'DOM Older A' }
      ];
      return {
        status: 'complete',
        conversationUrl: CONV_URL,
        capturedAt: '2026-12-17T12:00:00.000Z',
        rawTurns,
        evidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          scrollPasses: 1,
          windowCount: 1,
          messageCount: 2,
          providerIdCount: 2,
          byteCount: rawTurns.reduce((sum, t) => sum + Buffer.byteLength(t.role) + Buffer.byteLength(t.text) + Buffer.byteLength(t.providerMessageId), 0)
        }
      };
    },
    runCaptureWithHostDeadline: async (op) => await op(),
    runCompatibilityCapability: async (_cap, fn) => await fn()
  };
  const fallback = await captureChatGptConversationV2(failingOlderPage, {
    mode: 'full',
    identity: IDENTITY,
    firstMessageWaitMs: 0
  });
  assert.equal(domFallbackUsed, true);
  assert.equal(fallback.captureSource, 'dom');
  assert.equal(fallback.fallbackReason, 'older_page_fetch_failed');
  assert.equal(fallback.complete, true);
});

test('captureChatGptConversationV2 in-page older-page fetcher handles AbortError timeout, hostTimeoutMs, and response_body_too_large DOM fallback', async () => {
  const newerPayload = {
    conversation_id: CONV_ID,
    page_info: { has_previous_page: true, previous_cursor: 'cur-page-1' },
    messages: [
      { id: 'u2', parent_id: 'a1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Newer Q'] }, metadata: {} },
      { id: 'a2', parent_id: 'u2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Newer A'] }, metadata: {} }
    ]
  };

  function makeDomFallbackPage(evaluate) {
    let domFallbackUsed = false;
    const page = {
      raw: {
        getUrl: async () => CONV_URL,
        captureNetworkJson: async () => ({ ok: true, status: 200, byteLength: 256, body: newerPayload }),
        evaluate
      },
      getUrl: async () => CONV_URL,
      selectors: {},
      transcriptDependencySelector: () => '[data-message-author-role]',
      eval: async () => ({ status: 'served', visibleTurnCount: 2 }),
      evalCapture: async () => {
        domFallbackUsed = true;
        const rawTurns = [
          { ordinal: 0, providerMessageId: 'u1', role: 'user', text: 'DOM Older Q' },
          { ordinal: 1, providerMessageId: 'a1', role: 'assistant', text: 'DOM Older A' }
        ];
        return {
          status: 'complete',
          conversationUrl: CONV_URL,
          capturedAt: '2026-12-17T12:00:00.000Z',
          rawTurns,
          evidence: {
            topBoundary: true,
            bottomBoundary: true,
            orderedWindowStitching: true,
            scrollPasses: 1,
            windowCount: 1,
            messageCount: 2,
            providerIdCount: 2,
            byteCount: rawTurns.reduce((sum, t) => sum + Buffer.byteLength(t.role) + Buffer.byteLength(t.text) + Buffer.byteLength(t.providerMessageId), 0)
          }
        };
      },
      runCaptureWithHostDeadline: async (op) => await op(),
      runCompatibilityCapability: async (_cap, fn) => await fn()
    };
    return { page, wasDomFallbackUsed: () => domFallbackUsed };
  }

  // 1a. In-page AbortController fires AbortError at timeoutMs and falls back cleanly to DOM capture.
  let abortSignalsObserved = 0;
  const abortCase = makeDomFallbackPage(async (script) => vm.runInNewContext(script, {
    AbortController,
    setTimeout,
    clearTimeout,
    TextEncoder,
    encodeURIComponent,
    fetch: (url, init = {}) => {
      if (url === '/api/auth/session') {
        return Promise.resolve({ ok: true, json: async () => ({ accessToken: 'tok-abort' }) });
      }
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortSignalsObserved += 1;
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        };
        if (init.signal?.aborted) onAbort();
        else init.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }));
  // Setting up the VM must not consume the gap between the two deadlines.
  const clock = new AppClock();
  const pageStart = clock.now();
  const abortStart = Date.now();
  const abortResult = await clock.run(() => captureChatGptConversationV2(abortCase.page, {
    mode: 'full',
    identity: IDENTITY,
    timeoutMs: 240,
    firstMessageWaitMs: 0
  }));
  assert.equal(abortSignalsObserved, 1);
  assert.equal(clock.now() - pageStart, 240);
  assert.ok(Date.now() - abortStart < 2_000);
  assert.equal(abortCase.wasDomFallbackUsed(), true);
  assert.equal(abortResult.captureSource, 'dom');
  assert.equal(abortResult.fallbackReason, 'older_page_fetch_failed');
  assert.equal(abortResult.complete, true);

  // 1b. AbortError while fetching /api/auth/session exits immediately without issuing the conversation request.
  let conversationFetchCalled = false;
  const sessionAbortCase = makeDomFallbackPage(async (script) => vm.runInNewContext(script, {
    AbortController,
    setTimeout,
    clearTimeout,
    TextEncoder,
    encodeURIComponent,
    fetch: async (url) => {
      if (url === '/api/auth/session') {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      }
      conversationFetchCalled = true;
      return { ok: true, status: 200, headers: new Map(), text: async () => '{}' };
    }
  }));
  const sessionAbortResult = await captureChatGptConversationV2(sessionAbortCase.page, {
    mode: 'full',
    identity: IDENTITY,
    timeoutMs: 240,
    firstMessageWaitMs: 0
  });
  assert.equal(conversationFetchCalled, false);
  assert.equal(sessionAbortCase.wasDomFallbackUsed(), true);
  assert.equal(sessionAbortResult.captureSource, 'dom');
  assert.equal(sessionAbortResult.fallbackReason, 'older_page_fetch_failed');
  assert.equal(sessionAbortResult.complete, true);

  // 2. Wedged page.evaluate is bounded by hostTimeoutMs and still falls back cleanly to DOM capture.
  let evaluateCalled = false;
  const hostTimeoutCase = makeDomFallbackPage(() => {
    evaluateCalled = true;
    return new Promise(() => {});
  });
  const hostStart = Date.now();
  const hostTimeoutResult = await captureChatGptConversationV2(hostTimeoutCase.page, {
    mode: 'full',
    identity: IDENTITY,
    timeoutMs: 40,
    firstMessageWaitMs: 0
  });
  assert.equal(evaluateCalled, true);
  assert.ok(Date.now() - hostStart < 1_000);
  assert.equal(hostTimeoutCase.wasDomFallbackUsed(), true);
  assert.equal(hostTimeoutResult.captureSource, 'dom');
  assert.equal(hostTimeoutResult.fallbackReason, 'older_page_fetch_failed');
  assert.equal(hostTimeoutResult.complete, true);

  // 3. Oversized older page returns response_body_too_large and triggers DOM fallback with that exact reason.
  const oversizeCase = makeDomFallbackPage(async (script) => vm.runInNewContext(script, {
    AbortController,
    setTimeout,
    clearTimeout,
    TextEncoder,
    encodeURIComponent,
    fetch: async (url) => {
      if (url === '/api/auth/session') {
        return { ok: true, json: async () => ({ accessToken: 'tok-oversize' }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(20 * 1024 * 1024)]]),
        text: async () => '{}'
      };
    }
  }));
  const oversizeResult = await captureChatGptConversationV2(oversizeCase.page, {
    mode: 'full',
    identity: IDENTITY,
    firstMessageWaitMs: 0
  });
  assert.equal(oversizeCase.wasDomFallbackUsed(), true);
  assert.equal(oversizeResult.captureSource, 'dom');
  assert.equal(oversizeResult.fallbackReason, 'response_body_too_large');
  assert.equal(oversizeResult.complete, true);
});
