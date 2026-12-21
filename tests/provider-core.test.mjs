import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { createPrivateFileSystem } from '../private-filesystem.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

import {
  ProviderCore,
  compareStagedPrompt,
  matchAttachments,
  normalizeToolUse,
  promptDeliveryFor,
  toolUseCounts,
  verifyRetryAllowed,
  waitFor
} from '../provider-core.mjs';
import { createAxisVerification } from '../picker-contract.mjs';
import { pageScript, readAttachments } from '../page-script.mjs';
import { redactForbiddenSecrets, redactStrings } from '../privacy-projection.mjs';
import { parseProviderProfile, selectorsFromProfile } from '../providers/profile-schema.mjs';
import { createDocument, createFakePage, el, runInDocument } from './fixtures/provider-fake-dom.mjs';

function makeFakePage(initialUrl = 'https://chatgpt.com/c/6941a0b1-aaaa-4222-8333-444455556666') {
  let currentUrl = initialUrl;
  return {
    navigate: async (url) => { currentUrl = url; },
    getUrl: async () => currentUrl,
    evaluate: async () => null,
    moveMouse: async () => {},
    mouseDown: async () => {},
    mouseUp: async () => {},
    sendKey: async () => {},
    insertText: async () => {}
  };
}

function makeStubAdapter(overrides = {}) {
  const state = {
    sendClicked: false,
    polls: 0,
    clickSendHook: null,
    pollHook: null,
    qualifyHook: null,
    ...overrides.state
  };
  return {
    id: overrides.id || 'chatgpt',
    name: overrides.name || 'ChatGPT',
    defaultUrl: 'https://chatgpt.com/',
    timings: { pollMs: 5, uiCheckMs: 50 },
    location: {
      freshChatUrl: () => 'https://chatgpt.com/'
    },
    entry: {
      detectPageState: async () => ({
        url: 'https://chatgpt.com/c/6941a0b1-aaaa-4222-8333-444455556666',
        readyState: 'complete',
        visibility: 'visible',
        composerVisible: true,
        userTurns: 1,
        assistantTurns: 1
      }),
      ...(overrides.entry || {})
    },
    picker: {
      listOptions: async () => ({
        url: 'https://chatgpt.com/',
        current: { model: 'Default', effort: 'High', sliderIndex: 5, surface: 'work', fast: false },
        models: [],
        efforts: [],
        surfaces: [{ id: 'work', label: 'Work', active: true, supported: true }],
        tools: []
      }),
      applySelection: async (_ctx, intent) => ({
        confirmed: true,
        applied: intent
      }),
      readAfterAnswer: async (_ctx, { requested }) => ({
        model: createAxisVerification({ requested: requested.model, confirmedBeforeSend: requested.model, afterAnswer: requested.model, status: 'observed', source: 'response_metadata' }),
        effort: createAxisVerification({ requested: requested.effort, confirmedBeforeSend: requested.effort, afterAnswer: requested.effort, status: 'observed', source: 'response_metadata' }),
        surface: createAxisVerification({ requested: requested.surface, confirmedBeforeSend: requested.surface, afterAnswer: requested.surface, status: 'observed', source: 'response_metadata' }),
        fast: createAxisVerification({ requested: requested.fast, confirmedBeforeSend: requested.fast, afterAnswer: requested.fast, status: 'composer_confirmed', source: 'composer_checkbox' })
      }),
      ...(overrides.picker || {})
    },
    composer: {
      stagePrompt: async () => ({ attempts: 1 }),
      clickSend: async (ctx, args) => {
        state.sendClicked = true;
        if (state.clickSendHook) return await state.clickSendHook(ctx, args);
        return { acknowledged: true, observedBy: 'user_turn' };
      },
      readLastUserText: async () => 'Hello monotonic core',
      ...(overrides.composer || {})
    },
    wait: {
      readBaseline: async () => ({ userTurns: 1, assistantTurns: 1, lastAssistantId: 'a-0' }),
      pollTurnState: async (ctx, baseline) => {
        state.polls += 1;
        if (state.pollHook) return await state.pollHook(ctx, baseline, state.polls);
        return { generating: false, stopVisible: false, assistantTurnId: 'a-1', text: 'Answer text' };
      },
      isNewAssistantTurn: (poll, baseline) => ({
        isNew: Boolean(poll?.assistantTurnId && poll.assistantTurnId !== baseline.lastAssistantId),
        turnId: poll?.assistantTurnId || null,
        proof: { providerMessageId: poll?.assistantTurnId || null }
      }),
      qualifyCompletion: async (poll, baseline, ctx, info) => {
        if (state.qualifyHook) return await state.qualifyHook(poll, baseline, ctx, info);
        return { qualified: true, evidence: { kind: 'assistant-node', providerMessageId: poll.assistantTurnId } };
      },
      ...(overrides.wait || {})
    },
    capture: {
      captureConversation: async () => ({
        complete: true,
        turns: [],
        completeness: {
          topBoundaryVerified: true,
          bottomBoundaryVerified: true,
          branchVerified: true,
          continuityVerified: true,
          byteBudgetExceeded: false,
          paginationMetadataValid: true
        }
      }),
      captureAnswer: async () => ({ markdown: 'Answer text', text: 'Answer text', sources: [] }),
      ...(overrides.capture || {})
    },
    capabilities: overrides.capabilities || {},
    _state: state
  };
}

