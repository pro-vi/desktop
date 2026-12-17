import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { writeState, writeToken } from '../state.mjs';
import { normalizeDesktopStatus } from '../mcp-lib.mjs';
import { startHttpApi } from '../http-api.mjs';
import { TabManager } from '../tab-manager.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serverPath = path.join(repoDir, 'mcp-server.mjs');

async function listedToolDefinitions(profile) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', profile],
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-profile-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const result = await client.listTools();
    return result.tools;
  } finally {
    await client.close();
  }
}

async function listedTools(profile) {
  return (await listedToolDefinitions(profile)).map((tool) => tool.name);
}

function sendJson(res, body) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendJsonStatus(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const transcriptSnapshotRef = Object.freeze({
  kind: 'snapshot',
  algorithm: 'sha256',
  hash: 'a'.repeat(64),
  contentHash: 'b'.repeat(64),
  byteLength: 1234
});

function transcriptAttemptFixture() {
  return {
    schemaVersion: 1,
    id: 'attempt-1',
    sourceId: 'source-1',
    trigger: 'manual',
    startedAt: '2026-07-30T12:00:00.000Z',
    finishedAt: '2026-07-30T12:00:01.000Z',
    outcome: { kind: 'complete', snapshot: transcriptSnapshotRef, changed: true }
  };
}

function transcriptSourceFixture({ complete = false } = {}) {
  const attempt = complete ? transcriptAttemptFixture() : null;
  return {
    schemaVersion: 1,
    id: 'source-1',
    identity: {
      provider: 'chatgpt',
      profileScopeId: 'profile-main',
      providerConversationId: 'conversation-1'
    },
    label: 'PRIVATE LABEL MUST NOT CROSS MCP',
    tags: ['private-tag'],
    key: 'private-key',
    target: {
      kind: 'owned-conversation',
      location: {
        kind: 'standalone-conversation',
        conversationUrl: 'https://chatgpt.com/c/conversation-1',
        sourceUrl: 'https://chatgpt.com/c/private-route-must-not-cross-mcp'
      }
    },
    enabled: true,
    state: complete ? 'complete' : 'tracked',
    latestLiveSnapshot: complete ? transcriptSnapshotRef : null,
    lastAttempt: attempt,
    createdAt: '2026-07-30T11:59:00.000Z',
    updatedAt: complete ? '2026-07-30T12:00:01.000Z' : '2026-07-30T11:59:00.000Z'
  };
}

function transcriptSyncFixture() {
  const attempt = transcriptAttemptFixture();
  return {
    source: transcriptSourceFixture({ complete: true }),
    attempt,
    status: 'complete',
    outcome: attempt.outcome
  };
}

function transcriptSyncFixtureForSource(sourceId) {
  const response = transcriptSyncFixture();
  response.source.id = sourceId;
  response.source.lastAttempt.sourceId = sourceId;
  response.attempt.sourceId = sourceId;
  return response;
}

function transcriptPartialSyncFixture(sourceId) {
  const source = transcriptSourceFixture();
  const attempt = {
    schemaVersion: 1,
    id: 'attempt-image-only',
    sourceId,
    trigger: 'manual',
    startedAt: '2026-07-30T12:00:00.000Z',
    finishedAt: '2026-07-30T12:00:01.000Z',
    outcome: { kind: 'partial', reason: 'conversation_message_text_unavailable' }
  };
  source.id = sourceId;
  source.state = 'partial';
  source.lastAttempt = attempt;
  source.updatedAt = attempt.finishedAt;
  return { source, attempt, status: 'partial', outcome: attempt.outcome };
}

function transcriptPageFixture() {
  const identity = {
    provider: 'chatgpt',
    profileScopeId: 'profile-main',
    providerConversationId: 'conversation-1'
  };
  const structuredTurns = [
    {
      turnId: 'provider:message-1',
      ordinal: 0,
      identity: { kind: 'provider', providerMessageId: 'message-1' },
      role: 'user',
      rawRole: 'user',
      text: 'Bounded fixture prompt'
    },
    {
      turnId: 'provider:message-2',
      ordinal: 1,
      identity: { kind: 'provider', providerMessageId: 'message-2' },
      role: 'unknown',
      rawRole: null,
      text: 'Bounded fixture reply'
    }
  ];
  return {
    schemaVersion: 1,
    identity,
    snapshot: transcriptSnapshotRef,
    normalizationVersion: 1,
    capturedAt: '2026-07-30T12:00:01.000Z',
    startOrdinal: 0,
    endOrdinal: 2,
    totalTurns: 2,
    text: 'User\nBounded fixture prompt\n\nUnknown\nBounded fixture reply',
    structuredTurns,
    citations: structuredTurns.map(({ turnId }) => ({
      identity: 'chatgpt/profile-main/conversation-1',
      snapshotHash: transcriptSnapshotRef.hash,
      turnId
    })),
    nextCursor: null,
    liveSourceId: 'source-1',
    sourceKey: 'thread-key',
    conversationUrl: 'https://chatgpt.com/c/conversation-1'
  };
}

const catalogIdentity = Object.freeze({
  provider: 'chatgpt',
  profileScopeId: 'profile-main',
  providerConversationId: 'conversation-1'
});

const maxCatalogProfileScopeId = 's'.repeat(128);
function catalogCursor(offset) {
  return `catalog-v1.${Buffer.from(JSON.stringify({
    schemaVersion: 1,
    revision: 101,
    offset,
    profileScopeId: maxCatalogProfileScopeId
  })).toString('base64url')}`;
}
const catalogCursor1 = catalogCursor(1);
const catalogCursor2 = catalogCursor(2);

const catalogRawRecordRef = Object.freeze({
  kind: 'raw',
  algorithm: 'sha256',
  hash: 'c'.repeat(64),
  byteLength: 456
});

function catalogImportFixture() {
  return {
    status: 'complete',
    importId: 'import-1',
    counts: { recordsSeen: 1, cataloged: 1, snapshots: 1, problems: 0 }
  };
}

function exportGrantFixture() {
  return {
    status: 'granted',
    grant: {
      grantId: 'grant-stdio-picker',
      profileScopeId: 'profile-main',
      expiresAt: '2026-07-30T12:10:00.000Z'
    }
  };
}

function catalogImportSummaryFixture() {
  return {
    schemaVersion: 1,
    importId: 'import-1',
    profileScopeId: 'profile-main',
    status: 'partial',
    readOnlyReason: null,
    cursor: { schemaVersion: 1, recordIndex: 1 },
    counts: { recordsSeen: 1, cataloged: 1, snapshots: 1, problems: 0 },
    suspension: { reason: 'interrupted', observedAt: '2026-07-30T12:01:00.000Z' },
    createdAt: '2026-07-30T12:00:00.000Z',
    updatedAt: '2026-07-30T12:01:00.000Z'
  };
}

function catalogReassignmentFixture() {
  return {
    importId: 'import-1',
    changed: true,
    previousProfileScopeId: 'profile-main',
    profileScopeId: 'profile-other',
    cursor: { schemaVersion: 1, recordIndex: 0 }
  };
}

function catalogConversationFixture() {
  return {
    schemaVersion: 1,
    identity: catalogIdentity,
    title: 'Catalog fixture conversation',
    route: { kind: 'unverified', claimedConversationId: 'conversation-1' },
    firstObservedAt: '2026-07-30T12:00:00.000Z',
    lastObservedAt: '2026-07-30T12:00:01.000Z',
    latestArchiveRecord: catalogRawRecordRef,
    latestImportedSnapshot: transcriptSnapshotRef
  };
}

function catalogPageFixture() {
  return {
    items: [catalogConversationFixture()],
    nextCursor: catalogCursor2
  };
}

function catalogVerificationFixture() {
  return {
    status: 'verified',
    identity: catalogIdentity,
    canonicalUrl: 'https://chatgpt.com/c/conversation-1',
    evidence: 'direct-navigation'
  };
}

test('mcp server tools/list exposes only the selected core profile', async () => {
  const toolDefinitions = await listedToolDefinitions('core');
  const tools = toolDefinitions.map((tool) => tool.name);
  assert.equal(tools.length, 16);
  assert.ok(tools.includes('agentify_query'));
  assert.ok(tools.includes('agentify_provider_options'));
  assert.ok(tools.includes('agentify_query_transcript'));
  assert.ok(tools.includes('agentify_wait_run'));
  assert.ok(tools.includes('agentify_download_conversation_artifacts'));
  assert.equal(tools.includes('agentify_shutdown'), false);
  assert.equal(tools.includes('agentify_navigate'), false);

  const imageGen = toolDefinitions.find((tool) => tool.name === 'agentify_image_gen');
  assert.ok(imageGen, 'expected agentify_image_gen in the core profile');
  assert.equal(imageGen.inputSchema?.properties?.attachments?.type, 'array');
  assert.equal(imageGen.inputSchema?.properties?.attachments?.items?.type, 'string');
  assert.equal(imageGen.inputSchema?.required?.includes('attachments') || false, false);

  const query = toolDefinitions.find((tool) => tool.name === 'agentify_query');
  assert.equal(query.inputSchema?.properties?.liveSourceId?.type, 'string');
  assert.equal(query.inputSchema?.required?.includes('liveSourceId') || false, false);

  const artifactDownload = toolDefinitions.find((tool) => tool.name === 'agentify_download_conversation_artifacts');
  assert.equal(artifactDownload.inputSchema?.properties?.artifactKeys?.type, 'array');
  assert.equal(artifactDownload.inputSchema?.properties?.artifactKeys?.items?.type, 'string');
  assert.equal(artifactDownload.inputSchema?.required?.includes('artifactKeys'), true);
});

test('mcp conversation read returns artifact metadata without duplicating the complete transcript', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-read-conversation-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-read-conversation-token';
  const serverId = 'mcp-read-conversation-server';
  const hiddenMiddle = 'MIDDLE_MUST_ONLY_EXIST_IN_THE_TRANSCRIPT_FILE';
  const fullText = `${'A'.repeat(25_000)}${hiddenMiddle}${'B'.repeat(25_000)}`;
  const preview = fullText.slice(0, 20_000);
  let requestBody = null;
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/read-conversation') {
      requestBody = await readJsonBody(req);
      return sendJson(res, {
        ok: true,
        tabId: 'tab-read',
        text: fullText,
        preview,
        transcriptPath: '/tmp/agentify/conversation-transcript.md',
        transcriptArtifactId: 'artifact-transcript',
        totalChars: fullText.length,
        totalBytes: Buffer.byteLength(fullText),
        sha256: 'a'.repeat(64),
        servedUrl: 'https://chatgpt.com/c/read-conversation-1',
        complete: true,
        truncated: true,
        previewTruncated: true,
        captureReason: null,
        structuredCaptureReason: null,
        reason: 'max_chars',
        messageCount: 2,
        scrollPasses: 3,
        artifactInventory: { status: 'complete', items: [] }
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-read-conversation-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_read_conversation', arguments: {} });
  } finally {
    await client.close();
  }

  assert.equal(requestBody?.maxChars, 20_000);
  assert.match(result.content[0].text, /^transcriptPath=\/tmp\/agentify\/conversation-transcript\.md/m);
  assert.match(result.content[0].text, /totalChars=50045/);
  assert.match(result.content[0].text, /^servedUrl=https:\/\/chatgpt\.com\/c\/read-conversation-1$/m);
  assert.equal(result.structuredContent.servedUrl, 'https://chatgpt.com/c/read-conversation-1');
  assert.match(result.content[0].text, /preview:/);
  assert.equal(result.structuredContent.transcriptPath, '/tmp/agentify/conversation-transcript.md');
  assert.equal('text' in result.structuredContent, false);
  assert.equal('preview' in result.structuredContent, false);
  assert.equal(JSON.stringify(result).includes(hiddenMiddle), false);
});

// A client can cut the middle out of a long error text, so an incomplete read,
// which is an error, points at its saved file instead of carrying a preview.
test('mcp incomplete conversation read is an error that names its saved file and carries no preview', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-read-incomplete-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-read-incomplete-token';
  const serverId = 'mcp-read-incomplete-server';
  const capturedText = 'CAPTURED_TURN_TEXT_MUST_STAY_IN_THE_FILE';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/read-conversation') {
      await readJsonBody(req);
      return sendJson(res, {
        ok: true,
        tabId: 'tab-read',
        text: capturedText,
        preview: capturedText,
        transcriptPath: '/tmp/agentify/conversation-transcript-incomplete.md',
        totalChars: capturedText.length,
        totalBytes: Buffer.byteLength(capturedText),
        sha256: 'b'.repeat(64),
        servedUrl: 'https://chatgpt.com/c/read-conversation-2',
        complete: false,
        truncated: false,
        previewTruncated: false,
        captureReason: 'conversation_capture_invalid',
        structuredCaptureReason: 'ambiguous_message_overlap',
        reason: 'conversation_capture_invalid',
        messageCount: 10,
        scrollPasses: 2,
        artifactInventory: { status: 'complete', items: [] }
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-read-incomplete-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_read_conversation', arguments: {} });
  } finally {
    await client.close();
  }

  const text = result.content[0].text;
  const lines = text.split('\n');
  assert.equal(result.isError, true);
  assert.equal(lines[0], 'structuredCaptureReason=ambiguous_message_overlap');
  // This reason has no advice: the reason line is followed by the metadata.
  assert.match(lines[1], /^transcriptPath=/);
  assert.ok(!('next' in result.structuredContent));
  assert.match(text, /^transcriptPath=\/tmp\/agentify\/conversation-transcript-incomplete\.md$/m);
  assert.match(text, /^complete=false$/m);
  assert.match(text, /saved at transcriptPath is incomplete/);
  assert.doesNotMatch(text, /preview:/);
  assert.equal(text.includes(capturedText), false);
  assert.equal(result.structuredContent.complete, false);
  assert.equal(result.structuredContent.transcriptPath, '/tmp/agentify/conversation-transcript-incomplete.md');
});

async function callReadConversationTool(t, payload) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-read-reason-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-read-reason-token';
  const serverId = 'mcp-read-reason-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/read-conversation') {
      await readJsonBody(req);
      return sendJson(res, payload);
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-read-reason-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await client.callTool({ name: 'agentify_read_conversation', arguments: {} });
  } finally {
    await client.close();
  }
}

