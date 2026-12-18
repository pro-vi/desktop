import {
  createTurnFileDescriptor
} from '../../conversation-artifact-contract.mjs';
import { locationFromConversationUrl, parseChatGptEntryTarget } from './location.mjs';
import { providerConversationIdFromOwnedLocation } from '../../conversation-identity.mjs';
import {
  assertNoForbiddenSecrets,
  isVisibleProviderContent,
  projectVisibleTurnContent,
  sanitizeBrowserText
} from '../../privacy-projection.mjs';
import {
  deriveWindowComplete,
  normalizeLiveCaptureV2
} from '../../transcript-contract.mjs';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAssetId(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  return value.replace(/^(?:sediment|file-service):\/\//i, '');
}

function isoFromUnixOrIso(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num > 1e12 ? num : num * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function cleanFileName(value, fallback = 'file') {
  const raw = sanitizeBrowserText(String(value || '')).replace(/[\r\n\t]+/g, ' ').trim();
  if (!raw || raw.includes('[provider-file]')) return fallback;
  return raw.slice(0, 240);
}

// Stage 1: Verify conversation identity and extract the strictly linear active
// parent chain from either a `mapping` + `current_node` tree or a `messages[]`
// page payload. Ambiguous multi-branch payloads without an active head proof
// fail closed (`ok: false`) so callers discard and fall back to full DOM capture.
function extractSinglePageActiveChain(payload, { expectedConversationId = null } = {}) {
  if (!isRecord(payload)) return { ok: false, reason: 'payload_not_object' };
  const conversationId = typeof payload.conversation_id === 'string' && payload.conversation_id.trim()
    ? payload.conversation_id.trim()
    : null;
  if (expectedConversationId && conversationId && conversationId !== expectedConversationId) {
    return { ok: false, reason: 'conversation_id_mismatch' };
  }
  if (expectedConversationId && !conversationId) {
    return { ok: false, reason: 'conversation_id_missing' };
  }

  // Shape A: `mapping` tree with `current_node`.
  if (isRecord(payload.mapping)) {
    const currentNodeId = typeof payload.current_node === 'string' && payload.current_node.trim()
      ? payload.current_node.trim()
      : null;
    if (!currentNodeId || !Object.hasOwn(payload.mapping, currentNodeId)) {
      return { ok: false, reason: 'active_node_missing' };
    }
    const chain = [];
    const seen = new Set();
    let cursor = currentNodeId;
    while (cursor) {
      if (seen.has(cursor)) return { ok: false, reason: 'mapping_cycle_detected' };
      seen.add(cursor);
      const node = payload.mapping[cursor];
      if (!isRecord(node)) return { ok: false, reason: 'mapping_node_missing' };
      if (isRecord(node.message)) {
        chain.push({
          id: String(node.message.id || node.id || cursor),
          parentId: typeof node.parent === 'string' ? node.parent : null,
          message: node.message
        });
      }
      cursor = typeof node.parent === 'string' && node.parent.trim() ? node.parent.trim() : null;
    }
    chain.reverse();
    return {
      ok: true,
      conversationId: conversationId || expectedConversationId,
      nodes: chain,
      pageInfo: isRecord(payload.page_info) ? payload.page_info : null,
      branchVerified: true,
      isMappingTree: true
    };
  }

  // Shape B: Paginated `messages[]` array.
  if (Array.isArray(payload.messages)) {
    const rawItems = payload.messages.filter((item) => isRecord(item) && typeof item.id === 'string' && item.id.trim());
    if (rawItems.length === 0) {
      return {
        ok: true,
        conversationId: conversationId || expectedConversationId,
        nodes: [],
        pageInfo: isRecord(payload.page_info) ? payload.page_info : null,
        branchVerified: true,
        isMappingTree: false
      };
    }

    const byId = new Map();
    const childrenByParent = new Map();
    let explicitTopLevelParentCount = 0;
    for (const msg of rawItems) {
      if (byId.has(msg.id)) return { ok: false, reason: 'duplicate_message_id_in_page' };
      byId.set(msg.id, msg);
      const topParentId = typeof msg.parent_id === 'string' && msg.parent_id.trim()
        ? msg.parent_id.trim()
        : null;
      if (topParentId) explicitTopLevelParentCount += 1;
      const parentId = topParentId || (
        typeof msg.metadata?.parent_id === 'string' && msg.metadata.parent_id.trim()
          ? msg.metadata.parent_id.trim()
          : null
      );
      if (parentId) {
        const list = childrenByParent.get(parentId) || [];
        list.push(msg.id);
        childrenByParent.set(parentId, list);
      }
    }

    const pageInfo = isRecord(payload.page_info) ? payload.page_info : null;
    // Live `/backend-api/conversations/<id>` returns `messages[]` already
    // pre-linearized along the active branch (`msg.parent_id` is absent/null
    // while `page_info.start_cursor` and `page_info.end_cursor` bound the slice,
    // and only internal thought/tool messages carry `metadata.parent_id`).
    const cursorBoundedLinearPage = Boolean(
      explicitTopLevelParentCount === 0 &&
      pageInfo &&
      typeof pageInfo.start_cursor === 'string' && pageInfo.start_cursor === rawItems[0].id &&
      typeof pageInfo.end_cursor === 'string' && pageInfo.end_cursor === rawItems.at(-1).id &&
      (!payload.current_node || pageInfo.has_next_page === true || payload.current_node === rawItems.at(-1).id)
    );
    if (cursorBoundedLinearPage) {
      return {
        ok: true,
        conversationId: conversationId || expectedConversationId,
        nodes: rawItems.map((msg, idx) => ({
          id: msg.id,
          parentId: idx > 0 ? rawItems[idx - 1].id : null,
          message: msg
        })),
        pageInfo,
        branchVerified: true,
        isMappingTree: false
      };
    }

    // Identify leaf nodes inside this page (nodes that have no child inside this page).
    const leaves = rawItems.filter((msg) => !childrenByParent.has(msg.id));
    let activeHeadId = typeof payload.current_node === 'string' && byId.has(payload.current_node)
      ? payload.current_node
      : typeof payload.active_node_id === 'string' && byId.has(payload.active_node_id)
        ? payload.active_node_id
        : null;

    if (!activeHeadId) {
      if (leaves.length === 1) {
        activeHeadId = leaves[0].id;
      } else {
        // Check whether all messages have NO parent_id at all (pure linear list)
        // vs branching siblings (ambiguous without active head proof!).
        const hasAnyParentLinks = rawItems.some((m) =>
          (typeof m.parent_id === 'string' && m.parent_id.trim()) ||
          (typeof m.metadata?.parent_id === 'string' && m.metadata.parent_id.trim())
        );
        if (hasAnyParentLinks) {
          return { ok: false, reason: 'ambiguous_branch_without_active_head' };
        }
        // Pure linear list with no parent links: preserve array order and link sequentially.
        return {
          ok: true,
          conversationId: conversationId || expectedConversationId,
          nodes: rawItems.map((msg, idx) => ({
            id: msg.id,
            parentId: idx > 0 ? rawItems[idx - 1].id : null,
            message: msg
          })),
          pageInfo,
          branchVerified: true,
          isMappingTree: false
        };
      }
    }

    // Guard against a pre-linearized `messages[]` page that carries `current_node`
    // without top-level `parent_id` pointers (and no `page_info` cursors): if walking
    // from `activeHeadId` stops at a single node with no parent while other items exist
    // and no top-level parent links exist anywhere, preserve the linear active slice up
    // to `activeHeadId`.
    const headMsg = byId.get(activeHeadId);
    const headParent = (typeof headMsg?.parent_id === 'string' && headMsg.parent_id.trim()) ||
      (typeof headMsg?.metadata?.parent_id === 'string' && headMsg.metadata.parent_id.trim()) || null;
    if (!headParent && explicitTopLevelParentCount === 0 && rawItems.length > 1) {
      const headIdx = rawItems.findIndex((m) => m.id === activeHeadId);
      const slice = headIdx >= 0 ? rawItems.slice(0, headIdx + 1) : rawItems;
      return {
        ok: true,
        conversationId: conversationId || expectedConversationId,
        nodes: slice.map((msg, idx) => ({
          id: msg.id,
          parentId: idx > 0 ? slice[idx - 1].id : null,
          message: msg
        })),
        pageInfo,
        branchVerified: true,
        isMappingTree: false
      };
    }

    const chain = [];
    const seen = new Set();
    let cursor = activeHeadId;
    while (cursor && byId.has(cursor)) {
      if (seen.has(cursor)) return { ok: false, reason: 'parent_cycle_detected' };
      seen.add(cursor);
      const msg = byId.get(cursor);
      const parentId = typeof msg.parent_id === 'string' && msg.parent_id.trim()
        ? msg.parent_id.trim()
        : typeof msg.metadata?.parent_id === 'string' && msg.metadata.parent_id.trim()
          ? msg.metadata.parent_id.trim()
          : null;
      chain.push({ id: msg.id, parentId, message: msg });
      cursor = parentId;
    }
    chain.reverse();
    return {
      ok: true,
      conversationId: conversationId || expectedConversationId,
      nodes: chain,
      pageInfo: isRecord(payload.page_info) ? payload.page_info : null,
      branchVerified: true,
      isMappingTree: false
    };
  }

  return { ok: false, reason: 'unsupported_payload_shape' };
}

// Stage 2: Assemble and validate ordered continuity across captured pages
// (ordered oldest page -> newest page) BEFORE resolving exchanges or synthesizing
// any turn. Detects cyclic cursors, missing pagination metadata, and broken
// cross-page parent/overlap continuity.
function assemblePages(pages, { expectedConversationId = null, byteBudgetExceeded = false } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { ok: false, reason: 'no_pages' };
  }
  const seenCursors = new Set();
  const parsedPages = [];
  for (let i = 0; i < pages.length; i += 1) {
    const rawPage = pages[i];
    const parsed = extractSinglePageActiveChain(rawPage, { expectedConversationId });
    if (!parsed.ok) return parsed;
    const cursor = parsed.pageInfo?.previous_cursor ?? parsed.pageInfo?.start_cursor ?? parsed.pageInfo?.cursor ?? null;
    if (cursor !== null && cursor !== undefined) {
      const cursorKey = String(cursor);
      if (seenCursors.has(cursorKey)) {
        return { ok: false, reason: 'cyclic_pagination_cursor' };
      }
      seenCursors.add(cursorKey);
    }
    parsedPages.push(parsed);
  }

  // Validate pagination metadata on the earliest (index 0) and latest (last) page.
  const earliestPage = parsedPages[0];
  const latestPage = parsedPages.at(-1);
  let paginationMetadataValid = true;
  let topBoundaryVerified = false;
  let bottomBoundaryVerified = false;

  if (earliestPage.isMappingTree && !earliestPage.pageInfo) {
    // Full `mapping` tree rooted at conversation start.
    topBoundaryVerified = true;
    bottomBoundaryVerified = true;
    paginationMetadataValid = true;
  } else {
    const earliestInfo = earliestPage.pageInfo;
    const latestInfo = latestPage.pageInfo;
    if (!isRecord(earliestInfo) || typeof earliestInfo.has_previous_page !== 'boolean') {
      paginationMetadataValid = false;
      topBoundaryVerified = false;
    } else {
      topBoundaryVerified = earliestInfo.has_previous_page === false;
    }
    if (!isRecord(latestInfo)) {
      paginationMetadataValid = false;
      bottomBoundaryVerified = false;
    } else if (typeof latestInfo.has_next_page === 'boolean') {
      bottomBoundaryVerified = latestInfo.has_next_page === false;
    } else {
      // Tail-first endpoint omits has_next_page when starting from the live tail.
      bottomBoundaryVerified = true;
    }
  }

  // Stitch pages oldest -> newest, validating continuity at every boundary.
  const combinedNodes = [];
  const combinedById = new Map();
  let continuityVerified = true;

  for (let p = 0; p < parsedPages.length; p += 1) {
    const pageNodes = parsedPages[p].nodes;
    if (p > 0 && pageNodes.length > 0 && combinedNodes.length > 0) {
      const firstNew = pageNodes[0];
      const overlapsExisting = pageNodes.some((n) => combinedById.has(n.id));
      const parentLinksPrev = Boolean(firstNew.parentId && combinedById.has(firstNew.parentId));
      if (!overlapsExisting && !parentLinksPrev) {
        continuityVerified = false;
      }
    }
    for (const node of pageNodes) {
      if (combinedById.has(node.id)) {
        // Ensure overlapping node matches identity without duplicating it.
        continue;
      }
      combinedById.set(node.id, node);
      combinedNodes.push(node);
    }
  }

  const completeness = Object.freeze({
    topBoundaryVerified,
    bottomBoundaryVerified,
    branchVerified: parsedPages.every((p) => p.branchVerified),
    continuityVerified,
    byteBudgetExceeded: Boolean(byteBudgetExceeded),
    paginationMetadataValid
  });

  return {
    ok: true,
    conversationId: latestPage.conversationId || earliestPage.conversationId || expectedConversationId,
    nodes: combinedNodes,
    completeness,
    complete: deriveWindowComplete(completeness)
  };
}

function extractVisibleTextFromMessage(message) {
  const role = String(message?.author?.role || '').trim().toLowerCase();
  const content = isRecord(message?.content) ? message.content : {};
  const contentType = String(content.content_type || 'text').trim().toLowerCase();
  const metadata = isRecord(message?.metadata) ? message.metadata : {};
  const isThinkingPreamble = Boolean(metadata.is_thinking_preamble_message);
  const isVisuallyHidden = Boolean(metadata.is_visually_hidden_from_conversation);

  if (!isVisibleProviderContent({ role, contentType, isThinkingPreamble, isVisuallyHidden })) {
    return null;
  }

  const parts = Array.isArray(content.parts) ? content.parts : [];
  const textSegments = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      if (part.trim()) textSegments.push(part);
    } else if (isRecord(part) && typeof part.text === 'string' && (!part.content_type || part.content_type === 'text')) {
      if (part.text.trim()) textSegments.push(part.text);
    }
  }
  if (textSegments.length === 0 && typeof content.text === 'string' && content.text.trim()) {
    textSegments.push(content.text);
  }
  const joined = textSegments.join('\n\n');
  if (!joined.trim()) return null;
  return projectVisibleTurnContent({
    role,
    contentType,
    text: joined,
    isThinkingPreamble,
    isVisuallyHidden,
    redactInlineLinks: true
  });
}