test('a reply stays in one conversation through picker, upload, typing and the last submission checkpoint', async () => {
  const target = 'https://chatgpt.com/c/target';
  const other = 'https://chatgpt.com/c/other';
  for (const at of ['none', 'ready', 'picker', 'upload', 'stage', 'record', 'away-back']) {
    const page = makeFakePage(target);
    let observe;
    let disposed = 0;
    if (at === 'away-back' || at === 'none') {
      page.beginNavigationGuard = async check => {
        let stable = true;
        observe = url => { if (!check(url)) stable = false; };
        return { isStable: () => stable, dispose: async () => { disposed++; } };
      };
    }
    const steps = [];
    const move = async name => {
      steps.push(name);
      if (at === name) await page.navigate(other);
      if (at === 'away-back' && name === 'picker') {
        observe?.(other);
        observe?.(target);
      }
    };
    const adapter = makeStubAdapter({
      entry: {
        prepareEntry: async () => move('ready'),
        detectPageState: async () => ({ url: await page.getUrl(), readyState: 'complete', composerVisible: true })
      },
      picker: { applySelection: async () => { await move('picker'); return { confirmed: true }; } },
      composer: {
        attachFiles: async () => { await move('upload'); return []; },
        stagePrompt: async () => { await move('stage'); return {}; }
      }
    });
    const core = new ProviderCore({ page, adapter });
    const action = core.query({
      expectedConversationUrl: target, modelIntent: 'Default', prompt: 'Hello monotonic core',
      attachments: ['local.txt'], recordSubmission: async () => move('record')
    });
    if (at === 'none') {
      await action;
      assert.equal(adapter._state.sendClicked, true);
      assert.ok(steps.includes('upload') && steps.includes('stage') && steps.includes('record'));
    } else {
      await assert.rejects(action, /conversation_scope_mismatch/, at);
      assert.equal(adapter._state.sendClicked, false, at);
      assert.equal(steps.includes('upload'), ['upload', 'stage', 'record'].includes(at), at);
      assert.equal(steps.includes('stage'), ['stage', 'record'].includes(at), at);
      assert.equal(steps.includes('record'), at === 'record', at);
    }
    assert.equal(disposed, observe ? 1 : 0);
  }
});

test('monotonic 5-stage submission lifecycle progresses in order and records dispatch_possible before clickSend', async () => {
  const events = [];
  const adapter = makeStubAdapter({
    state: {
      clickSendHook: async (ctx) => {
        // dispatch_possible MUST already be recorded before clickSend executes!
        assert.equal(ctx.submission.stage, 'dispatch_possible');
        events.push('clickSend');
        return { acknowledged: true, observedBy: 'stop_control' };
      }
    }
  });
  const core = new ProviderCore({
    page: makeFakePage(),
    adapter,
    onMutationStart: () => events.push('mutationStart'),
    onMutationResolved: ({ state }) => events.push(`mutationResolved:${state}`)
  });

  const result = await core.query({
    prompt: 'Hello monotonic core',
    effort: 0,
    fast: false,
    surface: 'chat',
    recordSubmission: async (state) => { events.push(`recordSubmission:${state}`); },
    onStageChange: (stage) => { events.push(`stage:${stage}`); }
  });

  assert.equal(result.meta.submissionStage, 'answer_qualified');
  assert.strictEqual(result.meta.pickerIntent.effort, 0);
  assert.strictEqual(result.meta.pickerIntent.fast, false);
  assert.equal(result.meta.pickerVerification.fast.status, 'composer_confirmed');
  const dispatchIdx = events.indexOf('stage:dispatch_possible');
  const clickIdx = events.indexOf('clickSend');
  assert.ok(dispatchIdx >= 0 && clickIdx > dispatchIdx, `dispatch_possible must precede clickSend: ${events.join(',')}`);
  assert.ok(events.includes('stage:submission_observed'));
  assert.ok(events.includes('stage:answer_identified'));
  assert.ok(events.includes('stage:answer_qualified'));
  assert.equal(events.at(-1), 'mutationResolved:idle');
});