function incompleteReadPayload({ structuredCaptureReason, captureReason }) {
  return {
    ok: true,
    tabId: 'tab-read',
    text: 'User\nPartial',
    preview: 'User\nPartial',
    transcriptPath: '/tmp/agentify/conversation-transcript-reason.md',
    totalChars: 12,
    complete: false,
    truncated: true,
    previewTruncated: false,
    captureReason,
    reason: captureReason,
    structuredCaptureReason
  };
}

// Codex shows the model only structuredContent, so the advice is there too.
test('mcp incomplete read while ChatGPT is generating leads with the reason and says to wait', async (t) => {
  const result = await callReadConversationTool(t, incompleteReadPayload({
    structuredCaptureReason: 'conversation_generation_active',
    captureReason: 'conversation_capture_invalid'
  }));

  const lines = result.content[0].text.split('\n');
  assert.equal(result.isError, true);
  assert.equal(lines[0], 'structuredCaptureReason=conversation_generation_active');
  assert.match(lines[1], /still generating a reply/);
  assert.match(lines[1], /then read again/);
  assert.match(lines[1], /agentify_wait_run/);
  assert.equal(result.structuredContent.next, lines[1]);
});

test('mcp incomplete read missing the opening turn leads with the reason and points at the export import', async (t) => {
  const result = await callReadConversationTool(t, incompleteReadPayload({
    structuredCaptureReason: 'conversation_leading_turn_missing',
    captureReason: 'leading_turn_missing'
  }));

  const lines = result.content[0].text.split('\n');
  assert.equal(result.isError, true);
  assert.equal(lines[0], 'structuredCaptureReason=conversation_leading_turn_missing');
  assert.match(lines[1], /never served the opening turn/);
  assert.match(lines[1], /agentify_import_selected_chatgpt_export/);
  assert.equal(result.structuredContent.next, lines[1]);
});

test('mcp retry passes a replacement mode intent to the app, and omits it when not given', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-retry-mode-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-retry-mode-token';
  const serverId = 'mcp-retry-mode-server';
  const retryBodies = [];
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/retry') {
      retryBodies.push(await readJsonBody(req));
      return sendJson(res, { ok: true, async: true, runId: `retry-${retryBodies.length}` });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'operations'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-retry-mode-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    await client.callTool({ name: 'agentify_retry_run', arguments: { runId: 'failed-run', modeIntent: 'thinking', fireAndForget: true } });
    await client.callTool({ name: 'agentify_retry_run', arguments: { runId: 'failed-run', fireAndForget: true } });
  } finally {
    await client.close();
  }

  assert.equal(retryBodies[0].modeIntent, 'thinking');
  assert.equal('modeIntent' in retryBodies[1], false);
});

test('mcp page read keeps plain text and exposes resolved tab provenance', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-read-page-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-read-page-token';
  const serverId = 'mcp-read-page-server';
  let requestBody = null;
  const readPageBodies = [];
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/read-page') {
      requestBody = await readJsonBody(req);
      readPageBodies.push(requestBody);
      return sendJson(res, {
        ok: true,
        tabId: 'tab-provenance',
        key: 'provenance-key',
        servedUrl: 'https://chatgpt.com/c/provenance-conversation',
        text: 'page text from the resolved tab',
        truncated: false,
        totalChars: 29
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-read-page-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  let optedUp;
  try {
    await client.connect(transport);
    result = await client.callTool({
      name: 'agentify_read_page',
      arguments: { tabId: 'tab-provenance', key: 'provenance-key' }
    });
    optedUp = await client.callTool({
      name: 'agentify_read_page',
      arguments: { tabId: 'tab-provenance', key: 'provenance-key', maxChars: 150_000 }
    });
  } finally {
    await client.close();
  }

  assert.equal(readPageBodies[0].maxChars, 20_000);
  assert.equal(readPageBodies[1].maxChars, 150_000);
  assert.equal(requestBody?.tabId, 'tab-provenance');
  assert.equal(requestBody?.key, 'provenance-key');
  assert.equal(result.content[0].text, 'page text from the resolved tab');
  assert.equal(result.structuredContent.tabId, 'tab-provenance');
  assert.equal(result.structuredContent.key, 'provenance-key');
  assert.equal(result.structuredContent.servedUrl, 'https://chatgpt.com/c/provenance-conversation');
  // A structured-only client must see the text too, not a bare totalChars length.
  assert.equal(result.structuredContent.text, 'page text from the resolved tab');
  assert.equal(result.structuredContent.truncated, false);
  assert.equal(result.structuredContent.totalChars, 29);
  assert.equal(result.isError || false, false);
});

test('mcp wait timeout returns the latest diagnostic snapshot without mutating the run', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-wait-timeout-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-wait-timeout-token';
  const serverId = 'mcp-wait-timeout-server';
  let waitCalls = 0;
  const run = {
    id: 'run-wait-timeout',
    kind: 'query',
    status: 'running',
    phase: 'reconciling_response',
    revision: 4,
    responseDebug: {
      version: 1,
      softDeadlineMs: 1_000,
      reconcileGraceMs: 500,
      hardDeadlineMs: 1_500,
      elapsedMs: 1_200,
      count: 0
    }
  };
  const completedRun = {
    ...run,
    status: 'success',
    phase: 'completed',
    revision: 5
  };
  let getCalls = 0;
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/wait') {
      waitCalls += 1;
      await readJsonBody(req);
      return sendJson(res, { ok: true, run });
    }
    if (req.url === '/runs/get') {
      getCalls += 1;
      await readJsonBody(req);
      return sendJson(res, { ok: true, run: completedRun });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-wait-timeout-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({
      name: 'agentify_wait_run',
      arguments: { runId: run.id, timeoutMs: 20 }
    });
  } finally {
    await client.close();
  }

  assert.equal(waitCalls > 0, true);
  assert.equal(getCalls, 1);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.waitTimedOut, true);
  assert.equal(result.structuredContent.run.status, 'success');
  assert.equal(result.structuredContent.run.responseDebug.count, 0);
  assert.match(result.content[0].text, /^waitTimedOut=true/m);
  assert.match(result.content[0].text, /phase=completed/);
});

