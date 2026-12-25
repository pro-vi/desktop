import test from 'node:test';
import assert from 'node:assert/strict';

import * as privacyProjection from '../privacy-projection.mjs';
import {
  assertNoForbiddenSecrets,
  detectForbiddenSecret,
  isVisibleProviderContent,
  projectVisibleTurnContent,
  redactForbiddenSecrets,
  sanitizeBrowserText,
  sanitizeErrorPayload
} from '../privacy-projection.mjs';
import { modeReadFailureDetail } from '../run-recipient-contract.mjs';
import { growsOnlyAsItsText } from './fixtures/cpu-time.mjs';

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

test('privacy projection omits dead excluded-type export and allowlists typed error metadata while stripping unlisted or sensitive keys', () => {
  assert.equal(Object.hasOwn(privacyProjection, 'INTERNAL_EXCLUDED_CONTENT_TYPES'), false);

  const safe = sanitizeErrorPayload({
    code: 'model_intent_unsupported',
    message: 'rejected https://files.oaiusercontent.com/bad?sig=secret999',
    data: {
      vendorId: 'chatgpt',
      axis: 'model',
      requested: 'Bearer token_secret_1234567890',
      supported: ['chat', 'work'],
      candidates: [{ label: 'GPT-6.3 Astra', Cookie: '__Secure-1PSID=leak1234567890' }],
      availableOptions: {
        models: [
          {
            label: 'GPT-6.3 Astra',
            compatibleEfforts: [{ label: 'High', sliderIndex: 5, download_url: 'https://files.oaiusercontent.com/a?sig=1' }]
          }
        ]
      },
      providerSlots: { chatgpt: { active: 1, limit: 2 } },
      activeQuery: { runId: 'run-1', tabId: 'tab-1' },
      firstDifference: { index: 4, expected: 'abc', staged: 'abd' },
      retryAfterMs: 1500,
      Cookie: 'session=abc1234567890',
      Authorization: 'Bearer abc1234567890',
      signedUrl: 'https://files.oaiusercontent.com/dl?sig=secret',
      rawHtml: '<div>sensitive</div>',
      body: 'raw upstream body',
      unlistedSecretField: 'should-be-dropped'
    }
  });

  assert.equal(detectForbiddenSecret(JSON.stringify(safe)).forbidden, false);
  assert.equal(safe.data.vendorId, 'chatgpt');
  assert.equal(safe.data.axis, 'model');
  assert.equal(safe.data.requested, '[redacted-secret]');
  assert.deepEqual(safe.data.supported, ['chat', 'work']);
  assert.equal(safe.data.candidates[0].label, 'GPT-6.3 Astra');
  assert.equal(safe.data.candidates[0].Cookie, undefined);
  assert.equal(safe.data.availableOptions.models[0].compatibleEfforts[0].sliderIndex, 5);
  assert.equal(safe.data.availableOptions.models[0].compatibleEfforts[0].download_url, undefined);
  assert.deepEqual(safe.data.providerSlots, { chatgpt: { active: 1, limit: 2 } });
  assert.deepEqual(safe.data.activeQuery, { runId: 'run-1', tabId: 'tab-1' });
  assert.deepEqual(safe.data.firstDifference, { index: 4, expected: 'abc', staged: 'abd' });
  assert.equal(safe.data.retryAfterMs, 1500);
  assert.equal(safe.data.Cookie, undefined);
  assert.equal(safe.data.Authorization, undefined);
  assert.equal(safe.data.signedUrl, undefined);
  assert.equal(safe.data.rawHtml, undefined);
  assert.equal(safe.data.body, undefined);
  assert.equal(safe.data.unlistedSecretField, undefined);
});

test('modeReadFailureDetail redacts Bearer tokens and signed URLs before storing failure prose', () => {
  const raw = 'HTTP 403 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 while loading https://files.oaiusercontent.com/file?sig=secret123';
  const redacted = modeReadFailureDetail(raw);
  assert.equal(typeof redacted, 'string');
  assert.equal(detectForbiddenSecret(redacted).forbidden, false, redacted);
  assert.ok(redacted.includes('[redacted-secret]'));
});

