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

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serverPath = path.join(repoDir, 'mcp-server.mjs');

async function startStubDesktop(t, handlers) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-mp-'));
  t.after(async () => { await fs.rm(stateDir, { recursive: true, force: true }); });
  const token = 'test-token-mp';
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverId: 'stub-mp' }));
      return;
    }
    if (url.pathname === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverId: 'stub-mp', tabs: [] }));
      return;
    }
    received.push({ method: req.method, path: url.pathname, body });
    const handler = handlers[`${req.method} ${url.pathname}`];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const out = await handler({ body, req, res });
    res.writeHead(out.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { port } = server.address();
  await writeToken(token, stateDir);
  await writeState({
    pid: process.pid,
    port,
    host: '127.0.0.1',
    serverId: 'stub-mp',
    startedAt: new Date().toISOString()
  }, stateDir);
  return { stateDir, port, token, received };
}

async function connectMcp(t, { stateDir, profile }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', profile],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-mp-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => { await client.close().catch(() => {}); });
  return client;
}

test('mcp stdio core (16 tools) and library (12 tools) expose multi-provider query, options, and transcript tools with privacy protection', async (t) => {
  const stub = await startStubDesktop(t, {
    'POST /provider-options': async ({ body }) => ({
      status: 200,
      body: {
        ok: true,
        tabId: 'tab-1',
        vendorId: body.model || 'chatgpt',
        url: 'https://chatgpt.com/',
        current: { model: 'Default', effort: 'Pro', sliderIndex: 5, surface: 'work', fast: true },
        models: [
          { optionId: 'default', label: 'Default', selected: true },
          { optionId: 'astra', label: '6.3 Astra', selected: false }
        ],
        efforts: [{ sliderIndex: 0, label: 'Instant', selected: false }, { sliderIndex: 5, label: 'Pro', selected: true }],
        surfaces: [{ id: 'chat', label: 'Chat', active: false, supported: true }, { id: 'work', label: 'Work', active: true, supported: true }],
        tools: [{ id: 'research', label: 'Deep research', supported: true, active: false }]
      }
    }),
    'POST /transcripts/query': async ({ body }) => {
      if (body.chatUrl === 'https://gemini.google.com/u/1/app/1234567890abcdef') {
        return {
          status: 200,
          body: {
            coverage: 'complete',
            hasEarlier: false,
            hasLater: false,
            truncatedByBytes: false,
            nextCursor: null,
            prevCursor: null,
            turns: [
              {
                turnId: 'provider:ex-1:user',
                ordinal: 0,
                role: 'user',
                text: 'Analyze attached chart',
                attachments: [{ fileKey: `ca2_${'a'.repeat(64)}`, name: 'chart.png', ownership: 'user-attachment', kind: 'image' }],
                artifacts: [],
                filesState: 'observed'
              }
            ]
          }
        };
      }
      if (body.chatUrl === 'https://www.kimi.com/chat/secret-leak-case') {
        return {
          status: 500,
          body: {
            error: 'internal_error',
            message: 'failed fetching https://files.oaiusercontent.com/file?sig=superSecret123456'
          }
        };
      }
      return {
        status: 200,
        body: {
          coverage: 'tail-only',
          hasEarlier: true,
          hasLater: false,
          truncatedByBytes: false,
          nextCursor: null,
          prevCursor: null,
          turns: [{ turnId: 'provider:u-9', ordinal: null, windowOrdinal: 0, role: 'user', text: 'Latest turn', attachments: [], artifacts: [] }]
        }
      };
    },
    'POST /query': async ({ body }) => ({
      status: 200,
      body: {
        ok: true,
        runId: body.runId,
        text: 'Confirmed reply',
        conversationUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
        meta: {
          modeUsed: 'instant',
          outputManifest: {
            runId: body.runId,
            answerMarkdownPath: '/tmp/answer.md',
            answerTextPath: '/tmp/answer.txt',
            metadataPath: '/tmp/metadata.json'
          }
        }
      }
    })
  });

  const coreClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core' });
  const coreTools = (await coreClient.listTools()).tools;
  assert.equal(coreTools.length, 16);
  const coreNames = coreTools.map((tool) => tool.name);
  assert.ok(coreNames.includes('agentify_provider_options'));
  assert.ok(coreNames.includes('agentify_query_transcript'));

  const libraryClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'library' });
  const libNames = (await libraryClient.listTools()).tools.map((tool) => tool.name);
  assert.equal(libNames.length, 12);
  assert.ok(libNames.includes('agentify_query_transcript'));

  // 1. agentify_provider_options works read-only.
  const optsRes = await coreClient.callTool({ name: 'agentify_provider_options', arguments: { model: 'chatgpt', key: 'main' } });
  assert.equal(optsRes.isError || false, false);
  assert.equal(optsRes.structuredContent.current.sliderIndex, 5);
  assert.equal(optsRes.structuredContent.models.length, 2);

  // 2. agentify_query_transcript works across Gemini, ChatGPT, and Kimi with multi-provider identities and maxResponseBytes.
  const gemRes = await coreClient.callTool({
    name: 'agentify_query_transcript',
    arguments: {
      chatUrl: 'https://gemini.google.com/u/1/app/1234567890abcdef',
      roles: ['user'],
      previewChars: 120,
      maxResponseBytes: 50_000
    }
  });
  assert.equal(gemRes.isError || false, false);
  assert.equal(gemRes.structuredContent.coverage, 'complete');
  assert.equal(gemRes.structuredContent.turns[0].attachments[0].name, 'chart.png');

  // 3. agentify_query preserves effort: 0, fast: false, surface: 'chat', and arbitrary modelIntent!
  const queryRes = await coreClient.callTool({
    name: 'agentify_query',
    arguments: {
      model: 'chatgpt',
      modelIntent: '6.2 Sol',
      effort: 0,
      surface: 'chat',
      fast: false,
      prompt: 'Ping'
    }
  });
  assert.equal(queryRes.isError || false, false);
  const sentQuery = stub.received.find((r) => r.path === '/query');
  assert.equal(sentQuery.body.modelIntent, '6.2 Sol');
  assert.equal(sentQuery.body.effort, 0);
  assert.equal(sentQuery.body.surface, 'chat');
  assert.equal(sentQuery.body.fast, false);

  // 4. Privacy projection strips signed temporary URLs from MCP error payloads!
  const errRes = await coreClient.callTool({
    name: 'agentify_query_transcript',
    arguments: { chatUrl: 'https://www.kimi.com/chat/secret-leak-case', tail: 1 }
  });
  assert.equal(errRes.isError, true);
  assert.doesNotMatch(JSON.stringify(errRes), /superSecret123456|sig=/);
});