test('mcp wait_run defaults to a bounded output preview and forwards explicit opt-ups', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-wait-preview-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-wait-preview-token';
  const serverId = 'mcp-wait-preview-server';
  const fullOutput = `${'X'.repeat(2_500)}MIDDLE_SENTINEL`;
  const waitBodies = [];
  const receipt = {
    version: 1,
    kind: 'assistant-response',
    responsePath: '/tmp/agentify/runs/run-preview/response.md',
    responseSha256: 'a'.repeat(64),
    capturedAt: 1_700_000_000_000
  };
  const run = {
    id: 'run-wait-preview',
    kind: 'query',
    status: 'success',
    phase: 'completed',
    revision: 3,
    completionReceipt: receipt,
    outputManifest: { responsePath: receipt.responsePath },
    responseDebug: { version: 1, count: 0 },
    recovery: { status: 'complete', reason: 'structured_conversation_capture' }
  };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/wait') {
      const body = await readJsonBody(req);
      waitBodies.push(body);
      const cap = Number(body.maxOutputChars) || 200_000;
      if (body.includeOutputText === false) return sendJson(res, { ok: true, run });
      return sendJson(res, {
        ok: true,
        run,
        outputText: fullOutput.slice(0, cap),
        outputTruncated: fullOutput.length > cap,
        maxOutputChars: cap,
        outputPath: receipt.responsePath
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-wait-preview-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  let optedUp;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: run.id } });
    optedUp = await client.callTool({
      name: 'agentify_wait_run',
      arguments: { runId: run.id, maxOutputChars: 200_000 }
    });
  } finally {
    await client.close();
  }

  assert.equal(waitBodies[0].maxOutputChars, 2_000);
  assert.equal(waitBodies[0].includeOutputText, true);
  assert.equal(result.isError || false, false);
  assert.equal(result.structuredContent.outputText.length, 2_000);
  assert.match(result.content[0].text, /\[output truncated at 2000 chars\]/);
  assert.match(result.content[0].text, /outputPath=\/tmp\/agentify\/runs\/run-preview\/response\.md/);
  assert.equal(JSON.stringify(result).includes('MIDDLE_SENTINEL'), false);
  assert.equal(waitBodies[1].maxOutputChars, 200_000);
  assert.equal(optedUp.structuredContent.outputText.length, fullOutput.length);
  assert.equal(JSON.stringify(optedUp).includes('MIDDLE_SENTINEL'), true);
  assert.doesNotMatch(result.content[0].text, /responseDebug=/);
  assert.doesNotMatch(result.content[0].text, /recovery=/);
  assert.equal(result.structuredContent.run.responseDebug.count, 0);
  assert.equal(result.structuredContent.run.recovery.reason, 'structured_conversation_capture');
});

test('mcp wait_run keeps diagnostics in the text only for non-success outcomes', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-wait-diagnostics-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-wait-diagnostics-token';
  const serverId = 'mcp-wait-diagnostics-server';
  const run = {
    id: 'run-wait-error',
    kind: 'query',
    status: 'error',
    phase: 'failed',
    revision: 2,
    label: 'provider-error',
    responseDebug: { version: 1, count: 0, elapsedMs: 1_200 },
    recovery: { status: 'failed', reason: 'assistant_capture_failed' }
  };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/wait') {
      await readJsonBody(req);
      return sendJson(res, { ok: true, run });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-wait-diagnostics-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: run.id } });
  } finally {
    await client.close();
  }

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /status=error/);
  assert.match(result.content[0].text, /responseDebug=/);
  assert.match(result.content[0].text, /recovery=/);
  assert.equal(result.structuredContent.run.responseDebug.elapsedMs, 1_200);
});

test('mcp query forwards an optional live continuation binding through real stdio and preserves generic queries', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-live-continuation-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const token = 'mcp-live-continuation-token';
  const serverId = 'mcp-live-continuation-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    if (req.url === '/query') {
      return sendJson(res, {
        ok: true,
        tabId: 'tab-thread',
        runId: `run-${requests.length}`,
        result: {
          text: 'receipt-backed reply',
          codeBlocks: [],
          meta: null,
          recovery: {
            status: 'complete',
            reason: 'structured_conversation_capture',
            assistantCount: 1,
            advanced: true
          }
        }
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-live-continuation-test', version: '1.0.0' }, { capabilities: {} });
  let continued;
  let generic;
  const malformed = [];
  try {
    await client.connect(transport);
    continued = await client.callTool({
      name: 'agentify_query',
      arguments: {
        liveSourceId: 'source-1',
        key: 'thread-key',
        chatUrl: 'https://chatgpt.com/c/conversation-1',
        prompt: 'Harmless continuation'
      }
    });
    generic = await client.callTool({
      name: 'agentify_query',
      arguments: { key: 'ordinary-key', prompt: 'Ordinary query' }
    });
    for (const key of [' thread-key ', 'thread-key\n']) {
      malformed.push(await client.callTool({
        name: 'agentify_query',
        arguments: {
          liveSourceId: 'source-1',
          key,
          chatUrl: 'https://chatgpt.com/c/conversation-1',
          prompt: 'Must not reach HTTP'
        }
      }));
    }
  } finally {
    await client.close();
  }

  assert.equal(continued.isError, undefined);
  assert.equal(continued.content[0].text, 'receipt-backed reply');
  assert.equal(continued.structuredContent.recovery.reason, 'structured_conversation_capture');
  assert.equal(generic.isError, undefined);
  assert.equal(malformed.every(({ isError }) => isError === true), true);
  for (const result of malformed) assert.match(result.content[0].text, /conversation-not-live-bound/);
  assert.equal(requests.length, 2);
  // Each query carries a run id the MCP server chose, so a dropped connection can name it.
  assert.match(requests[0].body?.runId || '', /^[0-9a-f-]{36}$/);
  assert.deepEqual(requests[0], {
    method: 'POST',
    path: '/query',
    authorization: `Bearer ${token}`,
    body: {
      source: 'mcp',
      runId: requests[0].body.runId,
      key: 'thread-key',
      chatUrl: 'https://chatgpt.com/c/conversation-1',
      liveSourceId: 'source-1',
      prompt: 'Harmless continuation',
      attachments: [],
      contextPaths: [],
      timeoutMs: 10 * 60_000
    }
  });
  assert.equal(Object.hasOwn(requests[1].body, 'liveSourceId'), false);
  assert.equal(requests[1].body.key, 'ordinary-key');
  assert.equal(requests[1].body.prompt, 'Ordinary query');
});

test('mcp sync query carries the response text exactly once', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-single-copy-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-single-copy-token';
  const serverId = 'mcp-single-copy-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      await readJsonBody(req);
      return sendJson(res, {
        ok: true,
        tabId: 'tab-single-copy',
        runId: 'run-single-copy',
        result: {
          text: 'full response text',
          codeBlocks: [{ language: 'js', code: 'console.log(1)' }],
          meta: { completionEvidence: 'assistant-node' },
          recovery: null
        },
        providerMessageId: 'msg-9',
        transcript: { state: 'ready', snapshotPath: '/tmp/agentify/runs/run-single-copy/snapshot.json' },
        packedContext: { summary: { files: 2, chars: 100 }, chunks: ['PACKED_CONTEXT_SENTINEL'] },
        packedContextSummary: { files: 2, chars: 100 },
        bundle: { name: 'bundle-a' }
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-single-copy-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_query', arguments: { key: 'single-copy', prompt: 'P' } });
  } finally {
    await client.close();
  }

  assert.equal(result.isError || false, false);
  assert.equal(result.content[0].text, 'full response text');
  assert.equal(result.content[1].text, 'transcript=/tmp/agentify/runs/run-single-copy/snapshot.json\nturn=msg-9');
  assert.equal(result.structuredContent.providerMessageId, 'msg-9');
  assert.equal(result.structuredContent.transcript.state, 'ready');
  assert.equal(result.structuredContent.transcript.snapshotPath, '/tmp/agentify/runs/run-single-copy/snapshot.json');
  assert.equal(result.structuredContent.tabId, 'tab-single-copy');
  assert.equal(result.structuredContent.runId, 'run-single-copy');
  assert.equal(result.structuredContent.meta.completionEvidence, 'assistant-node');
  assert.equal(result.structuredContent.packedContextSummary.files, 2);
  assert.equal(result.structuredContent.bundle.name, 'bundle-a');
  assert.equal('text' in result.structuredContent, false);
  assert.equal('codeBlocks' in result.structuredContent, false);
  assert.equal('packedContext' in result.structuredContent, false);
  assert.equal(JSON.stringify(result).includes('console.log'), false);
  assert.equal(JSON.stringify(result).includes('PACKED_CONTEXT_SENTINEL'), false);
});

test('mcp query states truncated files and capped limits in a text block', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-context-notice-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-context-notice-token';
  const serverId = 'mcp-context-notice-server';
  const packedContextSummary = {
    truncatedCount: 1,
    truncatedFiles: [{ path: 'plan.md', inlinedChars: 20000, fileBytes: 78806 }],
    clampedLimits: { maxContextChunkChars: { requested: 90000, applied: 20000 } }
  };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      const body = await readJsonBody(req);
      if (body.fireAndForget) {
        return sendJson(res, { ok: true, async: true, tabId: 'tab-notice', runId: 'run-async', queryId: 'run-async', packedContextSummary });
      }
      return sendJson(res, { ok: true, tabId: 'tab-notice', runId: 'run-sync', result: { text: 'answer', meta: null, recovery: null }, packedContextSummary });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-context-notice-test', version: '1.0.0' }, { capabilities: {} });

  let syncResult;
  let asyncResult;
  try {
    await client.connect(transport);
    syncResult = await client.callTool({ name: 'agentify_query', arguments: { key: 'notice', prompt: 'P' } });
    asyncResult = await client.callTool({ name: 'agentify_query', arguments: { key: 'notice', prompt: 'P', fireAndForget: true } });
  } finally {
    await client.close();
  }

  const notice = 'context_truncated=plan.md sent_chars=20000 file_bytes=78806\ncontext_limit_capped=maxContextChunkChars requested=90000 applied=20000';
  assert.equal(syncResult.content[0].text, 'answer');
  assert.equal(syncResult.content.at(-1).text, notice);
  assert.match(asyncResult.content[0].text, /^Query submitted\. runId=run-async\./);
  assert.equal(asyncResult.content[1].text, notice);
});

