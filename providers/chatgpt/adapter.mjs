import * as chatgptLocation from './location.mjs';
import {
  detectChallenge,
  ensureChat,
  prepareChatEntry
} from './entry.mjs';
import {
  applyModeIntent,
  applyModelIntent
} from './picker.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  discoverChatGptProviderOptions
} from './picker-v2.mjs';
import { normalizeChatGptModelIntent } from '../../chatgpt-mode-intent.mjs';
import {
  attachFiles,
  clickSend,
  readPromptDelivery,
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
  const getPage = (ctx) => chatPage || ctx?.chatPage || null;
  const getRun = (ctx) => ctx?.stepRun || {
    requested: false,
    throwIfStopRequested: () => ctx?.throwIfStopRequested?.(),
    emitProgress: (patch) => ctx?.emitProgress?.(patch)
  };
  const getBlocked = (ctx) => ctx?.blockedState || {
    blocked: false,
    kind: null,
    onBlocked: null,
    onUnblocked: null
  };

  return Object.freeze({
    id: 'chatgpt',
    name: 'ChatGPT',
    defaultUrl: 'https://chatgpt.com/',
    location: chatgptLocation,
    entry: {
      detectPageState: async (ctx) => {
        const cp = getPage(ctx);
        if (cp) {
          const st = await detectChallenge(cp);
          return { ...st, composerVisible: Boolean(st?.composerVisible ?? st?.promptVisible) };
        }
        return {
          url: await ctx.page.getUrl(),
          readyState: 'complete',
          visibility: 'visible',
          composerVisible: true,
          userTurns: 0,
          assistantTurns: 0
        };
      },
      blockedUrls: Object.freeze([]),
      prepareEntry: async (ctx, { chatUrl, projectUrl, timeoutMs } = {}) => {
        const cp = getPage(ctx);
        if (cp && chatUrl) {
          return await prepareChatEntry(cp, getRun(ctx), getBlocked(ctx), { chatUrl, timeoutMs });
        }
        const target = chatUrl || projectUrl || chatgptLocation.freshChatUrl();
        const current = await ctx.page.getUrl().catch(() => '');
        if (current !== target) await ctx.core.navigate(target);
        return { chatUrl: target };
      },
      ensureSurface: async (ctx, { timeoutMs = 20_000 } = {}) => {
        const cp = getPage(ctx);
        if (cp) return await ensureChat(cp, getRun(ctx), { timeoutMs });
        return { active: true, surface: 'chat' };
      }
    },
    picker: {
      listOptions: async (ctx) => {
        const discovered = await discoverChatGptProviderOptions(ctx.page, { tabId: ctx.tabId || null });
        return discovered.snapshot;
      },
      applySelection: async (ctx, pickerIntent, { research = false } = {}) => {
        const cp = getPage(ctx);
        const hasTwoViewAxis = Boolean(
          pickerIntent &&
          (
            pickerIntent.effort !== null ||
            pickerIntent.surface !== null ||
            pickerIntent.fast !== null ||
            (pickerIntent.model && !normalizeChatGptModelIntent(pickerIntent.model, { fallback: null }))
          )
        );
        if (!cp || hasTwoViewAxis || research) {
          return await applyChatGptTwoViewPicker(ctx.page, {
            pickerIntent,
            research,
            tabId: ctx.tabId || null
          });
        }
        const run = getRun(ctx);
        const modeActivation = pickerIntent?.legacyModeIntent
          ? await applyModeIntent(cp, run, { modeIntent: pickerIntent.legacyModeIntent })
          : null;
        const modelActivation = pickerIntent?.model
          ? await applyModelIntent(cp, run, { modelIntent: pickerIntent.model })
          : null;
        return {
          confirmed: Boolean((!modeActivation || modeActivation.active) && (!modelActivation || modelActivation.active)),
          modeActivation,
          modelActivation,
          applied: pickerIntent
        };
      },
      readAfterAnswer: async (ctx, { requested, confirmedBeforeSend, answerProof, conversationUrl }) => {
        const cp = getPage(ctx);
        const providerMessageId = answerProof?.providerMessageId || null;
        if (!cp || !providerMessageId) return null;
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
        const cp = getPage(ctx);
        if (cp) return await attachFiles(cp, getRun(ctx), files);
        return [];
      },
      stagePrompt: async (ctx, { prompt }) => {
        const cp = getPage(ctx);
        if (cp) {
          await typePrompt(cp, getRun(ctx), prompt);
          return { attempts: 1 };
        }
        return { attempts: 1 };
      },
      clickSend: async (ctx) => {
        const cp = getPage(ctx);
        if (cp) {
          const { sendDebug, sendReceipt } = await clickSend(cp, getRun(ctx));
          return { acknowledged: Boolean(sendReceipt), sendDebug, sendReceipt };
        }
        return { acknowledged: true };
      },
      readLastUserText: async (ctx) => {
        const cp = getPage(ctx);
        if (!cp) return null;
        const delivery = await readPromptDelivery(cp, '');
        return delivery?.recordedText ?? null;
      }
    },
    wait: {
      readBaseline: async (ctx) => {
        const cp = getPage(ctx);
        if (cp) return await readLastAssistantState(cp);
        return { snapshot: { count: 0, lastText: '', providerMessageId: null } };
      },
      pollTurnState: async (ctx, baseline, { timeoutMs = 60_000, imageGeneration = false } = {}) => {
        const cp = getPage(ctx);
        if (cp) {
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
        }
        return { generating: false, stopVisible: false, assistantTurnId: 'assistant-turn' };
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
        const cp = getPage(ctx);
        if (options?.v2 || options?.preferBackend) {
          return await captureChatGptConversationV2(cp || ctx.page, options);
        }
        if (cp) return await captureConversation(cp, options);
        return { complete: true, turns: [] };
      },
      captureAnswer: async (_ctx, { waited } = {}) => ({
        markdown: waited?.state?.waited?.text || '',
        text: waited?.state?.waited?.text || '',
        meta: waited?.state?.waited?.meta || {}
      }),
      readPageText: async (ctx, options = {}) => {
        const cp = getPage(ctx);
        if (cp) return await readPageText(cp, options);
        return { text: '', truncated: false, totalChars: 0 };
      }
    },
    capabilities: {
      compatibility: {
        recordObservation: (obs) => controller?.recordCompatibilityObservation?.(obs)
      },
      responseMetadata: {
        readFromPage: readChatGptResponseMetadataFromPage,
        readAnswerMode: (ctx, opts) => readAnswerMode(getPage(ctx), getRun(ctx), opts)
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