for (const kind of ['query', 'send']) {
  test(`a fresh ${kind} binds the transcript when the provider assigns the conversation URL`, async () => {
    const assigned = 'https://chatgpt.com/c/new-conversation';
    const page = makeFakePage('https://chatgpt.com/');
    const events = [];
    const adapter = makeStubAdapter({
      entry: { detectPageState: async () => ({ url: await page.getUrl(), composerVisible: true }) },
      state: { clickSendHook: async () => {
        events.push('input');
        await page.navigate(assigned);
        return { acknowledged: true };
      } }
    });
    const core = new ProviderCore({
      page, adapter,
      onMutationStart: ({ documentUrl }) => events.push(documentUrl),
      onMutationResolved: ({ state }) => events.push(state)
    });
    const result = await core[kind]({ prompt: 'First turn', expectedProfileScopeId: 'profile-work' });
    assert.deepEqual(events, ['input', assigned, 'idle']);
    const identity = { provider: 'chatgpt', profileScopeId: 'profile-work', providerConversationId: 'new-conversation' };
    assert.deepEqual(core.lastSubmissionAttempt.scopedIdentity, identity);
    if (kind === 'query') assert.deepEqual(result.meta.scopedIdentity, identity);
  });
}

test('failure, stop, and timeout preserve monotonic submission stage and block blind retry after dispatch_possible', async () => {
  // 1. Failure persisting dispatch_possible aborts BEFORE clickSend (stays not_submitted).
  const adapterNoSend = makeStubAdapter();
  const coreNoSend = new ProviderCore({ page: makeFakePage(), adapter: adapterNoSend });
  await assert.rejects(
    () => coreNoSend.query({
      prompt: 'Must not click if persistence fails',
      recordSubmission: async () => { throw new Error('disk_full'); }
    }),
    (err) => err.message === 'submission_not_recorded' && err.submissionStage === 'not_submitted'
  );
  assert.equal(adapterNoSend._state.sendClicked, false);
  assert.equal(verifyRetryAllowed(coreNoSend.lastSubmissionAttempt), true);

  // 2. Stop/error right during clickSend (after dispatch_possible) NEVER reverts to not_submitted.
  const mutationOutcomes = [];
  const adapterMidDispatch = makeStubAdapter({
    state: {
      clickSendHook: async () => { throw new Error('renderer_navigated_mid_click'); }
    }
  });
  const coreMidDispatch = new ProviderCore({
    page: makeFakePage(),
    adapter: adapterMidDispatch,
    onMutationResolved: ({ state }) => mutationOutcomes.push(state)
  });
  await assert.rejects(
    () => coreMidDispatch.query({ prompt: 'Navigate mid send' }),
    (err) => err.submissionStage === 'dispatch_possible' && err.failureSubmission === 'unknown'
  );
  assert.deepEqual(mutationOutcomes, ['submission_uncertain']);
  assert.throws(() => verifyRetryAllowed(coreMidDispatch.lastSubmissionAttempt), /retry_submission_uncertain/);

  // 3. Stop during wait after answer_identified preserves answer_identified monotonically.
  let coreDuringWait;
  const adapterStopWait = makeStubAdapter({
    state: {
      qualifyHook: async () => {
        await coreDuringWait.requestStop({ reason: 'user_stop' });
        return { qualified: false };
      }
    }
  });
  coreDuringWait = new ProviderCore({ page: makeFakePage(), adapter: adapterStopWait });
  await assert.rejects(
    () => coreDuringWait.query({ prompt: 'Stop after turn identified', timeoutMs: 200 }),
    (err) => err.message === 'query_aborted' && err.submissionStage === 'answer_identified'
  );
  assert.throws(() => verifyRetryAllowed(coreDuringWait.lastSubmissionAttempt), /retry_submission_uncertain/);
});