test('mcp query and wait_run state an incomplete prompt delivery in text', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-prompt-delivery-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-prompt-delivery-token';
  const serverId = 'mcp-prompt-delivery-server';
  const promptDelivery = { checked: true, complete: false, missingLineCount: 1, firstMissingLine: '- verifiable judgment: a decision' };
  const receipt = {
    version: 1,
    kind: 'assistant-response',
    responsePath: '/tmp/agentify/runs/run-delivery/response.md',
    responseSha256: 'b'.repeat(64),
    capturedAt: 1_700_000_000_000
  };
  const run = {
    id: 'run-delivery',
    kind: 'query',
    status: 'success',
    phase: 'completed',
    revision: 3,
    label: 'Response received (prompt incomplete)',
    completionReceipt: receipt,
    outputManifest: { responsePath: receipt.responsePath },
    promptDelivery
  };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      await readJsonBody(req);
      return sendJson(res, { ok: true, tabId: 'tab-delivery', runId: 'run-delivery', result: { text: 'answer', meta: { promptDelivery }, recovery: null } });
    }
    if (req.url === '/runs/wait') {
      await readJsonBody(req);
      return sendJson(res, { ok: true, run, outputText: 'answer', outputTruncated: false, maxOutputChars: 2_000, outputPath: receipt.responsePath });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-prompt-delivery-test', version: '1.0.0' }, { capabilities: {} });

  let queryResult;
  let waitResult;
  try {
    await client.connect(transport);
    queryResult = await client.callTool({ name: 'agentify_query', arguments: { key: 'delivery', prompt: 'P' } });
    waitResult = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: 'run-delivery' } });
  } finally {
    await client.close();
  }

  const notice = 'prompt_delivery_incomplete missing_lines=1 first_missing_line="- verifiable judgment: a decision"';
  assert.equal(queryResult.content[0].text, 'answer');
  assert.equal(queryResult.content.at(-1).text, notice);
  assert.equal(waitResult.isError || false, false);
  const waitLines = waitResult.content[0].text.split('\n');
  assert.ok(waitLines.includes(notice));
  // The notice rides above the label so a caller skimming the first lines of
  // the wait result cannot read the run as clean.
  assert.ok(waitLines.indexOf(notice) < waitLines.indexOf('label=Response received (prompt incomplete)'));
});

test('mcp query surfaces the stable live-continuation guard error through real stdio', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-live-continuation-error-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const token = 'mcp-live-continuation-error-token';
  const serverId = 'mcp-live-continuation-error-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    if (req.url === '/query') {
      return sendJsonStatus(res, 409, { error: 'conversation-not-live-bound' });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-live-continuation-error-test', version: '1.0.0' }, { capabilities: {} });
  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({
      name: 'agentify_query',
      arguments: {
        liveSourceId: 'source-1',
        key: 'thread-key',
        chatUrl: 'https://chatgpt.com/c/conversation-1',
        prompt: 'Harmless continuation'
      }
    });
  } finally {
    await client.close();
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, `Bearer ${token}`);
  assert.equal(requests[0].body.liveSourceId, 'source-1');
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'conversation-not-live-bound');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('PRIVATE'), false);
  assert.equal(serialized.includes('/Users/'), false);
  assert.equal(serialized.includes('<div'), false);
});

test('mcp query reports where prompt staging went wrong through real stdio', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-prompt-staging-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-prompt-staging-token';
  const serverId = 'mcp-prompt-staging-server';
  const detail = 'The composer text did not match the requested prompt on line 3, starting at " Second line". No prompt was sent.';
  const promptStaging = { expectedChars: 6578, stagedChars: 6578, firstDifference: { at: 812, line: 3 } };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      await readJsonBody(req);
      return sendJsonStatus(res, 409, { error: 'prompt_staging_failed', detail, promptStaging, data: { ...promptStaging, firstDifference: { at: 812, line: 3, expected: ' Second line' } } });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-prompt-staging-test', version: '1.0.0' }, { capabilities: {} });
  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_query', arguments: { key: 'staging', prompt: 'First line\n\nSecond line' } });
  } finally {
    await client.close();
  }

  assert.equal(result.isError, true);
  assert.deepEqual(result.content[0].text.split('\n'), [
    'prompt_staging_failed',
    `detail=${detail}`,
    `promptStaging=${JSON.stringify(promptStaging)}`
  ]);
});

test('mcp server tools/list composes profiles without duplicate tools', async () => {
  const tools = await listedTools('core,browser');
  assert.equal(tools.length, new Set(tools).size);
  assert.ok(tools.includes('agentify_query'));
  assert.ok(tools.includes('agentify_navigate'));
  assert.equal(tools.includes('agentify_shutdown'), false);
});

test('mcp server library profile exposes the exact twelve catalog and transcript schemas', async () => {
  const definitions = await listedToolDefinitions('library');
  assert.deepEqual(definitions.map(({ name }) => name), [
    'agentify_query_transcript',
    'agentify_import_selected_chatgpt_export',
    'agentify_import_chatgpt_export',
    'agentify_list_chatgpt_imports',
    'agentify_reassign_chatgpt_import',
    'agentify_verify_catalog_conversation',
    'agentify_list_chatgpt_catalog',
    'agentify_track_transcript',
    'agentify_sync_transcript',
    'agentify_list_transcripts',
    'agentify_get_transcript',
    'agentify_forget_transcript'
  ]);

  const byName = new Map(definitions.map((definition) => [definition.name, definition.inputSchema]));
  const openPicker = byName.get('agentify_import_selected_chatgpt_export');
  assert.deepEqual(Object.keys(openPicker.properties), ['profileScopeId']);
  assert.deepEqual(openPicker.required, ['profileScopeId']);
  assert.equal(openPicker.additionalProperties, false);

  const importExport = byName.get('agentify_import_chatgpt_export');
  assert.deepEqual(Object.keys(importExport.properties).sort(), ['grantId', 'profileScopeId']);
  assert.deepEqual([...importExport.required].sort(), ['grantId', 'profileScopeId']);
  assert.equal(importExport.additionalProperties, false);

  const listImports = byName.get('agentify_list_chatgpt_imports');
  assert.deepEqual(listImports.properties, {});
  assert.equal(listImports.additionalProperties, false);

  const reassignImport = byName.get('agentify_reassign_chatgpt_import');
  assert.deepEqual(Object.keys(reassignImport.properties).sort(), ['confirm', 'importId', 'newProfileScopeId']);
  assert.deepEqual([...reassignImport.required].sort(), ['confirm', 'importId', 'newProfileScopeId']);
  assert.equal(reassignImport.additionalProperties, false);
  assert.equal(reassignImport.properties.confirm.const, true);

  const verifyCatalog = byName.get('agentify_verify_catalog_conversation');
  assert.deepEqual(Object.keys(verifyCatalog.properties).sort(), ['identity', 'key']);
  assert.deepEqual([...verifyCatalog.required].sort(), ['identity', 'key']);
  assert.equal(verifyCatalog.additionalProperties, false);
  assert.equal(verifyCatalog.properties.identity.additionalProperties, false);
  assert.deepEqual(
    [...verifyCatalog.properties.identity.required].sort(),
    ['profileScopeId', 'provider', 'providerConversationId']
  );

  const listCatalog = byName.get('agentify_list_chatgpt_catalog');
  assert.deepEqual(Object.keys(listCatalog.properties).sort(), ['cursor', 'limit', 'profileScopeId']);
  assert.equal(listCatalog.required, undefined);
  assert.equal(listCatalog.additionalProperties, false);

  const track = byName.get('agentify_track_transcript');
  assert.deepEqual(Object.keys(track.properties).sort(), ['key', 'label', 'profileScopeId', 'tags']);
  assert.deepEqual([...track.required].sort(), ['key', 'label', 'profileScopeId', 'tags']);
  assert.equal(track.additionalProperties, false);

  const sync = byName.get('agentify_sync_transcript');
  assert.deepEqual(Object.keys(sync.properties), ['sourceId']);
  assert.deepEqual(sync.required, ['sourceId']);
  assert.equal(sync.additionalProperties, false);

  const list = byName.get('agentify_list_transcripts');
  assert.deepEqual(list.properties, {});
  assert.equal(list.additionalProperties, false);

  const get = byName.get('agentify_get_transcript');
  assert.deepEqual(Object.keys(get.properties).sort(), ['cursor', 'identity', 'includePaths', 'limit', 'snapshot']);
  assert.deepEqual(get.required, ['identity']);
  assert.equal(get.additionalProperties, false);
  assert.equal(get.properties.identity.additionalProperties, false);
  assert.equal(get.properties.snapshot.additionalProperties, false);
  assert.equal(get.properties.cursor.additionalProperties, false);

  const forget = byName.get('agentify_forget_transcript');
  assert.deepEqual(Object.keys(forget.properties).sort(), ['confirm', 'sourceId']);
  assert.deepEqual([...forget.required].sort(), ['confirm', 'sourceId']);
  assert.equal(forget.additionalProperties, false);
  assert.equal(forget.properties.confirm.const, true);
});

