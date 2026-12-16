import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ChatGPTController } from '../chatgpt-controller.mjs';

test('chatgpt-controller: page trace proxy preserves private-field access on untraced page methods', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-page-trace-private-'));
  const traceFile = path.join(dir, 'trace.ndjson');
  const previous = process.env.AGENTIFY_PAGE_TRACE;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENTIFY_PAGE_TRACE;
    else process.env.AGENTIFY_PAGE_TRACE = previous;
    await fs.rm(dir, { recursive: true, force: true });
  });

  class PrivateFieldPageAdapter {
    #conversationId = '11111111-1111-4111-8111-111111111111';
    #conversationUrl = 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111';
    #providerMessageId = 'msg-private-1';
    #modelSlug = 'gpt-5-4-pro';
    #terminated = false;

    async getUrl() {
      return this.#conversationUrl;
    }

    async readResponseMode({ conversationUrl, providerMessageId }) {
      assert.equal(conversationUrl, this.#conversationUrl);
      assert.equal(providerMessageId, this.#providerMessageId);
      return {
        conversationId: this.#conversationId,
        providerMessageId: this.#providerMessageId,
        modelSlug: this.#modelSlug,
        resolvedModelSlug: this.#modelSlug,
        source: 'response_metadata'
      };
    }

    async terminateEvaluation() {
      this.#terminated = true;
      return true;
    }

    get wasTerminated() {
      return this.#terminated;
    }

    async evaluate() {
      return {
        url: this.#conversationUrl,
        title: 'ChatGPT',
        readyState: 'complete',
        chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed' },
        blocked: false,
        promptVisible: true,
        kind: null,
        projectAccess: null,
        indicators: {}
      };
    }
  }

  process.env.AGENTIFY_PAGE_TRACE = traceFile;
  const rawPage = new PrivateFieldPageAdapter();
  const controller = new ChatGPTController({
    page: rawPage,
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' }
  });

  const url = await controller.getUrl();
  assert.equal(url, 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111');

  const mode = await controller.readAnswerMode({
    conversationUrl: url,
    providerMessageId: 'msg-private-1'
  });
  assert.equal(mode.responseModeEvidence?.modelSlug, 'gpt-5-4-pro');

  assert.equal(await controller.page.terminateEvaluation(), true);
  assert.equal(controller.page.wasTerminated, true);

  const challenge = await controller.detectChallenge();
  assert.equal(challenge.promptVisible, true);

  const records = (await fs.readFile(traceFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map((entry) => entry.kind === 'init' ? 'init' : `${entry.kind}:${entry.method}`),
    ['init', 'eval:evaluate']
  );
});
