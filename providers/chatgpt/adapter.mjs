import { normalizeChatGptModeIntent } from '../../chatgpt-mode-intent.mjs';
import { isQualifiedCompletionEvidence } from '../../chatgpt-completion-evidence.mjs';
import { sleep } from './page.mjs';
import * as chatgptLocation from './location.mjs';
import {
  assertChatBeforeSend,
  detectChallenge,
  ensureChat,
  navigateToNewDocument
} from './entry.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  buildModeIntentProvenance,
  buildModelIntentProvenance,
  discoverChatGptProviderOptions,
  resolveLegacyAliases
} from './picker.mjs';
import {
  attachFiles,
  clickSend,
  readLastUserMessageText,
  typePrompt,
  typePromptAfterInlineResearchSelection
} from './send.mjs';
import {
  extractConversationUrl,
  readLastAssistantState,
  waitForAssistantStable
} from './wait.mjs';
import {
  captureChatGptConversationV2,
  captureConversation,
  readPageText
} from './capture.mjs';
import {
  captureChatGptBackendConversation,
  projectChatGptBackendPages
} from './backend-parser.mjs';
import {
  downloadChatGptConversationFiles,
  revalidateChatGptFileDescriptor
} from './artifacts.mjs';
import {
  modeIntentForResponseModeEvidence
} from './response-metadata.mjs';

function buildResearchMeta({ activated = false, error = null, tabId = null, conversationUrl = null, debug = null } = {}) {
  return {
    activation: {
      requested: true,
      activated: !!activated,
      error: error ? String(error) : null,
      tabId: tabId || null,
      conversationUrl: conversationUrl || null,
      debug: debug && typeof debug === 'object' ? safeClone(debug) : null
    }
  };
}