test('mcp catalog tools forward authenticated HTTP through the real stdio server', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-catalog-state-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const token = 'mcp-catalog-test-token';
  const serverId = 'mcp-catalog-test-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    if (req.url === '/catalog/export-grant') {
      return sendJson(res, body.profileScopeId === 'profile-cancel'
        ? { status: 'cancelled' }
        : exportGrantFixture());
    }
    if (req.url === '/catalog/import') return sendJson(res, catalogImportFixture());
    if (req.url === '/catalog/imports') {
      return sendJson(res, { items: [catalogImportSummaryFixture()], truncated: false });
    }
    if (req.url === '/catalog/reassign') return sendJson(res, catalogReassignmentFixture());
    if (req.url === '/catalog/verify') return sendJson(res, catalogVerificationFixture());
    if (req.url?.startsWith('/catalog/list')) return sendJson(res, catalogPageFixture());
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'library'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-catalog-test', version: '1.0.0' }, { capabilities: {} });
  const results = {};
  try {
    await client.connect(transport);
    results.selectedImport = await client.callTool({
      name: 'agentify_import_selected_chatgpt_export',
      arguments: { profileScopeId: 'profile-main' }
    });
    results.cancelledImport = await client.callTool({
      name: 'agentify_import_selected_chatgpt_export',
      arguments: { profileScopeId: 'profile-cancel' }
    });
    results.import = await client.callTool({
      name: 'agentify_import_chatgpt_export',
      arguments: { grantId: 'grant-stdio-1', profileScopeId: 'profile-main' }
    });
    results.imports = await client.callTool({ name: 'agentify_list_chatgpt_imports', arguments: {} });
    results.reassign = await client.callTool({
      name: 'agentify_reassign_chatgpt_import',
      arguments: { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: true }
    });
    results.verify = await client.callTool({
      name: 'agentify_verify_catalog_conversation',
      arguments: { identity: catalogIdentity, key: 'catalog-verification' }
    });
    results.list = await client.callTool({
      name: 'agentify_list_chatgpt_catalog',
      arguments: { profileScopeId: maxCatalogProfileScopeId, cursor: catalogCursor1, limit: 1 }
    });
    results.extraImportField = await client.callTool({
      name: 'agentify_import_chatgpt_export',
      arguments: {
        grantId: 'grant-stdio-2',
        profileScopeId: 'profile-main',
        archivePath: '/Users/private/export.zip'
      }
    });
    results.invalidGrant = await client.callTool({
      name: 'agentify_import_chatgpt_export',
      arguments: { grantId: 'not-a-grant', profileScopeId: 'profile-main' }
    });
    results.invalidVerificationKey = await client.callTool({
      name: 'agentify_verify_catalog_conversation',
      arguments: { identity: catalogIdentity, key: ' padded ' }
    });
  } finally {
    await client.close();
  }

  assert.deepEqual(requests, [
    {
      method: 'POST',
      path: '/catalog/export-grant',
      authorization: `Bearer ${token}`,
      body: { profileScopeId: 'profile-main' }
    },
    {
      method: 'POST',
      path: '/catalog/import',
      authorization: `Bearer ${token}`,
      body: { grantId: 'grant-stdio-picker', profileScopeId: 'profile-main' }
    },
    {
      method: 'POST',
      path: '/catalog/export-grant',
      authorization: `Bearer ${token}`,
      body: { profileScopeId: 'profile-cancel' }
    },
    {
      method: 'POST',
      path: '/catalog/import',
      authorization: `Bearer ${token}`,
      body: { grantId: 'grant-stdio-1', profileScopeId: 'profile-main' }
    },
    {
      method: 'GET',
      path: '/catalog/imports',
      authorization: `Bearer ${token}`,
      body: undefined
    },
    {
      method: 'POST',
      path: '/catalog/reassign',
      authorization: `Bearer ${token}`,
      body: { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: true }
    },
    {
      method: 'POST',
      path: '/catalog/verify',
      authorization: `Bearer ${token}`,
      body: { identity: catalogIdentity, key: 'catalog-verification' }
    },
    {
      method: 'GET',
      path: `/catalog/list?profileScopeId=${maxCatalogProfileScopeId}&cursor=${catalogCursor1}&limit=1`,
      authorization: `Bearer ${token}`,
      body: undefined
    }
  ]);
  assert.equal(results.selectedImport.content[0].text, 'status=complete importId=import-1 records=1 snapshots=1 problems=0');
  assert.deepEqual(results.selectedImport.structuredContent, catalogImportFixture());
  assert.equal(results.cancelledImport.content[0].text, 'status=cancelled');
  assert.deepEqual(results.cancelledImport.structuredContent, { status: 'cancelled' });
  assert.equal(results.import.content[0].text, 'status=complete importId=import-1 records=1 snapshots=1 problems=0');
  assert.deepEqual(results.import.structuredContent, catalogImportFixture());
  assert.equal(results.imports.content[0].text, 'count=1 partial=1 suspended=1');
  assert.deepEqual(results.imports.structuredContent, {
    items: [catalogImportSummaryFixture()],
    truncated: false
  });
  assert.equal(results.reassign.content[0].text, 'importId=import-1 status=reassigned');
  assert.deepEqual(results.reassign.structuredContent, catalogReassignmentFixture());
  assert.equal(results.verify.content[0].text, 'status=verified');
  assert.deepEqual(results.verify.structuredContent, catalogVerificationFixture());
  assert.equal(results.list.content[0].text, 'count=1 nextCursor=available');
  assert.deepEqual(results.list.structuredContent, catalogPageFixture());
  assert.equal(results.extraImportField.isError, true);
  assert.equal(results.invalidGrant.isError, true);
  assert.equal(results.invalidVerificationKey.isError, true);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes('grant-stdio-picker'), false);
  assert.equal(serialized.includes('/Users/private'), false);
  assert.equal(serialized.includes('export.zip'), false);
});

test('mcp catalog tools fail closed and redact malformed or private HTTP responses', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-catalog-redaction-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-catalog-redaction-token';
  const serverId = 'mcp-catalog-redaction-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    if (req.url === '/catalog/export-grant') {
      return sendJson(res, { ...exportGrantFixture(), archivePath: '/Users/private/export.zip' });
    }
    if (req.url === '/catalog/import' && body.grantId === 'grant-malformed-200') {
      return sendJson(res, {
        ...catalogImportFixture(),
        archivePath: '/Users/private/export.zip',
        transcript: 'PRIVATE TRANSCRIPT BODY'
      });
    }
    if (req.url === '/catalog/import' && body.grantId === 'grant-private-error') {
      return sendJsonStatus(res, 500, {
        error: 'internal_error',
        message: 'PRIVATE EXCEPTION /Users/private/export.zip',
        data: { transcript: 'PRIVATE TRANSCRIPT BODY' }
      });
    }
    if (req.url === '/catalog/import' && body.grantId === 'grant-inspection-error') {
      return sendJsonStatus(res, 500, { error: 'catalog_import_inspection_failed' });
    }
    if (req.url === '/catalog/import' && body.grantId === 'grant-capacity-error') {
      return sendJsonStatus(res, 409, { error: 'catalog_import_capacity_required' });
    }
    if (req.url === '/catalog/verify' && body.key === 'tab-busy') {
      return sendJsonStatus(res, 409, { error: 'tab_busy' });
    }
    if (req.url === '/catalog/verify' && body.key === 'identity-mismatch') {
      return sendJson(res, {
        status: 'verified',
        identity: { ...catalogIdentity, providerConversationId: 'conversation-2' },
        canonicalUrl: 'https://chatgpt.com/c/conversation-2',
        evidence: 'direct-navigation'
      });
    }
    if (req.url === '/catalog/verify' && body.key === 'missing-safe') {
      return sendJsonStatus(res, 404, { error: 'catalog_conversation_not_found' });
    }
    if (req.url?.startsWith('/catalog/list')) {
      return sendJson(res, {
        ...catalogPageFixture(),
        archivePath: '/Users/private/export.zip',
        transcript: 'PRIVATE TRANSCRIPT BODY'
      });
    }
    if (req.url === '/catalog/imports') {
      return sendJson(res, {
        items: [{ ...catalogImportSummaryFixture(), archivePath: '/Users/private/export.zip' }],
        truncated: false
      });
    }
    if (req.url === '/catalog/reassign') {
      return sendJson(res, { ...catalogReassignmentFixture(), importId: 'import-other' });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'library'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-catalog-redaction-test', version: '1.0.0' }, { capabilities: {} });
  const results = [];
  try {
    await client.connect(transport);
    for (const grantId of [
      'grant-malformed-200',
      'grant-private-error',
      'grant-inspection-error',
      'grant-capacity-error'
    ]) {
      results.push(await client.callTool({
        name: 'agentify_import_chatgpt_export',
        arguments: { grantId, profileScopeId: 'profile-main' }
      }));
    }
    for (const key of ['identity-mismatch', 'missing-safe', 'tab-busy']) {
      results.push(await client.callTool({
        name: 'agentify_verify_catalog_conversation',
        arguments: { identity: catalogIdentity, key }
      }));
    }
    results.push(await client.callTool({
      name: 'agentify_list_chatgpt_catalog',
      arguments: { profileScopeId: 'profile-main' }
    }));
    results.push(await client.callTool({
      name: 'agentify_import_selected_chatgpt_export',
      arguments: { profileScopeId: 'profile-main' }
    }));
    results.push(await client.callTool({ name: 'agentify_list_chatgpt_imports', arguments: {} }));
    results.push(await client.callTool({
      name: 'agentify_reassign_chatgpt_import',
      arguments: { importId: 'import-1', newProfileScopeId: 'profile-other', confirm: true }
    }));
  } finally {
    await client.close();
  }

  assert.equal(results.every(({ isError }) => isError === true), true);
  assert.match(results[0].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[1].content[0].text, /transcript_mcp_request_failed/);
  assert.match(results[2].content[0].text, /catalog_import_inspection_failed/);
  assert.match(results[3].content[0].text, /catalog_import_capacity_required/);
  assert.match(results[4].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[5].content[0].text, /catalog_conversation_not_found/);
  assert.match(results[6].content[0].text, /tab_busy/);
  assert.match(results[7].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[8].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[9].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[10].content[0].text, /transcript_mcp_response_invalid/);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes('PRIVATE'), false);
  assert.equal(serialized.includes('/Users/private'), false);
  assert.equal(serialized.includes('export.zip'), false);
});

