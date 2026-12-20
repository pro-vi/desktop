import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseCompletionEvidence } from '../chatgpt-completion-evidence.mjs';
import { assertArtifactFileReady, ensureRunArtifactsDir, registerArtifact } from '../artifact-store.mjs';
import { assertWithin } from '../orchestrator/security.mjs';
import { atomicWriteFile, atomicWriteJson } from '../fs-utils.mjs';
import { normalizeToolUse, toolUseCounts } from '../provider-core.mjs';
import { PROVIDER_DESCRIPTORS } from '../providers/descriptors.mjs';
import { trimPreview } from '../run-lifecycle.mjs';
import { positiveIntOr, trimOrNull } from './request-fields.mjs';
import { assertNoModeDowngrade, modeFieldsFromUsage, queryUsageForResult } from './answer-mode.mjs';

// Saves a run's answer files, images, artifacts and completion receipt.

function responseMarkdownContent(text) {
  const body = String(text || '');
  return body.endsWith('\n') ? body : `${body}\n`;
}

// The controller's completion evidence decides which captures may become
// artifacts and receipts. Each flow accepts only the sources that name a final
// surface it understands; a bare nonempty result text qualifies for nothing.
const COMPLETION_EVIDENCE_ALLOWED = Object.freeze({
  query: new Set(['assistant-node', 'image-output', 'structured-recovery']),
  // A research run may also finish through the structured-recovery tail: the
  // controller qualified the recovered final assistant turn, so the recovered
  // report is final output, not a planning surface.
  research: new Set(['deep-research-report', 'structured-recovery'])
});

function completionEvidenceForResult(result, flowKind, recipient = undefined) {
  const allowed = COMPLETION_EVIDENCE_ALLOWED[flowKind];
  const evidence = parseCompletionEvidence(result?.meta?.completionEvidence);
  if (!allowed || !evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  if (recipient?.kind === 'dot') return null;
  return allowed.has(evidence.source) ? evidence : null;
}

async function writeResearchResponseFile({ outDir, text }) {
  await fs.mkdir(outDir, { recursive: true });
  const responsePath = path.join(outDir, 'response.md');
  await atomicWriteFile(responsePath, responseMarkdownContent(text), { mode: 0o600 });
  return responsePath;
}

async function writeQueryResponseFile({ outDir, text }) {
  await fs.mkdir(outDir, { recursive: true });
  const responsePath = path.join(outDir, 'assistant_response.md');
  await atomicWriteFile(responsePath, responseMarkdownContent(text), { mode: 0o600 });
  return responsePath;
}

// A non-ChatGPT provider answer keeps its plain text and structured sources
// beside the Markdown answer, so a caller can grade either without re-parsing Markdown.
async function writeProviderAnswerFiles({ outDir, meta }) {
  const sources = Array.isArray(meta?.sources) ? meta.sources : [];
  const toolUse = normalizeToolUse(meta?.toolUse);
  const responseTextPath = path.join(outDir, 'assistant_response.txt');
  const sourcesPath = path.join(outDir, 'sources.json');
  const toolUsePath = path.join(outDir, 'tool_use.json');
  await atomicWriteFile(responseTextPath, responseMarkdownContent(meta?.plainText || ''), { mode: 0o600 });
  await atomicWriteJson(sourcesPath, { sources }, { mode: 0o600 });
  await atomicWriteJson(toolUsePath, toolUse, { mode: 0o600 });
  return {
    answerSettings: meta?.answerSettings || null,
    modeApplied: meta?.modeApplied || null,
    freshChatUrl: meta?.freshChatUrl || null,
    responseTextPath,
    sourcesPath,
    sourceCount: sources.length,
    attachments: Array.isArray(meta?.attachments) ? meta.attachments : [],
    attachmentDelivery: meta?.attachmentDelivery || null,
    toolUsePath,
    toolUseCounts: toolUseCounts(toolUse),
    // What the engine did to the page beyond typing and sending, so a reader
    // of the record can see it without the result.
    typingAttempts: meta?.sendDebug?.typingAttempts ?? null,
    trimmedTrailingChars: meta?.sendDebug?.trimmedTrailingChars ?? 0,
    draftAttachmentsRemoved: Array.isArray(meta?.draftAttachmentsRemoved) ? meta.draftAttachmentsRemoved : [],
    captureNotes: meta?.captureNotes || null,
    pageNotices: Array.isArray(meta?.pageNotices) ? meta.pageNotices : []
  };
}

export async function collectRegisteredArtifacts({
  stateDir,
  tabId,
  tabKey = null,
  vendorId = null,
  runId = null,
  outDir,
  candidates = []
}) {
  const realOutDir = await fs.realpath(outDir);
  const prepared = [];
  for (const item of Array.isArray(candidates) ? candidates : []) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = String(item.filePath || '').trim();
    if (!rawPath) {
      const err = new Error('artifact_save_failed');
      err.data = { reason: 'missing_artifact_path', kind: item?.kind || null };
      throw err;
    }
    let ready = null;
    try {
      ready = await assertArtifactFileReady(rawPath);
    } catch (error) {
      const err = new Error('artifact_save_failed');
      err.data = { reason: String(error?.message || 'artifact_invalid'), kind: item?.kind || null, filePath: path.resolve(rawPath) };
      throw err;
    }
    try {
      assertWithin({ filePath: ready.realFilePath || ready.filePath, allowedRoots: [realOutDir] });
    } catch (error) {
      if (String(error?.message || '') === 'path_not_allowed') {
        const err = new Error('artifact_save_failed');
        err.data = { reason: 'artifact_outside_output_dir', kind: item?.kind || null, filePath: ready.filePath, outDir };
        throw err;
      }
      throw error;
    }
    prepared.push({
      ...item,
      readyFilePath: ready.filePath
    });
  }
  const saved = [];
  for (const item of prepared) {
    const record = await registerArtifact({
      stateDir,
      tabId,
      tabKey,
      vendorId,
      kind: item.kind || 'file',
      filePath: item.readyFilePath,
      originalName: item.originalName || null,
      mime: item.mime || null,
      source: item.source || null,
      meta: {
        ...(item.meta && typeof item.meta === 'object' ? item.meta : {}),
        runId: runId || null
      }
    });
    saved.push(record);
  }
  return saved;
}