test('late completion from a quarantined or timed-out attempt cannot advance a subsequent run', async () => {
  let releaseFirstPoll;
  const firstPollEntered = new Promise((resolve) => {
    // resolved when poll 1 begins
    releaseFirstPoll = { enter: resolve };
  });
  const releaseGate = new Promise((resolve) => { releaseFirstPoll.release = resolve; });

  let runNumber = 0;
  const adapter = makeStubAdapter({
    state: {
      pollHook: async (_ctx, _baseline, polls) => {
        if (runNumber === 1 && polls === 1) {
          releaseFirstPoll.enter();
          await releaseGate;
        }
        return { generating: false, stopVisible: false, assistantTurnId: `a-${runNumber}`, text: `Answer ${runNumber}` };
      }
    }
  });
  const core = new ProviderCore({ page: makeFakePage(), adapter });

  runNumber = 1;
  const firstPromise = core.query({ prompt: 'First attempt', timeoutMs: 500 });
  await firstPollEntered;

  // Quarantine invalidates attempt 1's activeAttemptId.
  core.quarantine('host_timeout');
  releaseFirstPoll.release();

  await assert.rejects(() => firstPromise, /stale_attempt_ignored/);

  // After clearing quarantine, run 2 succeeds cleanly with its own attemptId.
  core.clearQuarantine();
  runNumber = 2;
  const second = await core.query({ prompt: 'Second attempt', timeoutMs: 500 });
  assert.equal(second.meta.submissionStage, 'answer_qualified');
  assert.equal(second.meta.answerProof.providerMessageId, 'a-2');
});

for (const kind of ['query', 'send']) {
  test('a failed ' + kind + ' resolution records uncertainty without sending again', async (t) => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mutation-write-'));
    t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
    const disk = createPrivateFileSystem();
    let failNextWrite = false;
    const store = createTranscriptStore({
      stateDir,
      blobs: createPrivateLibraryBlobStore({ stateDir }),
      fileSystem: {
        ...disk,
        async replaceFile(target, bytes, options) {
          if (failNextWrite && target === store.generationsPath) {
            failNextWrite = false;
            throw Object.assign(new Error('failed before replacement'), { code: 'private_replace_not_applied' });
          }
          return await disk.replaceFile(target, bytes, options);
        }
      }
    });
    await store.load();
    let sends = 0;
    const adapter = makeStubAdapter({
      state: { clickSendHook: async () => {
        sends++;
        failNextWrite = true;
        return { acknowledged: true };
      } }
    });
    const core = new ProviderCore({
      adapter, page: makeFakePage(),
      onMutationStart: ({ identity }) => store.recordMutationStart(identity),
      onMutationResolved: ({ identity, state }) => store.resolveMutationState(identity, state)
    });
    await assert.rejects(core[kind]({ prompt: 'One send' }), (error) =>
      error.code === 'transcript_store_io' && error.failureSubmission === 'submitted'
    );
    assert.equal(failNextWrite, false);
    assert.equal(sends, 1);
    const state = await store.getGenerationState(core.lastSubmissionAttempt.scopedIdentity);
    assert.equal(state.mutationState, 'submission_uncertain');
    assert.equal(state.mutationGeneration, 1);
  });
}

test('the last unsettled tab operation keeps the tab unavailable, regardless of settlement order', async () => {
  const core = new ProviderCore({ page: makeFakePage(), adapter: makeStubAdapter() });
  const older = Promise.withResolvers();
  const newer = Promise.withResolvers();
  core.quarantineExclusiveUntil(older.promise);
  core.quarantineExclusiveUntil(newer.promise);
  newer.resolve();
  await newer.promise;
  await assert.rejects(core.runExclusive(() => assert.fail('overlap')), { code: 'tab_quarantined' });
  older.reject(new Error('late navigation failure'));
  await assert.rejects(older.promise, /late navigation failure/);
  assert.equal(await core.runExclusive(() => 'settled'), 'settled');
});

test('a query arriving during another query cannot replace its attempt', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const adapter = makeStubAdapter({ state: {
    async clickSendHook(ctx) {
      calls.push(ctx.attemptId);
      entered.resolve();
      await release.promise;
      return { acknowledged: true };
    }
  } });
  const core = new ProviderCore({ page: makeFakePage(), adapter });
  const first = core.query({ prompt: 'first' });
  await entered.promise;
  const next = core.query({ prompt: 'next' });
  await new Promise((resolve) => setImmediate(resolve));
  const activeCalls = calls.length;
  release.resolve();
  const results = await Promise.all([first, next]);
  assert.equal(activeCalls, 1);
  assert.deepEqual(calls, results.map(({ meta }) => meta.attemptId));
  assert.notEqual(calls[0], calls[1]);
});