test('mcp transcript tools forward authenticated HTTP and return only safe metadata', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-transcript-state-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const token = 'mcp-transcript-test-token';
  const serverId = 'mcp-transcript-test-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body });
    if (req.url === '/transcripts/track') return sendJson(res, transcriptSourceFixture());
    if (req.url === '/transcripts/sync') {
      return sendJson(res, body.sourceId === 'source-image-only'
        ? transcriptPartialSyncFixture(body.sourceId)
        : transcriptSyncFixture());
    }
    if (req.url === '/transcripts/list') return sendJson(res, [transcriptSourceFixture({ complete: true })]);
    if (req.url === '/transcripts/get') return sendJson(res, transcriptPageFixture());
    if (req.url === '/transcripts/forget') {
      return sendJson(res, {
        sourceId: 'source-1',
        recoverable: true,
        recoveryLocation: 'local-trash/deleted-1',
        forgottenAt: '2026-07-30T12:01:00.000Z'
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'library'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-transcript-test', version: '1.0.0' }, { capabilities: {} });
  const results = {};
  try {
    await client.connect(transport);
    results.track = await client.callTool({
      name: 'agentify_track_transcript',
      arguments: { label: 'Local label', tags: ['acceptance'], key: 'thread-key', profileScopeId: 'profile-main' }
    });
    results.sync = await client.callTool({
      name: 'agentify_sync_transcript',
      arguments: { sourceId: 'source-1' }
    });
    results.partialSync = await client.callTool({
      name: 'agentify_sync_transcript',
      arguments: { sourceId: 'source-image-only' }
    });
    results.list = await client.callTool({ name: 'agentify_list_transcripts', arguments: {} });
    results.get = await client.callTool({
      name: 'agentify_get_transcript',
      arguments: {
        identity: {
          provider: 'chatgpt',
          profileScopeId: 'profile-main',
          providerConversationId: 'conversation-1'
        },
        limit: 2
      }
    });
    results.forget = await client.callTool({
      name: 'agentify_forget_transcript',
      arguments: { sourceId: 'source-1', confirm: true }
    });
    results.extraTrackField = await client.callTool({
      name: 'agentify_track_transcript',
      arguments: {
        label: 'PRIVATE INVALID LABEL',
        tags: [],
        key: 'thread-key',
        profileScopeId: 'profile-main',
        tabId: 'not-in-contract'
      }
    });
    results.unconfirmedForget = await client.callTool({
      name: 'agentify_forget_transcript',
      arguments: { sourceId: 'source-1', confirm: false }
    });
    results.invalidTrackLabel = await client.callTool({
      name: 'agentify_track_transcript',
      arguments: { label: ' padded ', tags: [], key: 'thread-key', profileScopeId: 'profile-main' }
    });
    results.invalidTrackKey = await client.callTool({
      name: 'agentify_track_transcript',
      arguments: { label: 'Local label', tags: [], key: ' padded ', profileScopeId: 'profile-main' }
    });
    results.duplicateTrackTags = await client.callTool({
      name: 'agentify_track_transcript',
      arguments: { label: 'Local label', tags: ['same', 'same'], key: 'thread-key', profileScopeId: 'profile-main' }
    });
  } finally {
    await client.close();
  }

  assert.deepEqual(requests, [
    {
      method: 'POST',
      path: '/transcripts/track',
      authorization: `Bearer ${token}`,
      body: { label: 'Local label', tags: ['acceptance'], key: 'thread-key', profileScopeId: 'profile-main' }
    },
    {
      method: 'POST',
      path: '/transcripts/sync',
      authorization: `Bearer ${token}`,
      body: { sourceId: 'source-1' }
    },
    {
      method: 'POST',
      path: '/transcripts/sync',
      authorization: `Bearer ${token}`,
      body: { sourceId: 'source-image-only' }
    },
    {
      method: 'GET',
      path: '/transcripts/list',
      authorization: `Bearer ${token}`,
      body: undefined
    },
    {
      method: 'POST',
      path: '/transcripts/get',
      authorization: `Bearer ${token}`,
      body: {
        identity: {
          provider: 'chatgpt',
          profileScopeId: 'profile-main',
          providerConversationId: 'conversation-1'
        },
        limit: 2
      }
    },
    {
      method: 'POST',
      path: '/transcripts/forget',
      authorization: `Bearer ${token}`,
      body: { sourceId: 'source-1', confirm: true }
    }
  ]);
  assert.equal(results.track.content[0].text, 'sourceId=source-1 status=tracked');
  assert.equal(results.sync.content[0].text, 'sourceId=source-1 status=complete changed=true');
  assert.equal(results.partialSync.content[0].text, 'sourceId=source-image-only status=partial');
  assert.deepEqual(results.partialSync.structuredContent.outcome, {
    kind: 'partial',
    reason: 'conversation_message_text_unavailable'
  });
  assert.equal(results.list.content[0].text, 'count=1');
  assert.equal(results.get.content[0].text, transcriptPageFixture().text);
  assert.deepEqual(results.get.structuredContent.citations, transcriptPageFixture().citations);
  assert.equal(results.forget.content[0].text, 'sourceId=source-1 status=forgotten');
  assert.equal(results.extraTrackField.isError, true);
  assert.equal(results.unconfirmedForget.isError, true);
  assert.equal(results.invalidTrackLabel.isError, true);
  assert.equal(results.invalidTrackKey.isError, true);
  assert.equal(results.duplicateTrackTags.isError, true);
  assert.equal(results.track.structuredContent.label, undefined);
  assert.equal(results.track.structuredContent.tags, undefined);
  assert.equal(results.track.structuredContent.key, undefined);
  assert.equal(results.track.structuredContent.target, undefined);
  assert.equal(results.list.structuredContent.count, 1);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes('PRIVATE LABEL'), false);
  assert.equal(serialized.includes('PRIVATE INVALID LABEL'), false);
  assert.equal(serialized.includes('private-route'), false);
  assert.equal(serialized.includes('private-key'), false);
  assert.equal(serialized.includes('private-tag'), false);
});

test('mcp transcript tools fail closed and redact malformed or private HTTP responses', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-transcript-redaction-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-transcript-redaction-token';
  const serverId = 'mcp-transcript-redaction-server';
  const privateResponseMarker = 'PRIVATE_MCP_RESPONSE_MARKER';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    if (req.url === '/transcripts/sync' && body.sourceId === 'malformed-200') {
      return sendJson(res, { status: 'complete', transcript: 'PRIVATE TRANSCRIPT BODY' });
    }
    if (req.url === '/transcripts/sync' && body.sourceId === 'private-error') {
      return sendJsonStatus(res, 500, {
        error: 'internal_error',
        message: 'PRIVATE EXCEPTION /Users/private/export.zip',
        data: { transcript: 'PRIVATE TRANSCRIPT BODY' }
      });
    }
    if (req.url === '/transcripts/sync' && body.sourceId === 'identity-route-mismatch') {
      const response = transcriptSyncFixture();
      response.source.target.location.conversationUrl = 'https://chatgpt.com/c/different-conversation';
      return sendJson(res, response);
    }
    if (req.url === '/transcripts/sync' && body.sourceId === 'invalid-source-key') {
      const response = transcriptSyncFixtureForSource(body.sourceId);
      response.source.key = ` ${privateResponseMarker}\n`;
      return sendJson(res, response);
    }
    if (req.url === '/transcripts/sync' && body.sourceId === 'duplicate-source-tags') {
      const response = transcriptSyncFixtureForSource(body.sourceId);
      response.source.tags = [privateResponseMarker, privateResponseMarker];
      return sendJson(res, response);
    }
    if (req.url === '/transcripts/get') {
      const response = transcriptPageFixture();
      if (body.limit === 2) {
        response.structuredTurns[0].role = 'assistant';
        response.text = `Assistant\n${response.structuredTurns[0].text}\n\nAssistant\n${response.structuredTurns[1].text}`;
        return sendJson(res, response);
      }
      if (body.limit === 3) {
        response.structuredTurns[0].text = `${privateResponseMarker}\r\nnoncanonical `;
        response.text = `User\n${response.structuredTurns[0].text}\n\nAssistant\n${response.structuredTurns[1].text}`;
        return sendJson(res, response);
      }
      if (body.limit === 4) {
        const localHash = 'c'.repeat(64);
        response.structuredTurns[1].identity = { kind: 'snapshot-local', ordinal: 1, turnContentHash: localHash };
        response.structuredTurns[1].turnId = `snapshot-local:1:${localHash}`;
        response.citations[1].turnId = response.structuredTurns[1].turnId;
        return sendJson(res, response);
      }
      if (body.limit === 5) {
        response.sourceKey = ` ${privateResponseMarker} `;
        return sendJson(res, response);
      }
      if (body.limit === 6) {
        response.sourceKey = `${privateResponseMarker}\n`;
        return sendJson(res, response);
      }
      if (body.limit === 7) {
        response.structuredTurns[1].role = 'assistant';
        response.text = 'User\nBounded fixture prompt\n\nAssistant\nBounded fixture reply';
        return sendJson(res, response);
      }
      response.text = 'PRIVATE TRANSCRIPT BODY THAT DOES NOT MATCH TURNS';
      return sendJson(res, response);
    }
    return sendJsonStatus(res, 404, { error: 'transcript_source_not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'library'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-transcript-redaction-test', version: '1.0.0' }, { capabilities: {} });
  const results = [];
  try {
    await client.connect(transport);
    for (const sourceId of [
      'malformed-200',
      'private-error',
      'missing-source',
      'identity-route-mismatch',
      'invalid-source-key',
      'duplicate-source-tags'
    ]) {
      results.push(await client.callTool({ name: 'agentify_sync_transcript', arguments: { sourceId } }));
    }
    for (const limit of [undefined, 2, 3, 4, 5, 6, 7]) {
      results.push(await client.callTool({
        name: 'agentify_get_transcript',
        arguments: {
          identity: {
            provider: 'chatgpt',
            profileScopeId: 'profile-main',
            providerConversationId: 'conversation-1'
          },
          ...(limit === undefined ? {} : { limit })
        }
      }));
    }
  } finally {
    await client.close();
  }

  assert.equal(results.every(({ isError }) => isError === true), true);
  assert.match(results[0].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[1].content[0].text, /transcript_mcp_request_failed/);
  assert.match(results[2].content[0].text, /transcript_source_not_found/);
  assert.match(results[3].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[4].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[5].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[6].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[7].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[8].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[9].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[10].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[11].content[0].text, /transcript_mcp_response_invalid/);
  assert.match(results[12].content[0].text, /transcript_mcp_response_invalid/);
  const serialized = JSON.stringify(results);
  assert.equal(serialized.includes(privateResponseMarker), false);
  assert.equal(serialized.includes('PRIVATE'), false);
  assert.equal(serialized.includes('/Users/private'), false);
  assert.equal(serialized.includes('export.zip'), false);
});

