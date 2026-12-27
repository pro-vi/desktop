import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

import { atomicWriteFile } from './fs-utils.mjs';
import {
  DEFAULT_CHAT_MODE_INTENT,
  DEFAULT_IMAGE_KEY,
  DEFAULT_IMAGE_MODE_INTENT,
  normalizeChatGptModeIntent,
  normalizePersistedChatGptKeyMeta
} from './chatgpt-mode-intent.mjs';
import {
  conversationUrlForLocation,
  decodePersistedLocation,
  detectProviderFromLocation,
  projectUrlForLocation
} from './provider-location.mjs';
import { detectProviderFromUrl, isSupportedProviderId } from './providers/descriptors.mjs';

export function defaultStateDir(env = process.env) {
  return env.AGENTIFY_DESKTOP_STATE_DIR || path.join(os.homedir(), '.agentify-desktop');
}

function tokenPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'token.txt');
}

function statePath(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'state.json');
}

function settingsPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'settings.json');
}

export function defaultSettings() {
  return {
    browserBackend: 'electron',
    chromeDebugPort: 9222,
    chromeExecutablePath: null,
    chromeProfileMode: 'isolated',
    chromeProfileName: 'Default',

    // Governor defaults (bounded, but large enough for persistent multi-agent work).
    maxTabs: 50,
    maxInflightQueries: 3,
    maxQueriesPerMinute: 12,
    minTabGapMs: 1200,
    minGlobalGapMs: 200,

    // UX defaults.
    showTabsByDefault: false,
    allowAuthPopups: true,
    defaultProjectUrl: null,
    defaultChatModeIntent: DEFAULT_CHAT_MODE_INTENT,
    defaultImageProjectUrl: null,
    defaultImageModeIntent: DEFAULT_IMAGE_MODE_INTENT,
    defaultImageKey: DEFAULT_IMAGE_KEY,

    // Acknowledgment for changing settings (UX only; not required for operation).
    acknowledgedAt: null
  };
}

export function normalizeSettings(input) {
  const d = defaultSettings();
  const s = input && typeof input === 'object' ? input : {};

  const clampInt = (v, { min, max, fallback }) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    const i = Math.floor(n);
    return Math.max(min, Math.min(max, i));
  };

  const clampMs = (v, { min, max, fallback }) => clampInt(v, { min, max, fallback });

  const out = {
    browserBackend: ['electron', 'chrome-cdp'].includes(String(s.browserBackend || '').trim().toLowerCase())
      ? String(s.browserBackend || '').trim().toLowerCase()
      : d.browserBackend,
    chromeDebugPort: clampInt(s.chromeDebugPort, { min: 1024, max: 65535, fallback: d.chromeDebugPort }),
    chromeExecutablePath:
      typeof s.chromeExecutablePath === 'string' && s.chromeExecutablePath.trim() ? s.chromeExecutablePath.trim() : null,
    chromeProfileMode: ['isolated', 'existing'].includes(String(s.chromeProfileMode || '').trim().toLowerCase())
      ? String(s.chromeProfileMode || '').trim().toLowerCase()
      : d.chromeProfileMode,
    chromeProfileName:
      typeof s.chromeProfileName === 'string' && s.chromeProfileName.trim() ? s.chromeProfileName.trim() : d.chromeProfileName,
    maxTabs: clampInt(s.maxTabs, { min: 1, max: 100, fallback: d.maxTabs }),
    maxInflightQueries: clampInt(s.maxInflightQueries, { min: 1, max: 12, fallback: d.maxInflightQueries }),
    maxQueriesPerMinute: clampInt(s.maxQueriesPerMinute, { min: 1, max: 600, fallback: d.maxQueriesPerMinute }),
    minTabGapMs: clampMs(s.minTabGapMs, { min: 0, max: 60_000, fallback: d.minTabGapMs }),
    minGlobalGapMs: clampMs(s.minGlobalGapMs, { min: 0, max: 10_000, fallback: d.minGlobalGapMs }),
    showTabsByDefault: !!s.showTabsByDefault,
    allowAuthPopups: typeof s.allowAuthPopups === 'boolean' ? s.allowAuthPopups : d.allowAuthPopups,
    defaultProjectUrl: typeof s.defaultProjectUrl === 'string' && s.defaultProjectUrl.trim() ? s.defaultProjectUrl.trim() : null,
    defaultChatModeIntent: normalizeChatGptModeIntent(s.defaultChatModeIntent, { fallback: d.defaultChatModeIntent }),
    defaultImageProjectUrl:
      typeof s.defaultImageProjectUrl === 'string' && s.defaultImageProjectUrl.trim() ? s.defaultImageProjectUrl.trim() : null,
    defaultImageModeIntent: normalizeChatGptModeIntent(s.defaultImageModeIntent, { fallback: d.defaultImageModeIntent }),
    defaultImageKey:
      typeof s.defaultImageKey === 'string' && s.defaultImageKey.trim() ? s.defaultImageKey.trim() : d.defaultImageKey,
    acknowledgedAt: typeof s.acknowledgedAt === 'string' && s.acknowledgedAt.trim() ? s.acknowledgedAt.trim() : null
  };
  return out;
}

export async function ensureStateDir(stateDir = defaultStateDir()) {
  await fs.mkdir(stateDir, { recursive: true });
}