test('missing optional capabilities fail closed with typed unsupported errors', async () => {
  const core = new ProviderCore({
    page: makeFakePage('https://www.kimi.ai/chat/d5119f544a4282b90a070001'),
    adapter: makeStubAdapter({ id: 'kimi', name: 'Kimi', capabilities: {} })
  });

  await assert.rejects(
    () => core.query({ prompt: 'Draw a cat', imageGeneration: true, imageOutDir: '/tmp/out' }),
    /image_generation_unsupported/
  );
  await assert.rejects(
    () => core.query({ prompt: 'Deep research', research: true }),
    /research_requires_chatgpt/
  );
  await assert.rejects(
    () => core.query({ prompt: 'Dot msg', recipient: { kind: 'dot' } }),
    /recipient_conflict/
  );
  await assert.rejects(
    () => core.downloadConversationArtifacts({ artifactKeys: [] }),
    /conversation_artifacts_unsupported/
  );
});

test('compareStagedPrompt, matchAttachments, promptDeliveryFor, normalizeToolUse, and readAttachments invariants', async () => {
  assert.equal(compareStagedPrompt('a\nb', 'a\n\nb', { usesValue: true })?.firstDifference.line, 2);
  const diff = compareStagedPrompt('alpha\nbeta\ngamma', 'alpha\ngamma');
  assert.equal(diff.firstDifference.line, 2);
  assert.equal(diff.firstDifference.expected.startsWith('beta'), true);

  const expected = [{ name: 'brief.pdf' }, { name: 'a-very-long-client-profile.docx' }];
  assert.equal(matchAttachments(expected, { items: [{ text: 'brief.pdf 12KB' }, { text: 'a-very-long-client-profile.docx' }] }).done, true);
  assert.deepEqual(
    matchAttachments([{ name: 'probe-brief.pdf' }, { name: 'probe-notes.docx' }], { items: [{ text: 'probe-brief PDF 622 Bytes' }, { text: 'DOCX probe-notes' }] }).report.map((item) => item.matchedBy),
    ['stem-and-extension', 'stem-and-extension']
  );
  assert.equal(matchAttachments(expected, { items: [{ text: 'brief.pdf' }, { text: 'a-very-lon….docx' }] }).done, false);
  assert.equal(matchAttachments([{ name: 'case-brief.pdf' }, { name: 'case-brief.docx' }], { items: [{ text: 'case-brief DOCX' }] }).done, false);
  assert.equal(matchAttachments([{ name: 'report.pdf' }], { items: [{ text: 'q3-report.pdf' }] }).done, false);
  assert.equal(
    matchAttachments([{ name: 'doc_02_bank_statement.pdf' }], { items: [{ text: 'doc_02_ban..._statement pdf' }] }).report[0].matchedBy,
    'shortened-name'
  );
  assert.equal(
    matchAttachments([{ name: 'doc_02_bank_statement.docx' }], { items: [{ text: 'PDF doc_02_ban..._statement' }] }).report[0].matchedBy,
    null
  );

  assert.deepEqual(promptDeliveryFor('a', null), { checked: false });
  const delivery = promptDeliveryFor('First line\nSecond line\nThird', 'First line Third');
  assert.equal(delivery.complete, false);
  assert.equal(delivery.firstMissingLineNumber, 2);
  assert.deepEqual(delivery.missingLines, ['Second line']);

  assert.deepEqual(normalizeToolUse({ state: 'none' }), { state: 'none', reason: null, steps: [] });
  assert.deepEqual(normalizeToolUse({ state: 'unread', reason: 'expander_missing' }), { state: 'unread', reason: 'expander_missing', steps: null });
  assert.deepEqual(normalizeToolUse({ state: 'shown', steps: [] }), { state: 'unread', reason: 'tool_use_shown_without_steps', steps: null });
  const shown = normalizeToolUse({ state: 'shown', steps: [{ tool: 'web_search', kind: 'search', title: ' Found 2 web pages ', count: 2, pages: [{ url: 'https://a.example/', title: 'A' }, { url: '' }] }] });
  assert.deepEqual(toolUseCounts(shown), { state: 'shown', reason: null, stepCount: 1, searchCount: 1, pageCount: 1 });

  // Nested chip counts once, and truncated tile reads full filename from Remove button aria-label.
  const nestedChip = el('div', {
    matches: ['[data-test-id="attachment-tile"]'],
    children: [
      el('span', { matches: ['[data-test-id="attachment-tile"]'], text: 'TXT' }),
      el('button', {
        matches: ['button[aria-label^="Remove "], button[aria-label^="remove "]'],
        attrs: { 'aria-label': 'Remove agentify-live-probe-note.txt' },
        text: 'close'
      }),
      el('span', { text: 'agentify…be-note.txt' })
    ]
  });
  const doc = createDocument({ body: [nestedChip] });
  const read = await runInDocument(pageScript(readAttachments, {
    attachmentItem: ['[data-test-id="attachment-tile"]'],
    attachmentPending: [],
    attachmentError: []
  }), doc);
  assert.equal(read.items.length, 1);
  assert.equal(matchAttachments([{ name: 'agentify-live-probe-note.txt' }], read).done, true);

  assert.throws(
    () => parseProviderProfile({ schemaVersion: 1, vendorId: 'gemini', contractVersion: '1', anchors: [], capabilities: [] }, { vendorId: 'gemini', requiredAnchorIds: ['composer'] }),
    /provider_profile_invalid/
  );
});