test('mcp image generation resolves and forwards reference attachments', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-image-state-'));
  const mcpCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-image-cwd-'));
  t.after(() => Promise.all([
    fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    fs.rm(mcpCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  ]));
  const requests = [];
  const token = 'mcp-image-test-token';
  const serverId = 'mcp-image-test-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      requests.push({ method: req.method, path: req.url });
      sendJson(res, { ok: true, serverId });
      return;
    }
    if (req.url === '/status') {
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
      sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
      return;
    }
    if (req.method === 'POST' && (req.url === '/query' || req.url === '/artifacts/save')) {
      requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: await readJsonBody(req) });
      if (req.url === '/query') {
        sendJson(res, { tabId: 'generated-image-tab', result: { text: 'image created' } });
      } else {
        sendJson(res, { artifacts: ['/tmp/generated-image.png'], dir: '/tmp/generated-images' });
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  const port = api.address().port;
  await writeToken(token, stateDir);
  await writeState({ ok: true, port, serverId }, stateDir);

  const absoluteReference = path.join(stateDir, 'absolute-reference.png');
  await fs.mkdir(path.join(mcpCwd, 'references'), { recursive: true });
  await fs.writeFile(path.join(mcpCwd, 'references', 'style.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await fs.writeFile(absoluteReference, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const canonicalMcpCwd = await fs.realpath(mcpCwd);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    cwd: mcpCwd,
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-image-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({
      name: 'agentify_image_gen',
      arguments: {
        prompt: 'Generate from these references.',
        key: 'image-test',
        attachments: [' references/style.png ', absoluteReference],
        maxImages: 2
      }
    });
    await client.callTool({
      name: 'agentify_image_gen',
      arguments: { prompt: 'Generate without a reference.' }
    });
  } finally {
    await client.close();
  }

  assert.deepEqual(requests.map((request) => request.path), [
    '/health', '/status', '/query', '/artifacts/save',
    '/health', '/status', '/query', '/artifacts/save'
  ]);
  const statusRequest = requests.find((request) => request.path === '/status');
  const queryRequests = requests.filter((request) => request.path === '/query');
  const saveRequests = requests.filter((request) => request.path === '/artifacts/save');
  const queryRequest = queryRequests[0];
  const saveRequest = saveRequests[0];
  assert.equal(statusRequest?.authorization, `Bearer ${token}`);
  assert.equal(queryRequest?.authorization, `Bearer ${token}`);
  assert.equal(queryRequest?.body?.source, 'mcp');
  assert.equal(queryRequest?.body?.imageGeneration, true);
  assert.equal(queryRequest?.body?.prompt, 'Generate from these references.');
  assert.equal(queryRequest?.body?.key, 'image-test');
  assert.deepEqual(queryRequest?.body?.attachments, [path.join(canonicalMcpCwd, 'references/style.png'), absoluteReference]);
  assert.deepEqual(queryRequests[1]?.body?.attachments, []);
  assert.deepEqual(saveRequest?.body, { tabId: 'generated-image-tab', key: 'image-test', mode: 'images', maxImages: 2 });
  assert.deepEqual(result.structuredContent, {
    tabId: 'generated-image-tab',
    text: 'image created',
    files: ['/tmp/generated-image.png'],
    dir: '/tmp/generated-images'
  });
});

test('mcp image generation on Gemini returns the images its run saved and calls no latest-image download', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-gemini-image-state-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const requests = [];
  const token = 'mcp-gemini-image-token';
  const serverId = 'mcp-gemini-image-server';
  const savedImage = { path: '/tmp/run/Gemini_Generated_Image_a.jpeg', name: 'Gemini_Generated_Image_a.jpeg', mime: 'image/jpeg', bytes: 3881430, sha256: 'b'.repeat(64), width: 2720, height: 1530, downloadMs: 1500 };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      requests.push({ path: req.url });
      sendJson(res, { ok: true, serverId });
      return;
    }
    if (req.url === '/status') {
      requests.push({ path: req.url });
      sendJson(res, { ok: true, url: 'https://gemini.google.com/app' });
      return;
    }
    if (req.method === 'POST' && req.url === '/query') {
      requests.push({ path: req.url, body: await readJsonBody(req) });
      sendJson(res, {
        tabId: 'gemini-tab',
        runId: 'run-gemini-image',
        result: {
          text: `![${savedImage.name}](<${savedImage.path}>)`,
          meta: {
            oneShot: true,
            outputManifest: { dir: '/tmp/run', images: [savedImage], answerSettings: { imageModel: 'Nano Banana 3' } }
          }
        }
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-gemini-image-test', version: '1.0.0' }, { capabilities: {} });
  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_image_gen', arguments: { prompt: 'A red bicycle.', model: 'gemini', key: 'gemini-images', maxImages: 2 } });
  } finally {
    await client.close();
  }
  assert.deepEqual(requests.map((request) => request.path), ['/health', '/status', '/query']);
  const queryBody = requests.find((request) => request.path === '/query').body;
  assert.equal(queryBody.model, 'gemini');
  assert.equal(queryBody.imageGeneration, true);
  assert.equal(queryBody.maxImages, 2);
  assert.deepEqual(result.structuredContent, {
    tabId: 'gemini-tab',
    runId: 'run-gemini-image',
    text: `![${savedImage.name}](<${savedImage.path}>)`,
    files: [savedImage],
    dir: '/tmp/run',
    answerSettings: { imageModel: 'Nano Banana 3' }
  });
});

test('mcp image tool descriptions name the vendors each one supports', async () => {
  const toolDefinitions = await listedToolDefinitions('full');
  const imageGen = toolDefinitions.find((tool) => tool.name === 'agentify_image_gen');
  const download = toolDefinitions.find((tool) => tool.name === 'agentify_download_images');
  assert.match(imageGen.description, /Supported vendors: ChatGPT and Gemini\. Kimi refuses image requests/);
  assert.match(download.description, /Supported vendor: ChatGPT;/);
  assert.match(download.description, /Gemini and Kimi tabs refuse it \(`image_download_unsupported`\)/);
});

test('mcp query names its run id when the connection ends before the response', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-query-transport-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-query-transport-token';
  const serverId = 'mcp-query-transport-server';
  let queryBody = null;
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      queryBody = await readJsonBody(req);
      // The run carries on in the app; only this request's connection ends.
      return req.socket.destroy();
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-query-transport-test', version: '1.0.0' }, { capabilities: {} });

  let result;
  try {
    await client.connect(transport);
    result = await client.callTool({ name: 'agentify_query', arguments: { prompt: 'long review', key: 'transport-key' } });
  } finally {
    await client.close();
  }

  assert.match(queryBody?.runId || '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(result.isError, true);
  const text = result.content.map((block) => block.text || '').join('\n');
  assert.match(text, /fetch failed/);
  assert.match(text, new RegExp(`^runId=${queryBody.runId}$`, 'm'));
  assert.match(text, /agentify_wait_run/);
});

