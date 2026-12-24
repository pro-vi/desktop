const CHATGPT_AUTH_HOST_ALLOWLIST = [
  // OpenAI / ChatGPT auth surfaces.
  'chatgpt.com',
  '.chatgpt.com',
  'openai.com',
  '.openai.com',

  // Common SSO providers used by ChatGPT users.
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'ogs.google.com',
  '.google.com',
  '.googleusercontent.com',
  'login.live.com',
  '.live.com',
  '.microsoft.com',
  '.microsoftonline.com',
  'appleid.apple.com',
  '.apple.com',
  'github.com',
  '.github.com',

  // X/Twitter auth surfaces (used by Grok accounts).
  'x.com',
  '.x.com',
  'twitter.com',
  '.twitter.com',
  'grok.com',
  '.grok.com'
];

const SUPPORTED_VENDOR_IDS = ['chatgpt', 'perplexity', 'claude', 'aistudio', 'gemini', 'grok', 'kimi'];
const VENDOR_HOST_ALLOWLIST = [
  'chatgpt.com',
  '.chatgpt.com',
  'claude.ai',
  '.claude.ai',
  'gemini.google.com',
  '.gemini.google.com',
  'aistudio.google.com',
  '.aistudio.google.com',
  'perplexity.ai',
  '.perplexity.ai',
  'grok.com',
  '.grok.com',
  // Kimi runs one chat app on two sites with separate sign-in: kimi.com for
  // mainland China accounts (WeChat QR, +86 phone, SSO) and kimi.ai for
  // international ones (phone, Google, SSO). Checked on both login dialogs 2026-11-18.
  'kimi.com',
  '.kimi.com',
  'kimi.ai',
  '.kimi.ai'
];

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

function hostMatchesPattern(hostname, pattern) {
  const h = normalizeHostname(hostname);
  const p = normalizeHostname(pattern);
  if (!h || !p) return false;
  if (p.startsWith('.')) return h === p.slice(1) || h.endsWith(p);
  return h === p;
}

export function isAllowedAuthPopupUrl(url, { vendorId = 'chatgpt' } = {}) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;

  const host = normalizeHostname(u.hostname);
  if (!host) return false;

  // Keep behavior conservative: only explicitly allow supported vendor auth flows.
  const vendor = String(vendorId || 'chatgpt').trim().toLowerCase();
  if (!SUPPORTED_VENDOR_IDS.includes(vendor)) return false;

  return CHATGPT_AUTH_HOST_ALLOWLIST.some((pattern) => hostMatchesPattern(host, pattern));
}

// Sign-in code often opens a blank window first and sends it to the sign-in
// address later. The name the page gives that window is the only sign of what it
// is for: Auth0 uses "auth0:authorize:popup" (auth0-spa-js 2.32.0) and MSAL puts
// the login host in it (msal-browser 5.32.0). The disposition is no sign, since
// Electron 39.8.10 reports new-window for every sized popup and foreground-tab
// for every other one. A page picks its own names, so this keeps ordinary blank
// windows closed and is no barrier to a hostile page on an allowed site.
function isAllowedBlankAuthPopup({
  url,
  vendorId = 'chatgpt',
  openerUrl = '',
  frameName = ''
} = {}) {
  const vendor = String(vendorId || 'chatgpt').trim().toLowerCase();
  if (!SUPPORTED_VENDOR_IDS.includes(vendor)) return false;

  const popupUrl = String(url || '').trim().toLowerCase();
  if (popupUrl !== 'about:blank') return false;

  const frame = String(frameName || '').trim().toLowerCase();
  if (!['auth', 'signin', 'login'].some((word) => frame.includes(word))) return false;

  return mayOpenBlankSignInPopup(openerUrl);
}

// Whether a page at this address belongs to a supported or sign-in site.
export function mayOpenBlankSignInPopup(openerUrl) {
  let openerHost = '';
  try {
    openerHost = normalizeHostname(new URL(String(openerUrl || '')).hostname);
  } catch {
    return false;
  }
  if (!openerHost) return false;

  const isVendorHost = VENDOR_HOST_ALLOWLIST.some((pattern) => hostMatchesPattern(openerHost, pattern));
  const isTrustedAuthHost = CHATGPT_AUTH_HOST_ALLOWLIST.some((pattern) => hostMatchesPattern(openerHost, pattern));
  return isVendorHost || isTrustedAuthHost;
}

export function shouldAllowPopup({
  url,
  vendorId = 'chatgpt',
  allowAuthPopups = true,
  openerUrl = '',
  frameName = ''
} = {}) {
  if (!allowAuthPopups) return false;
  if (isAllowedAuthPopupUrl(url, { vendorId })) return true;
  return isAllowedBlankAuthPopup({ url, vendorId, openerUrl, frameName });
}