test('multiline Shift+Enter early send triggers onMutationStart once before dispatch and resolves submission_uncertain', async () => {
  const events = [];
  const state = {
    visibilityState: 'visible',
    composerText: '',
    userTurns: ['Existing user turn']
  };
  const page = createFakePage({
    state,
    url: 'https://chatgpt.com/c/6941a0b1-cccc-4222-8333-444455556666',
    render: () => [
      ...state.userTurns.map((text) => el('div', {
        attrs: { 'data-message-author-role': 'user' },
        matches: ['[data-message-author-role="user"]'],
        text
      })),
      el('div', {
        attrs: { contenteditable: 'true' },
        matches: ['#prompt-textarea'],
        text: state.composerText,
        rect: { x: 100, y: 600, w: 400, h: 40 }
      })
    ]
  });
  const baseSendKey = page.sendKey.bind(page);
  page.sendKey = async (key, opts) => {
    if (key === 'Enter' && opts?.modifiers?.includes('shift')) {
      events.push('shift+Enter');
      // Simulate an app that submits the prompt on Shift+Enter instead of inserting a newline.
      state.userTurns.push(state.composerText);
      state.composerText = '';
      return;
    }
    return await baseSendKey(key, opts);
  };

  const baseAdapter = makeStubAdapter({
    composer: {
      readLastUserText: async () => state.userTurns.at(-1) || ''
    }
  });
  // Omit custom stagePrompt so ProviderCore's built-in Shift+Enter staging path executes.
  delete baseAdapter.composer.stagePrompt;
  baseAdapter.selectors = {
    composer: ['#prompt-textarea'],
    userTurn: ['[data-message-author-role="user"]'],
    assistantTurn: ['[data-message-author-role="assistant"]'],
    stop: ['button[aria-label="Stop"]']
  };

  const core = new ProviderCore({
    page,
    adapter: baseAdapter,
    onMutationStart: () => events.push('mutationStart'),
    onMutationResolved: ({ state: resolved }) => events.push(`mutationResolved:${resolved}`)
  });

  await assert.rejects(
    () => core.query({ prompt: 'First line\nSecond line' }),
    (err) => (
      err?.message === 'prompt_sent_early' &&
      err?.submissionStage === 'submission_observed' &&
      err?.failureSubmission === 'submitted'
    )
  );

  const mutationStarts = events.filter((event) => event === 'mutationStart');
  assert.equal(mutationStarts.length, 1, `expected exactly one onMutationStart, saw ${events.join(',')}`);
  assert.ok(
    events.indexOf('mutationStart') < events.indexOf('shift+Enter'),
    `onMutationStart must precede Shift+Enter dispatch: ${events.join(',')}`
  );
  assert.equal(events.at(-1), 'mutationResolved:submission_uncertain');
  assert.equal(baseAdapter._state.sendClicked, false);
});

test('unacknowledged send resolves submission_uncertain and pre-send picker refusal skips mutation callbacks', async () => {
  // 1. Unacknowledged send() resolves mutationState to submission_uncertain (never idle).
  const sendEvents = [];
  const unackedAdapter = makeStubAdapter({
    state: {
      clickSendHook: async () => ({ acknowledged: false, observedBy: null })
    }
  });
  const unackedCore = new ProviderCore({
    page: makeFakePage(),
    adapter: unackedAdapter,
    onMutationStart: () => sendEvents.push('mutationStart'),
    onMutationResolved: ({ state }) => sendEvents.push(`mutationResolved:${state}`)
  });
  const sendResult = await unackedCore.send({ text: 'Follow up without receipt' });
  assert.equal(sendResult.sendReceipt.acknowledged, false);
  assert.deepEqual(sendEvents, ['mutationStart', 'mutationResolved:submission_uncertain']);

  // 2. Pre-send picker refusal leaves submission at not_submitted and skips mutation callbacks.
  const pickerEvents = [];
  const refusingAdapter = makeStubAdapter({
    picker: {
      applySelection: async () => {
        const err = new Error('picker_confirmation_failed');
        err.code = 'picker_confirmation_failed';
        throw err;
      }
    }
  });
  const refusingCore = new ProviderCore({
    page: makeFakePage(),
    adapter: refusingAdapter,
    onMutationStart: () => pickerEvents.push('mutationStart'),
    onMutationResolved: ({ state }) => pickerEvents.push(`mutationResolved:${state}`)
  });
  await assert.rejects(
    () => refusingCore.query({ prompt: 'Must fail before dispatch', modelIntent: 'Missing Model' }),
    (err) => err?.message === 'picker_confirmation_failed' && err?.submissionStage === 'not_submitted'
  );
  assert.deepEqual(pickerEvents, []);
});