// A /status payload shaped like the app's: the checked tab's page state, every
// open tab, the tab limit, the compatibility status, the checked tab's active
// query, and the runtime snapshot whose outcomes carry manifests as finished
// runs do. All 12 tabs have a run in flight, the most run ids a summary can
// list.
function fullStatusPayload({ tabId = 'tab-00', blockedKind = null } = {}) {
  const runIdFor = (index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const tabRows = Array.from({ length: 12 }, (_, index) => ({
    id: `tab-${String(index).padStart(2, '0')}`,
    key: index === 0 ? 'default' : `agent-key-${index}`,
    name: `Agent tab ${index}`,
    vendorId: 'chatgpt',
    vendorName: 'ChatGPT',
    recipient: { kind: 'chat' },
    url: `https://chatgpt.com/g/g-p-${'0'.repeat(32)}-project/c/${String(index).padStart(8, '0')}-1111-4222-8333-444444444444`,
    projectUrl: `https://chatgpt.com/g/g-p-${'0'.repeat(32)}-project/project`,
    modeIntent: 'pro',
    modelIntent: null,
    protectedTab: index === 0,
    createdAt: 1_765_800_000_000 + index,
    lastUsedAt: 1_765_800_100_000 + index
  }));
  const activeQueries = tabRows.map((row, index) => ({
    id: runIdFor(index),
    tabId: row.id,
    key: row.key,
    kind: 'query',
    source: 'mcp',
    phase: 'waiting_for_response',
    promptPreview: 'p'.repeat(180),
    startedAt: 1_765_800_200_000 + index
  }));
  const lastOutcomes = tabRows.map((row, index) => ({
    tabId: row.id,
    status: 'success',
    label: 'Response received',
    detail: 'd'.repeat(180),
    conversationUrl: row.url,
    finishedAt: 1_765_800_150_000 + index,
    outputManifest: { responsePath: `/tmp/agentify/runs/${index}/response.md`, files: Array.from({ length: 6 }, (_, file) => ({ path: `/tmp/agentify/runs/${index}/file-${file}.md`, sha256: 'f'.repeat(64), bytes: 4096 })) },
    responseDebug: { nodeBasis: 'role-assistant', providerMessageId: `message-${index}`, notes: 'n'.repeat(1500) }
  }));
  const target = tabRows.find((row) => row.id === tabId);
  return {
    ok: true,
    tabId,
    url: target.url,
    blocked: !!blockedKind,
    promptVisible: !blockedKind,
    kind: blockedKind,
    indicators: { hasTurnstile: false, hasArkose: false, hasAuthInput: blockedKind === 'login', readyState: 'complete' },
    tabs: tabRows,
    maxTabs: 12,
    compatibility: {
      schemaVersion: 1,
      contractHash: 'a'.repeat(64),
      cohort: 'observed',
      verdict: 'observed-degraded',
      apparatus: { verdict: 'ok', reasonCode: 'observed-cohort' },
      coverage: { observed: 2, total: 3 },
      staleness: { status: 'current', lastObservedAt: 1_765_800_000_000, staleAfterMs: 30 * 24 * 60 * 60 * 1000 },
      capabilities: [
        { id: 'response', status: 'ok', reasonCode: 'postcondition-satisfied', lastObservedAt: 1_765_800_000_000 },
        { id: 'image', status: 'degraded', reasonCode: 'legacy-branch', lastObservedAt: 1_765_800_000_000 },
        { id: 'research', status: 'skip', reasonCode: 'not-observed', lastObservedAt: null }
      ]
    },
    activeQuery: activeQueries.find((item) => item.tabId === tabId) || null,
    runtime: {
      inflightQueries: 3,
      providerSlots: { max: 3, activeCount: 3, activeLeases: activeQueries.slice(0, 3).map((item) => ({ runId: item.id })), queued: activeQueries.slice(3).map((item) => ({ runId: item.id })) },
      activeQueries,
      lastOutcomes
    }
  };
}

// Key `no-tab-fields` answers with a payload that names no tab, no limit and
// no compatibility status; key `agent-key-5` answers with that tab blocked on
// sign-in.
async function callStatusTool(t, calls) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-status-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-status-token';
  const serverId = 'mcp-status-server';
  const statusPaths = [];
  const api = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(res, { ok: true, serverId });
    if (url.pathname === '/status') {
      statusPaths.push(req.url);
      const key = url.searchParams.get('key');
      if (key === 'no-tab-fields') return sendJson(res, { ok: true, promptVisible: true });
      const index = key ? key.replace('agent-key-', '') : '0';
      return sendJson(res, fullStatusPayload({ tabId: `tab-${index.padStart(2, '0')}`, blockedKind: key === 'agent-key-5' ? 'login' : null }));
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-status-test', version: '1.0.0' }, { capabilities: {} });
  const results = [];
  try {
    await client.connect(transport);
    for (const args of calls) results.push(await client.callTool({ name: 'agentify_status', arguments: args }));
  } finally {
    await client.close();
  }
  return { results, statusPaths };
}

test('mcp status with no arguments and 12 open tabs returns a summary under 2,000 characters', async (t) => {
  const { results: [result] } = await callStatusTool(t, [{}]);
  const payload = fullStatusPayload();
  const runIds = payload.runtime.activeQueries.map((item) => item.id);

  assert.ok(JSON.stringify(payload).length > 30_000, 'the payload behind the summary is the full one');
  assert.ok(JSON.stringify(result).length < 2_000, `status result was ${JSON.stringify(result).length} characters`);
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, [
    'state=ready tabs=12 maxTabs=12 compatibility=observed-degraded',
    `tabId=tab-00 key=default url=${payload.url} runId=${runIds[0]} phase=waiting_for_response`,
    `running=${runIds.join(',')}`
  ].join('\n'));
  assert.deepEqual(result.structuredContent, {
    ok: true,
    state: 'ready',
    blocked: false,
    blockedKind: null,
    tab: { tabId: 'tab-00', key: 'default', url: payload.url, runId: runIds[0], phase: 'waiting_for_response' },
    tabCount: 12,
    maxTabs: 12,
    compatibility: 'observed-degraded',
    runningRunIds: runIds
  });
});

test('mcp status with detail: true returns the full status payload unchanged', async (t) => {
  const { results: [result] } = await callStatusTool(t, [{ detail: true }]);
  const expected = normalizeDesktopStatus(fullStatusPayload());

  assert.ok(!result.isError);
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
});

test('mcp status for a named tab describes that tab, and says when it is blocked', async (t) => {
  const { results: [ready, blocked], statusPaths } = await callStatusTool(t, [{ key: 'agent-key-3' }, { key: 'agent-key-5' }]);
  const payload = fullStatusPayload({ tabId: 'tab-03' });

  assert.ok(statusPaths.includes('/status?key=agent-key-3'));
  const readyLines = ready.content[0].text.split('\n');
  assert.equal(readyLines[0], 'state=ready tabs=12 maxTabs=12 compatibility=observed-degraded');
  assert.equal(readyLines[1], `tabId=tab-03 key=agent-key-3 url=${payload.url} runId=${payload.activeQuery.id} phase=waiting_for_response`);
  assert.deepEqual(ready.structuredContent.tab, {
    tabId: 'tab-03',
    key: 'agent-key-3',
    url: payload.url,
    runId: payload.activeQuery.id,
    phase: 'waiting_for_response'
  });

  assert.match(blocked.content[0].text, /^state=blocked blockedKind=login tabs=12 maxTabs=12 compatibility=observed-degraded$/m);
  assert.equal(blocked.structuredContent.blocked, true);
  assert.equal(blocked.structuredContent.tab.tabId, 'tab-05');
});

test('mcp status prints no tab line when the status names no tab', async (t) => {
  const { results: [result] } = await callStatusTool(t, [{ key: 'no-tab-fields' }]);

  assert.ok(!result.isError);
  assert.equal(result.content[0].text, 'state=ready tabs=0 compatibility=incompatible\nrunning=none');
  assert.deepEqual(result.structuredContent.tab, { tabId: null, key: null, url: null, runId: null, phase: null });
  assert.equal(result.structuredContent.maxTabs, null);
});

test('mcp agentify_wait_run aborts its /runs/wait request when the caller cancels the call', { timeout: 10_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-wait-cancel-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-wait-cancel-token';
  const serverId = 'mcp-wait-cancel-server';
  let onRequest;
  let onClosed;
  const requested = new Promise((resolve) => { onRequest = resolve; });
  const closed = new Promise((resolve) => { onClosed = resolve; });
  // The wait request is held open, as a long-poll on a quiet run is; only a
  // cancel that reaches the HTTP request closes it.
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/wait') {
      res.on('close', onClosed);
      onRequest();
      return;
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-wait-cancel-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => await client.close());

  const cancel = new AbortController();
  const call = client.callTool({ name: 'agentify_wait_run', arguments: { runId: 'run-wait-cancel' } }, undefined, { signal: cancel.signal });
  await requested;
  cancel.abort();
  await assert.rejects(call);
  await closed;
});

test('mcp wait_run and get_run show a failed run\'s failure line above its label, and say when none was recorded', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-run-failure-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-run-failure-token';
  const serverId = 'mcp-run-failure-server';
  const failure = { step: 'send', code: 'send_not_triggered', submission: 'unknown' };
  const runs = {
    recorded: { id: 'recorded', kind: 'query', status: 'error', phase: 'failed', revision: 3, label: 'Send not confirmed', detail: 'The send action was issued.', failure },
    // Written before the failure record existed, or by an older app.
    old: { id: 'old', kind: 'query', status: 'error', phase: 'failed', revision: 3, label: 'Prompt not sent' },
    // A newer app's step this MCP server does not know.
    newer: { id: 'newer', kind: 'query', status: 'interrupted', phase: 'interrupted', revision: 3, label: 'Interrupted', failure: { step: 'teleport', code: 'send_not_triggered', submission: 'unknown' } }
  };
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/runs/wait' || req.url === '/runs/get') {
      const body = await readJsonBody(req);
      return sendJson(res, { ok: true, run: runs[body.runId] });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-run-failure-test', version: '1.0.0' }, { capabilities: {} });
  const results = {};
  try {
    await client.connect(transport);
    for (const runId of Object.keys(runs)) {
      results[runId] = await client.callTool({ name: 'agentify_wait_run', arguments: { runId, includeOutputText: false } });
    }
    results.get = await client.callTool({ name: 'agentify_get_run', arguments: { runId: 'recorded' } });
  } finally {
    await client.close();
  }

  const lines = (result) => result.content[0].text.split('\n');
  assert.deepEqual(lines(results.recorded).slice(1, 3), ['failure=send/send_not_triggered submission=unknown', 'label=Send not confirmed']);
  assert.deepEqual(results.recorded.structuredContent.run.failure, failure);
  assert.equal(results.recorded.isError, true);
  assert.deepEqual(lines(results.get).slice(1, 3), ['failure=send/send_not_triggered submission=unknown', 'label=Send not confirmed']);
  assert.deepEqual(lines(results.old).slice(1, 3), ['failure: not recorded (older run; its label may say no prompt was sent when one was)', 'label=Prompt not sent']);
  assert.equal(Object.hasOwn(results.old.structuredContent, 'failure'), false);
  assert.equal(lines(results.newer)[1], 'failure=unregistered_failure submission=unknown');
});

test('mcp agentify_query reports a blocking run failure with its run id and failure line', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-query-failure-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const token = 'mcp-query-failure-token';
  const serverId = 'mcp-query-failure-server';
  const api = http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, { ok: true, serverId });
    if (req.url === '/status') return sendJson(res, { ok: true, url: 'https://chatgpt.com/' });
    if (req.url === '/query') {
      await readJsonBody(req);
      return sendJsonStatus(res, 409, {
        error: 'send_not_triggered',
        data: null,
        runId: 'run-query-failure',
        failure: { step: 'send', code: 'send_not_triggered', submission: 'unknown' }
      });
    }
    return sendJsonStatus(res, 404, { error: 'not_found' });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    api.closeAllConnections();
    if (api.listening) await new Promise((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())));
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId }, stateDir);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', 'core'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-query-failure-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => await client.close());
  const result = await client.callTool({ name: 'agentify_query', arguments: { prompt: 'probe' } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content[0].text.split('\n').slice(0, 3), [
    'send_not_triggered',
    'runId=run-query-failure',
    'failure=send/send_not_triggered submission=unknown'
  ]);
});