// The folder opened, and locked where it can be, or null while another process
// holds the lock.
function openLocked(folder) {
  if (process.platform === 'darwin') {
    const O_EXLOCK = 0x20;    // sys/fcntl.h; Node does not name it (24.14.0)
    try {
      return openSync(folder, constants.O_RDONLY | constants.O_NONBLOCK | O_EXLOCK);
    } catch (error) {
      if (error.code === 'EAGAIN') return null;
    }
  }
  const fd = openSync(folder, constants.O_RDONLY);
  // flock(1) (util-linux 2.38.1) locks the opened folder it is handed, which stays
  // locked while it is open here.
  if (process.platform === 'linux' && spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status === 1) {
    closeSync(fd);
    return null;
  }
  return fd;
}

// Makes this process the only one that has claimed a folder, and returns the
// function that lets go of it. Returns null when another process still has it
// after waitMs.
//
// The app claims its state folder, because Electron's own lock is not enough. On
// macOS and Linux a starting app deletes the lock of one that does not answer
// yet, and an ending app deletes the lock whoever holds it by then (Electron
// 45.8.2). The kernel holds a claim, on the folder itself. It ends with the
// process, however that ends, so nothing is left behind that could be taken for
// a live app.
//
// A folder that cannot be locked counts as free, so that the app still starts.
// Windows needs no claim: there the kernel holds Electron's own lock.
export function claimFolder(folder, { waitMs = 0 } = {}) {
  if (process.platform === 'win32') return () => {};
  mkdirSync(folder, { recursive: true, mode: 0o700 });    // as Electron makes them
  const until = performance.now() + waitMs;
  for (;;) {
    let fd = openLocked(folder);
    if (fd !== null) {
      return () => {
        if (fd !== null) closeSync(fd);
        fd = null;
      };
    }
    if (performance.now() >= until) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

export async function readToken(stateDir = defaultStateDir(), env = process.env) {
  const tokenFromEnv = (env.AGENTIFY_DESKTOP_TOKEN || '').trim();
  if (tokenFromEnv) return tokenFromEnv;
  try {
    return (await fs.readFile(tokenPath(stateDir), 'utf8')).trim();
  } catch {
    return null;
  }
}

export async function writeToken(token, stateDir = defaultStateDir()) {
  await ensureStateDir(stateDir);
  await atomicWriteFile(tokenPath(stateDir), `${token}\n`, { mode: 0o600 });
}

export async function ensureToken(stateDir = defaultStateDir()) {
  const existing = await readToken(stateDir);
  if (existing) return existing;
  const token = crypto.randomBytes(24).toString('hex');
  await writeToken(token, stateDir);
  return token;
}

export async function readState(stateDir = defaultStateDir()) {
  try {
    return JSON.parse(await fs.readFile(statePath(stateDir), 'utf8'));
  } catch {
    return null;
  }
}

export async function writeState(state, stateDir = defaultStateDir()) {
  await ensureStateDir(stateDir);
  await atomicWriteFile(statePath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
}

export async function readSettings(stateDir = defaultStateDir()) {
  try {
    const raw = await fs.readFile(settingsPath(stateDir), 'utf8');
    return normalizeSettings(JSON.parse(raw || '{}'));
  } catch {
    return defaultSettings();
  }
}

export async function writeSettings(settings, stateDir = defaultStateDir()) {
  await ensureStateDir(stateDir);
  const normalized = normalizeSettings(settings);
  await atomicWriteFile(settingsPath(stateDir), `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  return normalized;
}

// --- Key metadata persistence (key -> { vendorId?, location, projectUrl, conversationUrl, modeIntent, pickerIntent? }) ---

export function normalizePersistedKeyMeta(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const explicitVendor = isSupportedProviderId(input.vendorId) ? input.vendorId : null;
    const detectedVendor =
      explicitVendor ||
      detectProviderFromLocation(input.location) ||
      detectProviderFromUrl(input.conversationUrl) ||
      detectProviderFromUrl(input.projectUrl);
    if (detectedVendor && detectedVendor !== 'chatgpt') {
      const location = decodePersistedLocation(input, { vendorId: detectedVendor });
      const modeIntent = typeof input.modeIntent === 'string' && input.modeIntent.trim()
        ? input.modeIntent.trim()
        : null;
      const pickerIntent = input.pickerIntent && typeof input.pickerIntent === 'object' && !Array.isArray(input.pickerIntent)
        ? { ...input.pickerIntent }
        : null;
      return {
        vendorId: detectedVendor,
        location,
        projectUrl: projectUrlForLocation(location),
        conversationUrl: conversationUrlForLocation(location),
        modeIntent,
        ...(pickerIntent ? { pickerIntent } : {})
      };
    }
    const normalizedChatGpt = normalizePersistedChatGptKeyMeta(input);
    const pickerIntent = input.pickerIntent && typeof input.pickerIntent === 'object' && !Array.isArray(input.pickerIntent)
      ? { ...input.pickerIntent }
      : null;
    if (explicitVendor === 'chatgpt' || pickerIntent) {
      return {
        ...(explicitVendor ? { vendorId: explicitVendor } : {}),
        ...normalizedChatGpt,
        ...(pickerIntent ? { pickerIntent } : {})
      };
    }
    return normalizedChatGpt;
  }
  return normalizePersistedChatGptKeyMeta(input);
}

export function projectsPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, 'projects.json');
}

export async function readProjects(stateDir = defaultStateDir()) {
  try {
    const raw = JSON.parse(await fs.readFile(projectsPath(stateDir), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      // Backwards compat: old format stored bare strings (projectUrl only).
      try {
        out[k] = normalizePersistedKeyMeta(v);
      } catch {
        // Preserve an invalid entry so saving another key cannot discard it.
        // The key's consumer validates it again and reports its own error.
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function writeProjects(projects, stateDir = defaultStateDir()) {
  await ensureStateDir(stateDir);
  await atomicWriteFile(projectsPath(stateDir), `${JSON.stringify(projects, null, 2)}\n`);
}