test('ProviderCore.navigate quarantines the tab on timeout until the underlying navigation settles', async () => {
  let resolveNav = null;
  let rejectNav = null;
  let mode = 'hang-resolve';
  let currentUrl = 'https://chatgpt.com/';
  const page = {
    ...makeFakePage(currentUrl),
    getUrl: async () => currentUrl,
    navigate: (url) => {
      if (mode === 'hang-resolve') {
        return new Promise((resolve) => {
          resolveNav = () => {
            currentUrl = url;
            resolve();
          };
        });
      }
      if (mode === 'hang-reject') {
        return new Promise((_resolve, reject) => {
          rejectNav = (err) => reject(err);
        });
      }
      currentUrl = url;
      return Promise.resolve();
    }
  };
  const core = new ProviderCore({
    page,
    adapter: makeStubAdapter(),
    timings: { navigationMs: 25, pollMs: 5, uiCheckMs: 50 }
  });

  await assert.rejects(
    () => core.navigate('https://chatgpt.com/c/11111111-2222-3333-4444-555555555555'),
    (err) => err?.code === 'timeout_waiting_for_navigation'
  );
  assert.equal(core.isQuarantined(), true);
  assert.equal(core.quarantineReason, 'timeout_waiting_for_navigation');

  await assert.rejects(() => core.navigate('https://chatgpt.com/'), { code: 'tab_quarantined' });
  await assert.rejects(() => core.send({ text: 'blocked while navigating' }), { code: 'tab_quarantined' });
  await assert.rejects(() => core.query({ prompt: 'blocked while navigating' }), { code: 'tab_quarantined' });
  await assert.rejects(() => core.listProviderOptions(), { code: 'tab_quarantined' });

  // Settling the hung navigation clears the timeout quarantine automatically.
  resolveNav();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(core.isQuarantined(), false);
  assert.equal(core.quarantineReason, null);

  mode = 'ok';
  await core.navigate('https://chatgpt.com/');
  assert.equal(await core.getUrl(), 'https://chatgpt.com/');

  // A late rejection from a timed-out navigation also clears quarantine cleanly.
  mode = 'hang-reject';
  await assert.rejects(
    () => core.navigate('https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
    { code: 'timeout_waiting_for_navigation' }
  );
  assert.equal(core.isQuarantined(), true);
  rejectNav(new Error('late_navigation_failure'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(core.isQuarantined(), false);

  // Settling an older timed-out navigation does not clear a newer quarantine.
  mode = 'hang-resolve';
  await assert.rejects(
    () => core.navigate('https://chatgpt.com/c/99999999-8888-7777-6666-555555555555'),
    { code: 'timeout_waiting_for_navigation' }
  );
  core.quarantine('manual_hold');
  resolveNav();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(core.isQuarantined(), true);
  assert.equal(core.quarantineReason, 'manual_hold');
});

test('shared adapter context exposes waitFor and stagePrompt, plus selectorsFromProfile and redactStrings', async () => {
  // 1. waitFor polls until accepted and respects stoppable: false during cleanup.
  let reads = 0;
  let stopped = false;
  const ctxStub = {
    timings: { menuMs: 100, pollMs: 5 },
    throwIfStopRequested: () => {
      if (stopped) {
        const err = new Error('query_aborted');
        err.code = 'query_aborted';
        throw err;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  const settled = await waitFor(ctxStub, async () => ++reads, (n) => n >= 3, { timeoutMs: 200 });
  assert.equal(settled, 3);

  stopped = true;
  reads = 0;
  await assert.rejects(
    () => waitFor(ctxStub, async () => ++reads, (n) => n >= 2, { timeoutMs: 200 }),
    { code: 'query_aborted' }
  );
  reads = 0;
  const cleanupRead = await waitFor(ctxStub, async () => ++reads, (n) => n >= 2, { timeoutMs: 200, stoppable: false });
  assert.equal(cleanupRead, 2);

  // 2. Adapter stagePrompt delegates to ctx.core.stagePrompt and trims trailing duplicate chars.
  const pageState = {
    composerText: '',
    selectAll: false,
    dropText: (text) => `${text}${text.at(-1)}`
  };
  const fakePage = createFakePage({
    state: pageState,
    url: 'https://chatgpt.com/c/6941a0b1-aaaa-4222-8333-444455556666',
    render: (st) => [
      el('div', {
        matches: ['#prompt-textarea'],
        text: st.composerText,
        rect: { x: 10, y: 10, w: 200, h: 40 }
      })
    ]
  });
  let sawWaitFor = false;
  const adapter = makeStubAdapter({
    composer: {
      stagePrompt: async (ctx, args) => {
        sawWaitFor = typeof ctx.waitFor === 'function';
        return await ctx.core.stagePrompt(ctx, args);
      }
    }
  });
  adapter.selectors = { composer: ['#prompt-textarea'], userTurn: ['[data-role="user"]'], assistantTurn: ['[data-role="assistant"]'] };
  const core = new ProviderCore({ page: fakePage, adapter, timings: { pollMs: 5, uiCheckMs: 50 } });
  const result = await core.send({ text: 'hello world' });
  assert.equal(sawWaitFor, true);
  assert.equal(pageState.composerText, 'hello world');
  assert.equal(result.typing.trimmedTrailingChars, 1);

  // 3. selectorsFromProfile maps aliases, camelCase keys, overrides, and stub anchorIds fallback.
  const parsed = parseProviderProfile({
    schemaVersion: 1,
    vendorId: 'example',
    contractVersion: '2026-12-01',
    anchors: [
      { id: 'composer', branches: [{ id: 'composer-main', kind: 'canonical', source: 'live-page', selector: '.composer' }] },
      { id: 'signed-out-marker', branches: [{ id: 'login-main', kind: 'canonical', source: 'live-page', selector: '.login' }] },
      { id: 'send-button', branches: [{ id: 'send-main', kind: 'canonical', source: 'live-page', selector: '.send' }] },
      { id: 'stop-button', branches: [{ id: 'stop-main', kind: 'canonical', source: 'live-page', selector: '.stop' }] },
      { id: 'idle-signal', branches: [{ id: 'idle-main', kind: 'canonical', source: 'live-page', selector: '.idle' }] },
      { id: 'blocking-notice', branches: [{ id: 'notice-main', kind: 'canonical', source: 'live-page', selector: '.notice' }] },
      { id: 'mode-trigger', branches: [{ id: 'mode-main', kind: 'canonical', source: 'live-page', selector: '.mode' }] }
    ]
  }, { vendorId: 'example', requiredAnchorIds: ['composer'] });
  const mapped = selectorsFromProfile(parsed, { sendDisabled: ['.send[disabled]', '.stop'] });
  assert.deepEqual(mapped.composer, ['.composer']);
  assert.deepEqual(mapped.signedOut, ['.login']);
  assert.deepEqual(mapped.send, ['.send']);
  assert.deepEqual(mapped.stop, ['.stop']);
  assert.deepEqual(mapped.idle, ['.idle']);
  assert.deepEqual(mapped.notice, ['.notice']);
  assert.deepEqual(mapped.modeTrigger, ['.mode']);
  assert.deepEqual(mapped.sendDisabled, ['.send[disabled]', '.stop']);

  const stubMapped = selectorsFromProfile(
    { selectorsFor: (id) => [`[data-anchor="${id}"]`] },
    {},
    { anchorIds: ['send-button', 'mode-trigger'] }
  );
  assert.deepEqual(stubMapped, {
    send: ['[data-anchor="send-button"]'],
    modeTrigger: ['[data-anchor="mode-trigger"]']
  });

  // 4. redactStrings walks nested objects and arrays without disturbing primitives.
  const dirty = {
    url: 'https://files.oaiusercontent.com/file-1?sig=abcdef123456',
    nested: [{ note: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.body', count: 2, ok: true, empty: null }]
  };
  const sanitized = redactStrings(dirty);
  assert.equal(sanitized.url, '[provider-file]');
  assert.equal(sanitized.nested[0].note, 'Authorization: [provider-file]');
  assert.equal(sanitized.nested[0].count, 2);
  assert.equal(sanitized.nested[0].ok, true);
  assert.equal(sanitized.nested[0].empty, null);

  const custom = redactStrings(dirty, redactForbiddenSecrets);
  assert.equal(custom.nested[0].note, 'Authorization: [redacted-secret]');
});