export const completionReceiptForManifest = async ({ kind, outputManifest, conversationUrl = null } = {}) => {
  const responsePath = String(outputManifest?.exportedMarkdownPath || outputManifest?.responsePath || '').trim();
  if (!responsePath) throw new Error('completion_receipt_missing_response');
  const ready = await assertArtifactFileReady(responsePath);
  const resolvedPath = ready.realFilePath || ready.filePath;
  const bytes = await fs.readFile(resolvedPath);
  if (!bytes.length) throw new Error('completion_receipt_empty_response');
  return {
    version: 1,
    kind,
    responsePath: resolvedPath,
    metadataPath: String(outputManifest?.metadataPath || '').trim() || null,
    artifactIds: Array.isArray(outputManifest?.files)
      ? outputManifest.files.map((item) => String(item?.id || '').trim()).filter(Boolean)
      : [],
    responseSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    conversationUrl: conversationUrl || null,
    capturedAt: Date.now()
  };
};

export function createRunOutputs({ stateDir }) {
  const finalizeResearchOutputs = async ({
    runId,
    tabId,
    tabMeta,
    outDir,
    result,
    researchOutput
  } = {}) => {
    // Only a controller-qualified research completion may produce an artifact
    // or receipt. The controller observed ChatGPT's native completion marker
    // before claiming the nested frame; HTTP does not re-guess provider
    // semantics from the text shape.
    const completionEvidence = completionEvidenceForResult(result, 'research');
    if (!completionEvidence) {
      const err = new Error('research_output_incomplete');
      err.data = {
        reason: 'completion_evidence_missing',
        preview: trimPreview(result?.text, 180),
        exportState: researchOutput?.exportState || null
      };
      throw err;
    }
    let responseText = String(result?.text || '');
    const exportedMarkdownFile = (Array.isArray(researchOutput?.files) ? researchOutput.files : []).find((item) => {
      const name = String(item?.name || item?.path || '').trim();
      const mime = String(item?.mime || '').trim();
      return /\.md$/i.test(name) || /markdown/i.test(mime);
    }) || null;
    // Under qualified completion the downloaded Markdown is the native export
    // of the finished report, so it is canonical whenever it exists — the
    // written response.md and the receipt-hashed bytes then agree.
    if (exportedMarkdownFile?.path) {
      try {
        responseText = await fs.readFile(exportedMarkdownFile.path, 'utf8');
      } catch {}
    }
    const responsePath = await writeResearchResponseFile({ outDir, text: responseText });
    const candidates = [
      {
        kind: 'file',
        filePath: responsePath,
        originalName: path.basename(responsePath),
        mime: 'text/markdown',
        source: 'agentify_research',
        meta: { role: 'canonical_response' }
      }
    ];
    for (const item of researchOutput?.files || []) {
      candidates.push({
        kind: 'file',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: { role: 'download' }
      });
    }
    const artifacts = await collectRegisteredArtifacts({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      runId,
      outDir,
      candidates
    });
    const exportedMarkdown = artifacts.find((item) => item?.meta?.role === 'download' && /\.md$/i.test(String(item?.name || item?.path || '')))
      || artifacts.find((item) => item?.meta?.role === 'download' && /markdown/i.test(String(item?.mime || '')));
    return {
      dir: outDir,
      responsePath,
      exportedMarkdownPath: exportedMarkdown?.path || null,
      files: artifacts.map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        mime: item.mime || null,
        source: item.source || null,
        role: item?.meta?.role || null
      }))
    };
  };

  const queryOutDir = async ({ runId, tabMeta }) => await ensureRunArtifactsDir({
    stateDir,
    runId,
    kind: 'query',
    tabKey: tabMeta?.key || null,
    vendorId: tabMeta?.vendorId || null
  });

  // Providers that save full-size images inline during the run (e.g. Gemini)
  // receive an explicit run folder so their outputs register afterwards.
  const providerImageArgs = async ({ runId, tabMeta, imageGeneration, maxImages }) => {
    const id = String(tabMeta?.vendorId || '').trim().toLowerCase();
    const descriptor = Object.hasOwn(PROVIDER_DESCRIPTORS, id) ? PROVIDER_DESCRIPTORS[id] : null;
    if (!imageGeneration || !descriptor || !descriptor.savesRunImagesInline) return {};
    return { imageOutDir: await queryOutDir({ runId, tabMeta }), maxImages: positiveIntOr(maxImages, 6, 50) };
  };

  const finalizeQueryOutputs = async ({
    runId,
    tabId,
    tabMeta,
    result,
    conversationUrl = null,
    modeIntent = null,
    modelIntent = null,
    activeQuery = null,
    transcriptState = null
  } = {}) => {
    // Bare nonempty text proves nothing about finality: the controller must
    // have qualified the capture (final assistant answer, image output, or a
    // complete structured recovery) before any artifact or receipt exists.
    const completionEvidence = completionEvidenceForResult(result, 'query');
    if (!completionEvidence) {
      const err = new Error('completion_evidence_missing');
      err.data = {
        reason: 'completion_evidence_missing',
        preview: trimPreview(result?.text, 180),
        recoveredBy: result?.meta?.recoveredBy || null
      };
      throw err;
    }
    const outDir = await queryOutDir({ runId, tabMeta });
    const vendorIdNorm = String(tabMeta?.vendorId || '').trim().toLowerCase();
    const isNonChatGpt = Boolean(vendorIdNorm && vendorIdNorm !== 'chatgpt');
    const structuredAnswer = isNonChatGpt && (
      result?.meta?.plainText !== undefined ||
      Array.isArray(result?.meta?.sources) ||
      Array.isArray(result?.meta?.images)
    );
    const baseUsage = queryUsageForResult({ result, conversationUrl, modeIntent, modelIntent, activeQuery });
    const usage = {
      ...baseUsage,
      ...(isNonChatGpt
        ? {
          modeIntent: trimOrNull(modeIntent),
          modelIntent: trimOrNull(modelIntent),
          degradedFrom: result?.meta?.degradedFrom || baseUsage.degradedFrom || null
        }
        : baseUsage.modeVerificationReason === 'evidence_identity_mismatch'
          ? {}
          : result?.meta?.pickerVerification
            ? { degradedFrom: baseUsage.degradedFrom || result?.meta?.degradedFrom || null }
            : {})
    };
    const pickerVerification = result?.meta?.pickerVerification || null;
    // A provider that saves images inline (e.g. Gemini) reports its saved images here.
    const savedImages = structuredAnswer && completionEvidence.source === 'image-output'
      ? (Array.isArray(result.meta.images) ? result.meta.images : [])
      : null;
    if (savedImages && !savedImages.length) {
      const err = new Error('image_output_missing');
      err.data = { reason: 'no_saved_image', imagesShown: result.meta.imagesShown ?? null };
      throw err;
    }
    const responsePath = await writeQueryResponseFile({ outDir, text: result?.text || '' });
    const providerAnswerFiles = structuredAnswer ? await writeProviderAnswerFiles({ outDir, meta: result.meta }) : null;
    // The registered artifact keeps the file's real path, so the record does too.
    const images = savedImages
      ? await Promise.all(savedImages.map(async (image) => ({ ...image, path: await fs.realpath(image.path).catch(() => image.path) })))
      : null;
    const metadataPath = path.join(outDir, 'metadata.json');
    await atomicWriteFile(
      metadataPath,
      `${JSON.stringify({
        runId: String(runId || '').trim() || null,
        tabId: String(tabId || '').trim() || null,
        key: tabMeta?.key || null,
        vendorId: tabMeta?.vendorId || null,
        vendorName: tabMeta?.vendorName || null,
        conversationUrl: conversationUrl || null,
        modeIntent: usage.modeIntent || null,
        modelIntent: usage.modelIntent || null,
        modelUsed: usage.modelUsed || null,
        ...(pickerVerification ? { pickerVerification } : {}),
        ...modeFieldsFromUsage(usage),
        completionEvidence: { source: completionEvidence.source, observedAt: completionEvidence.observedAt },
        responsePath,
        ...(providerAnswerFiles || {}),
        ...(images ? { images } : {}),
        capturedAt: new Date().toISOString()
      }, null, 2)}\n`,
      { mode: 0o600 }
    );
    const artifacts = await collectRegisteredArtifacts({
      stateDir,
      tabId,
      tabKey: tabMeta?.key || null,
      vendorId: tabMeta?.vendorId || null,
      runId,
      outDir,
      candidates: [
        {
          kind: 'file',
          filePath: responsePath,
          originalName: path.basename(responsePath),
          mime: 'text/markdown',
          source: 'agentify_query',
          meta: { role: 'assistant_response' }
        },
        {
          kind: 'metadata',
          filePath: metadataPath,
          originalName: path.basename(metadataPath),
          mime: 'application/json',
          source: 'agentify_query',
          meta: { role: 'metadata' }
        },
        ...(providerAnswerFiles ? [
          { kind: 'file', filePath: providerAnswerFiles.responseTextPath, originalName: path.basename(providerAnswerFiles.responseTextPath), mime: 'text/plain', source: 'agentify_query', meta: { role: 'assistant_response_text' } },
          { kind: 'file', filePath: providerAnswerFiles.sourcesPath, originalName: path.basename(providerAnswerFiles.sourcesPath), mime: 'application/json', source: 'agentify_query', meta: { role: 'sources' } },
          { kind: 'file', filePath: providerAnswerFiles.toolUsePath, originalName: path.basename(providerAnswerFiles.toolUsePath), mime: 'application/json', source: 'agentify_query', meta: { role: 'tool_use' } }
        ] : []),
        ...(images ? images.map((image) => ({
          kind: 'image',
          filePath: image.path,
          originalName: image.name,
          mime: image.mime,
          source: 'agentify_image_gen',
          meta: { role: 'generated_image', width: image.width, height: image.height }
        })) : [])
      ]
    });
    const outputManifest = {
      dir: outDir,
      responsePath,
      metadataPath,
      ...(providerAnswerFiles || {}),
      ...(images ? { images } : {}),
      modelUsed: usage.modelUsed || null,
      ...(pickerVerification ? { pickerVerification } : {}),
      ...modeFieldsFromUsage(usage),
      // Transcript publication state persisted with the manifest: `pending`
      // means the detached post-query publication owes this run a terminal
      // state; `not_applicable` means no publication will run.
      ...(transcriptState ? {
        transcript: {
          state: usage.degradedFrom ? 'not_applicable' : transcriptState,
          providerMessageId: result.meta?.providerMessageId || null
        }
      } : {}),
      files: artifacts.map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        mime: item.mime || null,
        source: item.source || null,
        role: item?.meta?.role || null
      }))
    };
    assertNoModeDowngrade({ modeIntent, result, conversationUrl, outputManifest });
    return outputManifest;
  };

  return { finalizeResearchOutputs, providerImageArgs, finalizeQueryOutputs };
}