// Extract and deduplicate user attachments from metadata.attachments[] AND
// multimodal_text parts (e.g. image_asset_pointer) on a single user message.
function extractUserAttachmentsRaw(message) {
  const metadata = isRecord(message?.metadata) ? message.metadata : {};
  const content = isRecord(message?.content) ? message.content : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const merged = [];
  const byAssetId = new Map();
  const byNameBytes = new Map();

  const upsert = (entry) => {
    const normId = normalizeAssetId(entry.providerAssetId);
    const nameKey = entry.name ? `${entry.name.toLowerCase()}::${entry.bytes ?? ''}` : null;
    const existing = (normId && byAssetId.get(normId)) || (nameKey && byNameBytes.get(nameKey)) || null;
    if (existing) {
      if (!existing.mime && entry.mime) existing.mime = entry.mime;
      if (existing.bytes === null && entry.bytes !== null) existing.bytes = entry.bytes;
      if (existing.width === null && entry.width !== null) existing.width = entry.width;
      if (existing.height === null && entry.height !== null) existing.height = entry.height;
      if (existing.kind === 'file' && entry.kind === 'image') existing.kind = 'image';
      if (!existing.providerAssetId && entry.providerAssetId) existing.providerAssetId = entry.providerAssetId;
      return;
    }
    merged.push(entry);
    if (normId) byAssetId.set(normId, entry);
    if (nameKey) byNameBytes.set(nameKey, entry);
  };

  if (Array.isArray(metadata.attachments)) {
    for (const att of metadata.attachments) {
      if (!isRecord(att)) continue;
      const mime = typeof att.mime_type === 'string' ? att.mime_type.trim() : typeof att.mimeType === 'string' ? att.mimeType.trim() : null;
      const isImg = Boolean(
        (mime && mime.toLowerCase().startsWith('image/')) ||
        (Number.isSafeInteger(att.width) && att.width > 0)
      );
      upsert({
        kind: isImg ? 'image' : 'file',
        name: cleanFileName(att.name || att.file_name, isImg ? 'image.png' : 'attachment'),
        mime,
        bytes: Number.isSafeInteger(att.size) && att.size >= 0 ? att.size : null,
        width: Number.isSafeInteger(att.width) && att.width > 0 ? att.width : null,
        height: Number.isSafeInteger(att.height) && att.height > 0 ? att.height : null,
        providerAssetId: typeof att.id === 'string' && att.id.trim() ? att.id.trim() : null,
        provenance: 'backend',
        downloadStatus: 'downloadable'
      });
    }
  }

  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.content_type === 'image_asset_pointer' && typeof part.asset_pointer === 'string') {
      upsert({
        kind: 'image',
        name: cleanFileName(part.metadata?.name || part.name, 'uploaded-image.png'),
        mime: typeof part.metadata?.mime_type === 'string' ? part.metadata.mime_type : 'image/png',
        bytes: Number.isSafeInteger(part.size_bytes) && part.size_bytes >= 0 ? part.size_bytes : null,
        width: Number.isSafeInteger(part.width) && part.width > 0 ? part.width : null,
        height: Number.isSafeInteger(part.height) && part.height > 0 ? part.height : null,
        providerAssetId: part.asset_pointer.trim(),
        provenance: 'backend',
        downloadStatus: 'downloadable'
      });
    }
  }

  return merged;
}

