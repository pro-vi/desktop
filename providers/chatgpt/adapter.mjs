import * as chatgptLocation from './location.mjs';
import {
  detectChallenge,
  ensureChat,
  prepareChatEntry
} from './entry.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  discoverChatGptProviderOptions,
  resolveLegacyAliases
} from './picker.mjs';
import {
  attachFiles,
  clickSend,
  readLastUserMessageText,
  typePrompt
} from './send.mjs';
import {
  readAnswerMode,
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
  readChatGptResponseMetadataFromPage
} from './response-metadata.mjs';

export function createChatGptAdapter({
  chatPage = null,
  controller = null
} = {}) {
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
  const getRun = (ctx) => ctx?.stepRun || {
    requested: false,
    throwIfStopRequested: () => ctx?.throwIfStopRequested?.(),
    progress: async (patch) => await ctx?.emitProgress?.(patch)
  };
  const getBlocked = (ctx) => ctx?.blockedState || {
    blocked: false,
    kind: null,
    onBlocked: ctx?.core?.onBlocked || null,
    onUnblocked: ctx?.core?.onUnblocked || null
  };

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
      prepareEntry: async (ctx, { chatUrl, projectUrl, timeoutMs } = {}) => {
        const cp = requireChatPage(ctx, 'entry.prepareEntry');
        if (chatUrl) {
          return await prepareChatEntry(cp, getRun(ctx), getBlocked(ctx), { chatUrl, timeoutMs });
        }
        const target = projectUrl || chatgptLocation.freshChatUrl();
        const current = await ctx.page.getUrl().catch(() => '');
        if (current !== target) await ctx.core.navigate(target);
        return { chatUrl: target };
      },
      ensureSurface: async (ctx, { timeoutMs = 20_000 } = {}) => {
        const cp = requireChatPage(ctx, 'entry.ensureSurface');
        return await ensureChat(cp, getRun(ctx), getBlocked(ctx), { timeoutMs });
      }
    },
    picker: {
      listOptions: async (ctx) => {
        const discovered = await discoverChatGptProviderOptions(ctx.page, { tabId: ctx.tabId || null });
        return discovered.snapshot;
      },
      resolveLegacyAliases,
      applySelection: async (ctx, pickerIntent, { research = false, timeoutMs = 15_000 } = {}) => {
        return await applyChatGptTwoViewPicker(ctx.page, {
          pickerIntent,
          research,
          tabId: ctx.tabId || null,
          timeoutMs
        });
      },
      readAfterAnswer: async (ctx, { requested, confirmedBeforeSend, answerProof, conversationUrl }) => {
        const cp = requireChatPage(ctx, 'picker.readAfterAnswer');
        const providerMessageId = answerProof?.providerMessageId || null;
        if (!providerMessageId) return null;
        const { responseModeEvidence } = await readAnswerMode(cp, getRun(ctx), {
          conversationUrl,
          providerMessageId
        });
        return buildChatGptPickerVerification({
          requested,
          confirmedBeforeSend,
          responseModeEvidence
        });
      }
    },
    composer: {
      attachFiles: async (ctx, files) => {
        const cp = requireChatPage(ctx, 'composer.attachFiles');
        return await attachFiles(cp, getRun(ctx), files);
      },
      stagePrompt: async (ctx, { prompt }) => {
        const cp = requireChatPage(ctx, 'composer.stagePrompt');
        await typePrompt(cp, getRun(ctx), prompt);
        return { attempts: 1 };
      },
      clickSend: async (ctx) => {
        const cp = requireChatPage(ctx, 'composer.clickSend');
        const { sendDebug, sendReceipt } = await clickSend(cp, getRun(ctx));
        return { acknowledged: Boolean(sendReceipt), sendDebug, sendReceipt };
      },
      readLastUserText: async (ctx) => {
        const cp = requireChatPage(ctx, 'composer.readLastUserText');
        return await readLastUserMessageText(cp);
      }
    },
    wait: {
      readBaseline: async (ctx) => {
        const cp = requireChatPage(ctx, 'wait.readBaseline');
        return await readLastAssistantState(cp);
      },
      pollTurnState: async (ctx, baseline, { timeoutMs = 60_000, imageGeneration = false } = {}) => {
        const cp = requireChatPage(ctx, 'wait.pollTurnState');
        const waited = await waitForAssistantStable(cp, getRun(ctx), {
          timeoutMs,
          preSendCount: baseline?.snapshot?.count || 0,
          preSendText: baseline?.snapshot?.lastText || '',
          preSendProviderMessageId: baseline?.snapshot?.providerMessageId || null,
          imageGeneration
        });
        return {
          generating: false,
          stopVisible: false,
          waited,
          assistantTurnId: waited?.meta?.providerMessageId || 'assistant-turn'
        };
      },
      isNewAssistantTurn: (state, baseline) => ({
        isNew: Boolean(state?.waited || (state?.assistantTurnId && state.assistantTurnId !== baseline?.snapshot?.providerMessageId)),
        turnId: state?.assistantTurnId || null,
        proof: { providerMessageId: state?.waited?.meta?.providerMessageId || state?.assistantTurnId || null }
      }),
      qualifyCompletion: async (state) => ({
        qualified: Boolean(state?.waited || state?.assistantTurnId),
        evidence: state?.waited?.meta?.completionEvidence || { kind: 'assistant-node' }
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
      captureAnswer: async (_ctx, { waited } = {}) => ({
        markdown: waited?.state?.waited?.text || '',
        text: waited?.state?.waited?.text || '',
        meta: waited?.state?.waited?.meta || {}
      }),
      readPageText: async (ctx, options = {}) => {
        const cp = requireChatPage(ctx, 'capture.readPageText');
        return await readPageText(cp, options);
      }
    },
    capabilities: {
      compatibility: {
        recordObservation: (obs) => controller?.recordCompatibilityObservation?.(obs)
      },
      responseMetadata: {
        readFromPage: readChatGptResponseMetadataFromPage,
        readAnswerMode: (ctx, opts) => readAnswerMode(requireChatPage(ctx, 'capabilities.responseMetadata.readAnswerMode'), getRun(ctx), opts)
      },
      research: {
        enableMode: async (_ctx, opts) => controller?.research?.(opts)
      },
      dot: {
        prepareEntry: (opts) => controller?.prepareDotEntry?.(opts),
        readMessages: (opts) => controller?.readDotMessages?.(opts),
        talk: (opts) => controller?.talkDot?.(opts)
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
        download: async (_ctx, opts = {}) => {
          if (
            opts?.v2 ||
            (Array.isArray(opts?.artifactKeys) &&
              opts.artifactKeys.some((k) => String(k).startsWith('ca2_')) &&
              typeof opts.captureLiveState === 'function' &&
              typeof opts.triggerBrowserDownload === 'function')
          ) {
            return await downloadChatGptConversationFiles(opts);
          }
          return await controller?.downloadConversationArtifacts?.(opts);
        },
        downloadV2: downloadChatGptConversationFiles,
        revalidateDescriptor: revalidateChatGptFileDescriptor
      }
    }
  });
}

export const chatgptAdapter = createChatGptAdapter();