function safeClone(value) {
  return globalThis.structuredClone
    ? globalThis.structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

export function createChatGptAdapter({ chatPage = null } = {}) {
  const getPage = (ctx) => chatPage || ctx?.core?.chatPage || null;
  const requireChatPage = (ctx, method) => {
    const cp = getPage(ctx);
    if (!cp) {
      const err = new Error('provider_adapter_invalid');
      err.code = 'provider_adapter_invalid';
      err.data = { vendorId: 'chatgpt', reason: 'chatgpt_page_required', method };
      throw err;
    }
    return cp;
  };
  const getRun = (ctx) => ({
    get requested() { return ctx.core?.currentRun?.requested === true; },
    set preSendStopToken(value) { ctx.submission.preSendStopToken = value; },
    throwIfStopRequested: ctx.throwIfStopRequested,
    progress: ctx.emitProgress,
    recordDispatchPossible: ctx.submission?.recordDispatchPossible,
    recordSubmissionObserved: ctx.submission?.recordSubmissionObserved
  });

  return Object.freeze({
    id: 'chatgpt',
    name: 'ChatGPT',
    quarantineError: 'tab_busy',
    defaultUrl: 'https://chatgpt.com/',
    location: chatgptLocation,
    entry: {
      detectPageState: async (ctx) => {
        const cp = requireChatPage(ctx, 'entry.detectPageState');
        const st = await detectChallenge(cp);
        return { ...st, composerVisible: Boolean(st?.composerVisible ?? st?.promptVisible) };
      },
      blockedUrls: Object.freeze([]),
      prepareEntry: async (ctx, { chatUrl, projectUrl } = {}) => {
        const cp = requireChatPage(ctx, 'entry.prepareEntry');
        // HTTP may have entered a shared chat or project before taking the
        // baseline. Do not navigate away when no new target was supplied.
        const target = chatUrl || projectUrl;
        if (target && target !== ctx.entryUrl) await cp.navigate(target);
      },
      ensureSurface: async (ctx, { timeoutMs, ready } = {}) => {
        const cp = requireChatPage(ctx, 'entry.ensureSurface');
        return await ensureChat(cp, getRun(ctx), ctx.core, { timeoutMs, ready });
      }
    },
    picker: {
      listOptions: async (ctx) => {
        const discovered = await discoverChatGptProviderOptions(ctx.page, { tabId: ctx.tabId || null });
        return discovered.snapshot;
      },
      resolveLegacyAliases,
      applySelection: async (ctx, pickerIntent, { research = false, timeoutMs = 15_000 } = {}) => {
        const cp = requireChatPage(ctx, 'picker.applySelection');
        return await cp.runCompatibilityCapability(
          'mode-model',
          () => applyChatGptTwoViewPicker(ctx.page, { pickerIntent, research, tabId: ctx.tabId, timeoutMs }),
          {
            anchorId: 'chat-mode-button',
            resolveAnchorAfterOperation: true,
            postcondition: (result) => result?.confirmed === true,
            authoritativeTerminal: true
          }
        );
      },
      reportSelection: async (ctx, intent, confirmation) => {
        const modeIntentProvenance = buildModeIntentProvenance({
          confirmation, modeIntent: intent.legacyModeIntent
        });
        if (modeIntentProvenance) {
          await ctx.emitProgress({
            phase: 'mode_intent_confirmed',
            modeIntent: modeIntentProvenance.requestedIntent,
            modeIntentProvenance
          });
        }
        const modelIntentProvenance = buildModelIntentProvenance({
          confirmation, modelIntent: intent.model
        });
        if (modelIntentProvenance) {
          await ctx.emitProgress({
            phase: 'model_intent_confirmed',
            modelIntent: modelIntentProvenance.requestedIntent,
            modelIntentProvenance
          });
        }
      },
      readAfterAnswer: async (_ctx, { requested, confirmedBeforeSend, responseMeta }) => {
        const responseModeEvidence = responseMeta?.responseModeEvidence;
        if (!confirmedBeforeSend && !responseModeEvidence) return null;
        return buildChatGptPickerVerification({ requested, confirmedBeforeSend, responseModeEvidence });
      }
    },
    composer: {
      recordsDispatchPerGesture: true,
      finishSend,
      attachFiles: async (ctx, files) => {
        const cp = requireChatPage(ctx, 'composer.attachFiles');
        return await attachFiles(cp, getRun(ctx), files);
      },
      stagePrompt: async (ctx, { prompt }) => {
        const cp = requireChatPage(ctx, 'composer.stagePrompt');
        const type = ctx.research?.inlinePromptSelection ? typePromptAfterInlineResearchSelection : typePrompt;
        await type(cp, getRun(ctx), prompt);
        return { attempts: 1 };
      },
      clickSend: async (ctx) => {
        const cp = requireChatPage(ctx, 'composer.clickSend');
        const run = getRun(ctx);
        const { sendDebug, sendReceipt } = await clickSend(cp, run, {
          submitReadyTimeoutMs: ctx.core.submitReadyTimeoutMs,
          assertChatBeforeSend: () => assertChatBeforeSend(cp, run)
        });
        return {
          ...sendReceipt,
          acknowledged: true,
          ...(sendDebug.proUsageWarning ? { proUsageWarning: sendDebug.proUsageWarning } : {})
        };
      },
      readLastUserText: async (ctx) => {
        const cp = requireChatPage(ctx, 'composer.readLastUserText');
        return await readLastUserMessageText(cp);
      }
    },
    wait: {
      readBaseline: async (ctx) => {
        const cp = requireChatPage(ctx, 'wait.readBaseline');
        if (ctx.kind === 'send') return null;
        const preSendDeepResearchText = ctx.research
          ? await ctx.core.readDeepResearchText().catch(() => '')
          : '';
        const baseline = await readLastAssistantState(cp, { durableObservation: ctx.options.durableObservation });
        return { ...baseline, preSendDeepResearchText };
      },
      pollTurnState: async (ctx, baseline, { timeoutMs, imageGeneration } = {}) => {
        const cp = requireChatPage(ctx, 'wait.pollTurnState');
        const { durableObservation, reconcileGraceMs, recoveryTimeoutMs, backstopSlackMs } = ctx.options;
        const sendReceipt = ctx.submission.sendReceipt;
        const result = await waitForAssistantStable(cp, getRun(ctx), {
          timeoutMs,
          imageGeneration,
          durableObservation,
          reconcileGraceMs,
          recoveryTimeoutMs,
          backstopSlackMs,
          preSendCount: baseline.snapshot?.count || 0,
          preSendText: baseline.snapshot?.lastText || '',
          preSendPageText: baseline.snapshot?.pageText || '',
          preSendProviderMessageId: baseline.snapshot?.providerMessageId || null,
          preSendStopCount: sendReceipt?.initialStopCount || 0,
          sendReceipt,
          structuredAssistantBaseline: baseline.structuredAssistantBaseline,
          navigateToNewDocument: (url, deadline) => navigateToNewDocument(cp, url, deadline),
          ...(ctx.research ? {
            deepResearchObservation: true,
            preSendDeepResearchText: baseline.preSendDeepResearchText,
            readDeepResearchText: (options) => ctx.core.readDeepResearchText(options),
            minimumTimeoutMs: 60 * 60_000,
            minimumStableMs: 60_000,
            extraThinkingPattern: '\\bresearching\\b|\\bsearching(?: the web)?\\b|\\breading sources?\\b|\\bclarifying\\b|\\bgathering\\b'
          } : {})
        });
        return { result, terminalError: !isQualifiedCompletionEvidence(result.meta.completionEvidence) };
      },
      isNewAssistantTurn: ({ result }) => ({
        // The ChatGPT wait checks the prior message, replacements and recovery
        // before returning. Image and report evidence need no message id.
        isNew: isQualifiedCompletionEvidence(result.meta.completionEvidence),
        proof: { providerMessageId: result.meta.providerMessageId || null }
      }),
      qualifyCompletion: async ({ result }) => ({
        qualified: isQualifiedCompletionEvidence(result.meta.completionEvidence),
        evidence: result.meta.completionEvidence
      })
    },
    capture: {
      captureConversation: async (ctx, options = {}) => {
        if (options?.v2 || options?.preferBackend) {
          return await captureChatGptConversationV2(getPage(ctx) || ctx.page, options);
        }
        const cp = requireChatPage(ctx, 'capture.captureConversation');
        return await captureConversation(cp, options);
      },
      captureAnswer: async (ctx, { waited }) => {
        const { text, meta, ...output } = waited.state.result;
        const warning = ctx.submission.sendReceipt?.proUsageWarning;
        if (ctx.research) {
          const exported = await ctx.core.exportResearchReport({
            outDir: ctx.options.outDir, timeoutMs: 30_000, maxFiles: 8
          }).catch((error) => ({ state: { reason: String(error?.message || 'export_failed') } }));
          output.research = {
            files: exported?.files || [],
            exportedMarkdownPath: exported?.exportedMarkdownPath || null,
            exportState: exported?.state || null
          };
          output.researchMeta = ctx.research.meta;
        }
        return { text, output, meta: { ...meta, ...(warning ? { sendDebug: { proUsageWarning: warning } } : {}) } };
      },
      readPageText: async (ctx, options = {}) => {
        const cp = requireChatPage(ctx, 'capture.readPageText');
        return await readPageText(cp, options);
      }
    },
    capabilities: {
      compatibility: {
        recordObservation: (ctx, obs) => ctx.core.recordCompatibilityObservation(obs)
      },
      responseMetadata: { read: readResponseMetadata },
      imageGen: {
        download: (ctx, opts) => ctx.core.downloadLastAssistantImages(opts)
      },
      research: { enableMode: enableResearch },
      dot: {
        prepareEntry: (ctx, opts) => ctx.core.prepareDotEntry(opts),
        readMessages: (ctx, opts) => ctx.core.readDotMessages(opts),
        talk: (ctx, opts) => ctx.core.talkDot(opts)
      },
      backendTranscript: {
        capture: async (ctx, opts = {}) => await captureChatGptBackendConversation({
          page: ctx.page,
          conversationUrl: opts.conversationUrl || (await ctx.page.getUrl().catch(() => '')),
          ...opts
        }),
        projectPages: projectChatGptBackendPages
      },
      conversationArtifacts: {
        download: async (ctx, opts = {}) => {
          if (
            opts?.v2 ||
            (Array.isArray(opts?.artifactKeys) &&
              opts.artifactKeys.some((k) => String(k).startsWith('ca2_')) &&
              typeof opts.captureLiveState === 'function' &&
              typeof opts.triggerBrowserDownload === 'function')
          ) {
            return await downloadChatGptConversationFiles(opts);
          }
          return await ctx.core.downloadConversationArtifacts(opts);
        },
        downloadV2: downloadChatGptConversationFiles,
        revalidateDescriptor: revalidateChatGptFileDescriptor
      }
    }
  });
}

async function readResponseMetadata(ctx, { pickerIntent, captured, conversationUrl }) {
  const { providerMessageId } = captured.meta;
  const { imageGeneration } = ctx.options;
  const requestedMode = normalizeChatGptModeIntent(pickerIntent.legacyModeIntent, { fallback: null });
  let responseModeEvidence = null;
  let unverifiedReason = 'answer_message_id_missing';
  let modeReadFailures;
  if (ctx.vendorId === 'chatgpt' && !imageGeneration && providerMessageId) {
    const announce = () => ctx.emitProgress({ phase: 'verifying_response_mode' });
    await announce();
    ({ responseModeEvidence, unverifiedReason, modeReadFailures } = await ctx.core.readAnswerMode({
      conversationUrl, providerMessageId, onRepeat: announce
    }));
  }
  const modeUsed = modeIntentForResponseModeEvidence(responseModeEvidence);
  const degradedFrom = requestedMode && modeUsed && modeUsed !== requestedMode ? { modeIntent: requestedMode } : null;
  const modeVerification = ctx.vendorId === 'chatgpt' && !imageGeneration ? modeUsed ? 'observed' : 'unverified' : null;
  await ctx.emitProgress({
    phase: degradedFrom ? 'mode_intent_mismatch' : modeUsed ? 'response_mode_verified' : 'response_mode_unverified',
    modeUsed,
    degradedFrom
  });
  return {
    modeUsed,
    actualModeIntent: modeUsed,
    actualModeLabel: modeUsed === 'extended-pro' ? 'Pro' : modeUsed === 'thinking' ? 'Thinking' : modeUsed === 'instant' ? 'Instant' : null,
    actualModeSource: responseModeEvidence ? 'response_metadata' : null,
    modeVerification,
    modeVerificationReason: modeVerification === 'unverified' ? unverifiedReason : null,
    responseModeEvidence,
    degradedFrom,
    ...(modeReadFailures?.length ? { modeReadFailures } : {})
  };
}

async function enableResearch(ctx, { confirmedPicker }) {
  try {
    const activation = await ctx.core.activateResearchMode({ timeoutMs: 30_000, confirmedPicker });
    const meta = buildResearchMeta({ activated: true, conversationUrl: await ctx.core.getUrl().catch(() => null) });
    await ctx.emitProgress({ phase: 'activating_research_mode', researchMeta: meta });
    return { ...activation, meta };
  } catch (error) {
    if (error?.message === 'research_mode_activation_failed') {
      const meta = buildResearchMeta({
        error: error.data?.reason || 'research_mode_activation_failed',
        conversationUrl: await ctx.core.getUrl().catch(() => null),
        debug: {
          trigger: error.data?.trigger || null,
          state: error.data?.state || null,
          lastAction: error.data?.lastAction || null
        }
      });
      await ctx.emitProgress({ phase: 'activating_research_mode', researchMeta: meta });
    }
    throw error;
  }
}

async function finishSend(ctx, { stopAfterSend, timeoutMs }) {
  let initialTarget;
  try { initialTarget = chatgptLocation.parseChatGptEntryTarget(ctx.entryUrl); } catch {}
  let conversationUrl = null;
  if (initialTarget?.kind === 'shared-snapshot') {
    const start = Date.now();
    const limit = Math.min(Math.max(1_000, timeoutMs), 15_000);
    while (Date.now() - start < limit) {
      ctx.throwIfStopRequested();
      conversationUrl = extractConversationUrl(await ctx.core.getUrl().catch(() => ''));
      if (conversationUrl) {
        await ctx.emitProgress({ phase: 'conversation_materialized', conversationUrl });
        break;
      }
      await sleep(120);
    }
    if (!conversationUrl) {
      const error = new Error('shared_chat_materialization_failed');
      error.data = { sourceUrl: initialTarget.chatUrl };
      throw error;
    }
  }
  if (stopAfterSend) {
    const start = Date.now();
    while (Date.now() - start < 2500) {
      ctx.throwIfStopRequested();
      if (await ctx.core.clickVisibleStop()) break;
      await sleep(120);
    }
  }
  return conversationUrl ? { ok: true, conversationUrl } : { ok: true };
}

export const chatgptAdapter = createChatGptAdapter();