// Extract assistant/tool output assets strictly from nodes on the verified active chain.
function extractOutputArtifactsRaw(message) {
  const content = isRecord(message?.content) ? message.content : {};
  const metadata = isRecord(message?.metadata) ? message.metadata : {};
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const artifacts = [];
  const seen = new Set();

  const pushUnique = (item) => {
    const key = normalizeAssetId(item.providerAssetId) || `${item.kind}:${item.name}:${item.bytes ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    artifacts.push(item);
  };

  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.content_type === 'image_asset_pointer' && typeof part.asset_pointer === 'string') {
      pushUnique({
        kind: 'image',
        name: cleanFileName(part.metadata?.dalle?.title || part.metadata?.name || part.name, 'generated-image.png'),
        mime: typeof part.metadata?.mime_type === 'string' ? part.metadata.mime_type : 'image/png',
        bytes: Number.isSafeInteger(part.size_bytes) && part.size_bytes >= 0 ? part.size_bytes : null,
        width: Number.isSafeInteger(part.width) && part.width > 0 ? part.width : null,
        height: Number.isSafeInteger(part.height) && part.height > 0 ? part.height : null,
        providerAssetId: part.asset_pointer.trim(),
        provenance: 'backend',
        downloadStatus: 'downloadable'
      });
    }
  }

  if (Array.isArray(metadata.attachments)) {
    const role = String(message?.author?.role || '').trim().toLowerCase();
    if (role === 'assistant' || role === 'tool') {
      for (const att of metadata.attachments) {
        if (!isRecord(att)) continue;
        const mime = typeof att.mime_type === 'string' ? att.mime_type.trim() : null;
        const isImg = Boolean(mime && mime.toLowerCase().startsWith('image/'));
        pushUnique({
          kind: isImg ? 'image' : 'file',
          name: cleanFileName(att.name || att.file_name, isImg ? 'output.png' : 'output-file'),
          mime,
          bytes: Number.isSafeInteger(att.size) && att.size >= 0 ? att.size : null,
          width: Number.isSafeInteger(att.width) && att.width > 0 ? att.width : null,
          height: Number.isSafeInteger(att.height) && att.height > 0 ? att.height : null,
          providerAssetId: typeof att.id === 'string' && att.id.trim() ? att.id.trim() : null,
          provenance: 'backend',
          downloadStatus: 'downloadable'
        });
      }
    }
  }

  return artifacts;
}

function modelMetaFromMessage(message) {
  const meta = isRecord(message?.metadata) ? message.metadata : {};
  const modelSlug = typeof meta.model_slug === 'string' && meta.model_slug.trim() ? meta.model_slug.trim() : null;
  const resolvedModelSlug = typeof meta.resolved_model_slug === 'string' && meta.resolved_model_slug.trim()
    ? meta.resolved_model_slug.trim()
    : null;
  const effort = typeof meta.thinking_effort === 'string' && meta.thinking_effort.trim()
    ? meta.thinking_effort.trim().toLowerCase()
    : null;
  const surface = modelSlug
    ? (modelSlug.endsWith('-wm') ? 'work' : 'chat')
    : null;
  if (!modelSlug && !resolvedModelSlug && !effort && !surface) return null;
  return { modelSlug, resolvedModelSlug, effort, surface };
}

// Stage 3-6: Project the assembled active-branch backend pages into normalized
// Transcript v2 turns (with unified TurnFileDescriptor attachments[]/artifacts[]
// and explicit filesStateByTurn) and derived completeness.
export function projectChatGptBackendPages({
  pages,
  identity,
  expectedConversationId = null,
  byteBudgetExceeded = false,
  domFileCardsByMessageId = null
} = {}) {
  const assembled = assemblePages(pages, { expectedConversationId, byteBudgetExceeded });
  if (!assembled.ok) return assembled;

  // Group strictly along the verified active chain! Never group by bare
  // turn_exchange_id outside the active chain (abandoned regenerations were
  // already pruned in Stage 1).
  const exchanges = [];
  const exchangeByKey = new Map();
  let currentChainUserKey = 'chain-ex:root';

  const getOrCreateExchange = (key) => {
    let ex = exchangeByKey.get(key);
    if (!ex) {
      ex = { key, rawTurns: [], pendingArtifacts: [], firstArtifactNode: null };
      exchangeByKey.set(key, ex);
      exchanges.push(ex);
    }
    return ex;
  };

  for (const node of assembled.nodes) {
    const msg = node.message;
    const role = String(msg?.author?.role || '').trim().toLowerCase();
    const metadata = isRecord(msg?.metadata) ? msg.metadata : {};
    if (role === 'user') {
      currentChainUserKey = `chain-ex:${node.id}`;
    }
    const explicitExchangeId = typeof metadata.turn_exchange_id === 'string' && metadata.turn_exchange_id.trim()
      ? metadata.turn_exchange_id.trim()
      : null;
    const exchangeKey = explicitExchangeId || currentChainUserKey;
    const exchange = getOrCreateExchange(exchangeKey);

    if (role === 'user') {
      const visibleText = extractVisibleTextFromMessage(msg);
      const attachments = extractUserAttachmentsRaw(msg);
      if (visibleText || attachments.length > 0) {
        exchange.rawTurns.push({
          providerMessageId: node.id,
          exchangeId: exchangeKey,
          parentTurnId: node.parentId ? `provider:${node.parentId}` : null,
          role: 'user',
          createdAt: isoFromUnixOrIso(msg.create_time),
          text: visibleText || `[Attached files: ${attachments.map((a) => a.name).join(', ')}]`,
          modelMeta: null,
          attachments,
          artifacts: []
        });
      }
      continue;
    }

    if (role === 'tool') {
      const toolArtifacts = extractOutputArtifactsRaw(msg);
      if (toolArtifacts.length > 0) {
        exchange.pendingArtifacts.push(...toolArtifacts);
        if (!exchange.firstArtifactNode) exchange.firstArtifactNode = node;
      }
      continue;
    }

    if (role === 'assistant') {
      const visibleText = extractVisibleTextFromMessage(msg);
      const directArtifacts = extractOutputArtifactsRaw(msg);
      if (visibleText) {
        exchange.rawTurns.push({
          providerMessageId: node.id,
          exchangeId: exchangeKey,
          parentTurnId: node.parentId ? `provider:${node.parentId}` : null,
          role: 'assistant',
          createdAt: isoFromUnixOrIso(msg.create_time),
          text: visibleText,
          modelMeta: modelMetaFromMessage(msg),
          attachments: [],
          artifacts: [...directArtifacts]
        });
      } else if (directArtifacts.length > 0) {
        exchange.pendingArtifacts.push(...directArtifacts);
        if (!exchange.firstArtifactNode) exchange.firstArtifactNode = node;
      }
    }
  }

  function appendUniqueArtifacts(target, candidates) {
    const seenKeys = new Set(target.map((art) => normalizeAssetId(art.providerAssetId) || art.name));
    for (const art of candidates) {
      const dedupeKey = normalizeAssetId(art.providerAssetId) || art.name;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        target.push(art);
      }
    }
    return target;
  }

  // Stage 4 + Stage 5: Attach active-branch tool outputs to the exchange's last
  // visible assistant turn, OR synthesize ONE asset-only assistant turn ONLY
  // after complete exchange assembly when zero visible assistant text exists.
  const finalRawTurns = [];
  for (const exchange of exchanges) {
    const assistantTurns = exchange.rawTurns.filter((t) => t.role === 'assistant');
    if (exchange.pendingArtifacts.length > 0) {
      if (assistantTurns.length > 0) {
        appendUniqueArtifacts(assistantTurns.at(-1).artifacts, exchange.pendingArtifacts);
      } else {
        const dedupedArtifacts = appendUniqueArtifacts([], exchange.pendingArtifacts);
        const synthNode = exchange.firstArtifactNode;
        const label = dedupedArtifacts.map((a) => a.name).join(', ');
        exchange.rawTurns.push({
          providerMessageId: synthNode ? synthNode.id : `${exchange.key}-artifact`,
          exchangeId: exchange.key,
          parentTurnId: synthNode?.parentId ? `provider:${synthNode.parentId}` : null,
          role: 'assistant',
          createdAt: synthNode ? isoFromUnixOrIso(synthNode.message?.create_time) : null,
          text: `[Generated files: ${label}]`,
          modelMeta: synthNode ? modelMetaFromMessage(synthNode.message) : null,
          attachments: [],
          artifacts: dedupedArtifacts
        });
      }
    }

    // Stage 6: Reconcile any DOM file cards strictly by verified providerMessageId.
    if (isRecord(domFileCardsByMessageId)) {
      for (const turn of exchange.rawTurns) {
        const cards = domFileCardsByMessageId[turn.providerMessageId];
        if (!Array.isArray(cards) || cards.length === 0) continue;
        const targetList = turn.role === 'user' ? turn.attachments : turn.artifacts;
        const seenNames = new Set(targetList.map((f) => f.name.toLowerCase()));
        for (const card of cards) {
          const name = cleanFileName(card?.name, '');
          if (!name || seenNames.has(name.toLowerCase())) continue;
          seenNames.add(name.toLowerCase());
          targetList.push({
            kind: card.kind === 'image' ? 'image' : 'file',
            name,
            mime: typeof card.mime === 'string' ? card.mime : null,
            bytes: Number.isSafeInteger(card.bytes) ? card.bytes : null,
            width: Number.isSafeInteger(card.width) ? card.width : null,
            height: Number.isSafeInteger(card.height) ? card.height : null,
            providerAssetId: typeof card.providerAssetId === 'string' ? card.providerAssetId : null,
            provenance: 'dom',
            downloadStatus: card.downloadStatus || 'downloadable'
          });
        }
      }
    }

    finalRawTurns.push(...exchange.rawTurns);
  }

  if (finalRawTurns.length === 0) {
    return { ok: false, reason: 'no_visible_turns' };
  }

  // Assign deterministic occurrenceWithinMessage per turn before normalization.
  const preppedTurns = finalRawTurns.map((turn) => ({
    ...turn,
    attachments: turn.attachments.map((att, idx) => ({ ...att, occurrenceWithinMessage: idx })),
    artifacts: turn.artifacts.map((art, idx) => ({ ...art, occurrenceWithinMessage: idx }))
  }));

  const normalized = normalizeLiveCaptureV2({ identity, rawTurns: preppedTurns });
  const filesStateByTurn = Object.freeze(Object.fromEntries(normalized.turns.map((turn) => [
    turn.turnId,
    (turn.attachments.length > 0 || turn.artifacts.length > 0) ? 'observed' : 'verified_empty'
  ])));

  const result = {
    ok: true,
    conversationId: assembled.conversationId,
    captureSource: 'backend',
    complete: assembled.complete,
    completeness: assembled.completeness,
    hasEarlier: !assembled.completeness.topBoundaryVerified,
    hasLater: !assembled.completeness.bottomBoundaryVerified,
    normalized,
    turns: normalized.turns,
    filesStateByTurn,
    sources: Object.freeze({ state: 'none', reason: null }),
    toolUse: Object.freeze({ state: 'none', reason: null })
  };
  assertNoForbiddenSecrets(result, { field: 'chatgptBackendProjection' });
  return result;
}

function matchesChatGptConversationEndpoint(urlStr, conversationId) {
  try {
    const parsed = new URL(String(urlStr || ''));
    if (parsed.origin !== 'https://chatgpt.com') return false;
    return (
      parsed.pathname === `/backend-api/conversation/${conversationId}` ||
      parsed.pathname === `/backend-api/conversations/${conversationId}`
    );
  } catch {
    return false;
  }
}

function resolvedByteLength(entry) {
  if (entry?.byteLength !== null && entry?.byteLength !== undefined && entry?.byteLength !== '') {
    const measured = Number(entry.byteLength);
    if (Number.isFinite(measured) && measured >= 0) return measured;
  }
  if (entry?.bytes !== null && entry?.bytes !== undefined && entry?.bytes !== '') {
    const legacy = Number(entry.bytes);
    if (Number.isFinite(legacy) && legacy > 0) return legacy;
  }
  return Buffer.byteLength(JSON.stringify(entry.body), 'utf8');
}

export async function captureChatGptBackendConversation({
  page,
  conversationUrl,
  identity = null,
  mode = 'full',
  timeoutMs = 15_000,
  maxPages = 16,
  maxBytes = 16 * 1024 * 1024,
  trigger = 'reload',
  fetchOlderPage = null,
  domFileCardsByMessageId = null
} = {}) {
  if (!page || typeof page.captureNetworkJson !== 'function') {
    return { ok: false, reason: 'backend_capture_unsupported' };
  }
  let target;
  let conversationId;
  try {
    target = parseChatGptEntryTarget(conversationUrl);
    if (target?.kind !== 'canonical-conversation') {
      return { ok: false, reason: 'conversation_url_unowned' };
    }
    conversationId = providerConversationIdFromOwnedLocation(locationFromConversationUrl(target.chatUrl));
  } catch {
    return { ok: false, reason: 'conversation_url_unowned' };
  }

  const resolvedIdentity = identity || {
    provider: 'chatgpt',
    profileScopeId: 'profile-main',
    providerConversationId: conversationId
  };

  const first = await page.captureNetworkJson({
    matchUrl: (urlStr) => matchesChatGptConversationEndpoint(urlStr, conversationId),
    trigger,
    timeoutMs,
    maxBodyBytes: maxBytes
  });
  if (!first?.ok || !isRecord(first.body)) {
    return {
      ok: false,
      reason: first?.reason || 'backend_capture_failed',
      ...(Number.isInteger(first?.status) ? { httpStatus: first.status } : {})
    };
  }

  const pages = [first.body];
  let totalBytes = resolvedByteLength(first);
  let byteBudgetExceeded = totalBytes > maxBytes;

  if (mode === 'full' && !byteBudgetExceeded && typeof fetchOlderPage === 'function') {
    const seenCursors = new Set();
    let current = first.body;
    while (pages.length < Math.max(1, Number(maxPages) || 16)) {
      const pageInfo = isRecord(current?.page_info) ? current.page_info : null;
      const hasMore = pageInfo?.has_previous_page === true || pageInfo?.has_more === true;
      const rawCursor = pageInfo?.previous_cursor ?? pageInfo?.start_cursor ?? pageInfo?.next_cursor ?? null;
      const nextCursor = typeof rawCursor === 'string' && rawCursor.trim() ? rawCursor.trim() : null;
      if (!hasMore || !nextCursor) break;
      if (seenCursors.has(nextCursor)) {
        return { ok: false, reason: 'pagination_cursor_loop' };
      }
      seenCursors.add(nextCursor);
      const older = await fetchOlderPage({ conversationId, cursor: nextCursor, timeoutMs, maxBodyBytes: maxBytes });
      if (!older?.ok || !isRecord(older.body)) {
        return { ok: false, reason: older?.reason || 'older_page_fetch_failed' };
      }
      const olderBytes = resolvedByteLength(older);
      totalBytes += olderBytes;
      if (totalBytes > maxBytes) {
        byteBudgetExceeded = true;
        break;
      }
      // Prepend older pages so `pages` stays ordered oldest -> newest for assemblePages.
      pages.unshift(older.body);
      current = older.body;
    }
  }

  try {
    const projected = projectChatGptBackendPages({
      pages,
      identity: resolvedIdentity,
      expectedConversationId: conversationId,
      byteBudgetExceeded,
      domFileCardsByMessageId
    });
    if (!projected?.ok) {
      return { ok: false, reason: projected?.reason || 'backend_projection_failed' };
    }
    return {
      ...projected,
      coverage: projected.complete ? 'full' : 'tail',
      mode
    };
  } catch (error) {
    return { ok: false, reason: error?.code || error?.message || 'backend_projection_error' };
  }
}

export { createTurnFileDescriptor };
