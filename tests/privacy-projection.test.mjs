import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertNoForbiddenSecrets,
  detectForbiddenSecret,
  isVisibleProviderContent,
  projectVisibleTurnContent,
  redactForbiddenSecrets,
  sanitizeBrowserText,
  sanitizeErrorPayload
} from '../privacy-projection.mjs';

test('privacy_projection_allows_benign_prose_and_filenames', () => {
  const benignSamples = [
    'report_sig_v2.pdf',
    'My thoughts on token budgets and reasoning models.',
    'Here is a code block:\n```js\nconst tokenCount = 42;\nconsole.log("thoughts");\n```',
    'Public citation: https://example.com/docs/guide?section=overview&lang=en'
  ];
  for (const sample of benignSamples) {
    assert.deepEqual(detectForbiddenSecret(sample), { forbidden: false, reason: null }, sample);
    assert.doesNotThrow(() => assertNoForbiddenSecrets({ text: sample, name: 'report_sig_v2.pdf' }));
    const projected = projectVisibleTurnContent({ role: 'assistant', contentType: 'text', text: sample });
    assert.equal(projected, sample);
  }
});

test('privacy projection blocks temporary signed download URLs, Bearer tokens, and cookies', () => {
  const forbiddenSamples = [
    ['https://files.oaiusercontent.com/file-abc123?se=2026-12-17&sig=abcdef123456', 'signed_provider_download_url'],
    ['https://chatgpt.com/backend-api/estuary/content?id=file_1&ts=123', 'signed_provider_download_url'],
    ['https://lh3.googleusercontent.com/gg/AJQ1234567890abcdef', 'signed_provider_download_url'],
    ['https://storage.example.net/dl?X-Amz-Signature=deadbeef123456', 'signed_url_query_parameter'],
    ['https://storage.example.net/dl?X-Goog-Signature=deadbeef123456', 'signed_url_query_parameter'],
    ['https://api.example.net/file?sig=0123456789abcdef', 'signed_url_query_parameter'],
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload', 'bearer_token'],
    ['Cookie: session_id=supersecretvalue12345', 'cookie_header'],
    ['__Secure-next-auth.session-token=abcdef1234567890', 'session_cookie_value'],
    ['__Secure-1PSID=g.a000secretvalue12345', 'session_cookie_value']
  ];

  for (const [sample, expectedReason] of forbiddenSamples) {
    const detected = detectForbiddenSecret(sample);
    assert.equal(detected.forbidden, true, sample);
    assert.equal(detected.reason, expectedReason, sample);
    assert.throws(
      () => assertNoForbiddenSecrets({ nested: { link: `[file](${sample})` } }),
      (err) => err.code === 'privacy_projection_forbidden' && err.data.reason === expectedReason
    );
    const sanitized = sanitizeBrowserText(`See [artifact](${sample}) now`);
    assert.equal(detectForbiddenSecret(sanitized).forbidden, false, sanitized);
    assert.ok(sanitized.includes('[provider-file]'));
  }
});

test('privacy projection drops internal and unknown content types while keeping visible roles', () => {
  assert.equal(isVisibleProviderContent({ role: 'user', contentType: 'text' }), true);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'multimodal_text' }), true);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'thoughts' }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'reasoning_recap' }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'code' }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'execution_output' }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'future_internal_blob' }), false);
  assert.equal(isVisibleProviderContent({ role: 'tool', contentType: 'text' }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'text', isThinkingPreamble: true }), false);
  assert.equal(isVisibleProviderContent({ role: 'assistant', contentType: 'text', isVisuallyHidden: true }), false);

  assert.equal(
    projectVisibleTurnContent({ role: 'assistant', contentType: 'thoughts', text: 'hidden chain of thought' }),
    null
  );
  assert.equal(
    projectVisibleTurnContent({
      role: 'assistant',
      contentType: 'text',
      text: 'Download: [report](https://files.oaiusercontent.com/file-1?sig=secret123)'
    }),
    'Download: [report]([provider-file])'
  );
});

test('privacy projection sanitizes error payloads and drops sensitive fields', () => {
  const err = Object.assign(
    new Error('upstream failed with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 and https://files.oaiusercontent.com/x?sig=abc'),
    {
      code: 'upstream_failed',
      data: {
        provider: 'chatgpt',
        reason: 'http_403',
        cookie: '__Secure-1PSID=secret1234567890',
        signedUrl: 'https://files.oaiusercontent.com/file-1?sig=secret',
        availableOptions: {
          models: [{ label: 'GPT-6.3 Astra', signedUrl: 'https://files.oaiusercontent.com/bad?sig=1' }]
        }
      }
    }
  );
  const safe = sanitizeErrorPayload(err);
  assert.equal(safe.code, 'upstream_failed');
  assert.equal(detectForbiddenSecret(JSON.stringify(safe)).forbidden, false);
  assert.equal(safe.data.cookie, undefined);
  assert.equal(safe.data.signedUrl, undefined);
  assert.equal(safe.data.availableOptions.models[0].signedUrl, undefined);
  assert.equal(safe.data.availableOptions.models[0].label, 'GPT-6.3 Astra');
  assert.equal(redactForbiddenSecrets('Bearer secret_token_123456789'), '[redacted-secret]');
});