// What the two rules about links find, each as one expression. These are easier
// to check by eye, and take quadratic time on joined links.
const LINK_RULES = {
  signed_provider_download_url: /https?:\/\/[^\s"'<>)]*(?:oaiusercontent\.com|backend-api\/estuary\/content|googleusercontent\.com\/(?:gg|rd-gg|download))[^\s"'<>)]*/gi,
  signed_url_query_parameter: /https?:\/\/[^\s"'<>)]*[?&](?:sig|x-amz-signature|x-goog-signature|x-amz-credential|x-amz-security-token|access_token|token)=[^\s"'<>)]+/gi
};

test('privacy projection finds a secret anywhere in joined links, and masks from the first link to the end', () => {
  const pieces = [
    'http://', 'HTTPS://', 'https://e.com/', 'http://', 'v', 'v', ',', ',', ' ', ')', '=', '?', '&sig',
    'oaiusercontent.com', 'backend-api/estuary/content', 'googleusercontent.com/', 'googleusercontent.com/gg', 'rd-gg', 'Download',
    '?sig=', '&X-Amz-Signature=', '?x-goog-signature=', '&x-amz-credential=', '?x-amz-security-token=', '&access_token=', '?Token='
  ];
  let seed = 1;
  const next = (below) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const check = (text) => {
    const reason = Object.keys(LINK_RULES).find((name) => text.search(LINK_RULES[name]) >= 0) ?? null;
    // Twice, because a look must not depend on the one before it.
    for (let look = 0; look < 2; look += 1) assert.equal(detectForbiddenSecret(text).reason, reason, text);
    const masked = Object.values(LINK_RULES).reduce((rest, rule) => rest.replace(rule, '[redacted-secret]'), text);
    assert.equal(redactForbiddenSecrets(text), masked, text);
    return reason;
  };
  // Every ASCII character and some other white space, before and after the secret.
  for (const code of [...Array(128).keys(), 0xa0, 0x2028, 0x3000, 0xfeff]) {
    const sign = String.fromCharCode(code);
    check(`https://e.com/a${sign}b?sig=v${sign}c`);
    check(`https://e.com/a${sign}b.oaiusercontent.com/${sign}c`);
  }
  const found = { null: 0, signed_provider_download_url: 0, signed_url_query_parameter: 0 };
  for (let i = 0; i < 20_000; i += 1) {
    const text = Array.from({ length: 1 + next(16) }, () => pieces[next(pieces.length)]).join('');
    found[check(text)] += 1;
  }
  assert.ok(Object.values(found).every((count) => count > 3_000), JSON.stringify(found));
});

test('privacy projection masks a signed link whole when its name has brackets or it is written with "&amp;"', () => {
  const links = [
    'https://files.oaiusercontent.com/file(1).pdf?se=1&sig=S3cretValue01',
    'https://e.com/a(1)/b(2).pdf?X-Amz-Signature=S3cretValue01',
    'https://e.com/x?a=1&amp;sig=S3cretValue01',
    'https://e.com/file(1).pdf?a=1&amp;token=S3cretValue01&amp;b=2',
    'HTTPS://e.com/{id}/a\\_b.pdf?a=1&amp;Token=S3cretValue01'
  ];
  for (const link of links) {
    for (const around of [
      'L', '[a](L)', '[a](L).', '[a](L)s', '[a](L),[b](https://ok.com/x)', '|[a](L)|[b](https://ok.com/x)|', '| L | b |', '|L|b|', '- [a](L)\n- b',
      '(see L).', '<L>', '**L**', '_L_', '`L`', '"L"', '{"u":\\"L\\"}', '&quot;L&quot;,&quot;n&quot;:1', '{L}', '《L》后面的字', 'L…', '~~L~~', '\\(L\\) x', '[L](/a)', '{"u":\\"L\\"}\\nthen', '&lt;L&gt;', '&#39;L&#39;', '&#x27;L&#x27;', '&apos;L&apos;', 'L&nbsp;',
      ...[...'，。；：、！？（）'].map((sign) => `L${sign}then`), ...[...'.,:;!?'].map((sign) => `L${sign}`), "fetch('L').then(r => r.json())", '<a href="L">a</a>', '见L，然后打开(二)。', '[L](L)，然后', 'L. Then', 'L\nnext'
    ]) {
      assert.equal(redactForbiddenSecrets(around.replaceAll('L', link)), around.replaceAll('L', '[redacted-secret]'));
    }
  }
  // The mask must not take the name, or the start of the link, by which the next secret is found.
  for (const [text, masked] of [
    ['https://e.com/x?a=1&amp;sig=S3cretValue01|?sig=S3cretValue01', '[redacted-secret]'],
    ['https://e.com/x?a=1&amp;token=Bearer S3cretValue01', 'https://e.com/x?a=1&amp;token=[redacted-secret]'],
    ['https://e.com/a(1)?sig=S3cretValue01;Cookie:a=S3cretValue01 b=S3cretValue01', 'https://e.com/a(1)?sig=S3cretValue01;[redacted-secret]'],
    ['Location: https://e.com/a(1)?sig=S3cretValue01\\r\\nSet-Cookie: session=S3cretValue01', 'Location: [redacted-secret]\\r\\nSet-[redacted-secret]'],
    ['&quot;https://e.com/a(1)?sig=S3cretValue01&quot;,&quot;Bearer S3cretValue01&quot;', '&quot;[redacted-secret]&quot;,&quot;[redacted-secret]&quot;']
  ]) {
    assert.equal(redactForbiddenSecrets(text), masked);
  }
});

test('privacy projection leaves alone what looks like a secret and is none of the known forms', () => {
  for (const text of [
    'See [a](https://e.com/file(1).pdf), (https://e.com/a_(b)) and https://e.com/?q=sig&amp;b=2.', 'https://name:password@e.com/x', 'authorization: bearer abc123def456ghi',
    '`/api?token=abc`, `&amp;token=abc` and `?a=1\\u0026sig=abc`', 'https://e.com/x?a=1\\u0026sig=abc and https://e.com/x?a=1%26sig=abc', 'files.oaiusercontent.com/file(1).pdf?sig=abc', 'https://e.com/a(说明)，见 https://e.com/b(2)?q=1', 'a\u200bb'
  ]) {
    assert.equal(redactForbiddenSecrets(text), text);
  }
});

test('privacy projection describes any error without throwing another', () => {
  // The cookie's name comes near its value only once the token between them is masked.
  const joined = `Cookie: ${'x'.repeat(35)} __Secure-next-auth.session-token=S3cretValue01,a=bcdef`;
  for (const text of ['Cookie: a\rb=S3cretValue01', joined]) {
    assert.equal(sanitizeErrorPayload(new Error(text)).message, '[redacted-secret]');
  }
  const unreadable = { get message() { throw new Error('no'); } };
  for (const error of [{ message: 'x', data: { detail: joined } }, Object.create(null), unreadable]) {
    assert.deepEqual(sanitizeErrorPayload(error), { code: 'internal_error', message: 'internal_error' });
  }
});

// The process that masks a reply serves every session, and does nothing else
// meanwhile.
test('the time that masking takes grows only as its text does, also for text that is made to be slow', () => {
  const units = [
    'https://example.com/a/b,', 'https://e.com/?a=1&b=2,', 'https://e.com/?sig,', 'https://e.com&token', 'http://',
    'Cookie:', 'Cookie: x ', 'Bearer ', 'cf_clearance=ab ', 'https://e.com/(', 'https://e.com/(1)', '](', 'https://e.com/a.', '(', '.'
  ];
  // Signs that begin or end a part of a link, in one long link.
  const inLinks = ['.', '(', '(1)', '{', ']', '](', '\\', '&', '&amp;sig=', '，'];
  const texts = units.map((unit) => (times) => unit.repeat(Math.ceil(400 / unit.length) * times));
  for (const sign of inLinks) texts.push((times) => `https://oaiusercontent.com/a${sign.repeat(400 * times)}a`);
  for (const start of ['Cookie', 'Cookie:', 'Bearer']) texts.push((times) => `${start}${' '.repeat(400 * times)}!`);
  for (const textOf of texts) {
    assert.ok(growsOnlyAsItsText(detectForbiddenSecret, textOf), `looking: ${textOf(1).slice(0, 40)}`);
    assert.ok(growsOnlyAsItsText(redactForbiddenSecrets, textOf), `masking: ${textOf(1).slice(0, 40)}`);
  }
});
