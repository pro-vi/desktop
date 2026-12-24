#!/usr/bin/env node
import { app, Notification, BrowserWindow, ipcMain, shell, Menu, dialog, systemPreferences } from 'electron';
import path from 'node:path';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  createBrowserBackend,
  resolveBrowserBackend,
  resolveChromeDebugPort,
  resolveChromeExecutablePath,
  resolveChromeProfileMode,
  resolveChromeProfileName
} from './browser-backend.mjs';
import { createProviderControllerFactory } from './provider-controller-factory.mjs';
import { siteSupport } from './providers/descriptors.mjs';
import {
  loadChatGptCompatibilityProfile,
  serializeChatGptCompatibilityStatus
} from './chatgpt-compatibility.mjs';
import { createCompatibilityStore } from './compatibility-store.mjs';
import { startHttpApi } from './http-api.mjs';
import { createChatGptExportReader } from './chatgpt-export-reader.mjs';
import { createConversationCatalogStore } from './conversation-catalog-store.mjs';
import {
  createChatGptRouteVerifier,
  createConversationCatalogService
} from './conversation-catalog-sync.mjs';
import { createElectronExportImportGrants } from './export-import-grants.mjs';
import { createPrivateLibraryBlobStore } from './library-blob-store.mjs';
import { recoverTranscriptLibraryStartup } from './library-startup.mjs';
import { privateFileSystem } from './private-filesystem.mjs';
import { createTranscriptReadService } from './transcript-read.mjs';
import { createLocalArtifactIndex } from './local-artifact-index.mjs';
import { createTailCaptureCache } from './tail-capture-cache.mjs';
import { createTranscriptQueryService } from './transcript-query-service.mjs';
import { createProviderTabOperationLeases } from './provider-tab-operation-leases.mjs';
import { TabManager } from './tab-manager.mjs';
import {
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from './transcript-sync.mjs';
import { createTranscriptStore } from './transcript-store.mjs';
import { trackAppRevision } from './app-revision.mjs';
import { claimFolder, defaultStateDir, ensureToken, readSettings, writeSettings, defaultSettings, writeState } from './state.mjs';
import { createWatchFolderManager } from './watch-folder.mjs';
import { cleanupRuntimeResources, createGracefulShutdown, registerShutdownSignals } from './shutdown.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function argFlag(name) {
  return process.argv.includes(name);
}

function argValue(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  return process.argv[idx + 1] || null;
}

function buildChromeUserAgent() {
  const platform =
    process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : process.platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  const chromeVersion = process.versions?.chrome || '120.0.0.0';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

function resolveMaxTabs(settings) {
  const fromEnv = Number(process.env.AGENTIFY_DESKTOP_MAX_TABS || '');
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
  const fromSettings = Number(settings?.maxTabs);
  if (Number.isFinite(fromSettings) && fromSettings > 0) return Math.floor(fromSettings);
  return defaultSettings().maxTabs;
}

async function loadSelectors(stateDir) {
  const defaults = JSON.parse(await fs.readFile(path.join(__dirname, 'selectors.json'), 'utf8'));
  const overridePath = path.join(stateDir, 'selectors.override.json');
  const selectorOverrides = {};
  try {
    const override = JSON.parse(await fs.readFile(overridePath, 'utf8'));
    if (override && typeof override === 'object') {
      const cleaned = {};
      for (const [k, v] of Object.entries(override)) {
        if (!Object.prototype.hasOwnProperty.call(defaults, k)) continue;
        if (typeof v !== 'string' || !v.trim()) continue;
        cleaned[k] = v.trim();
      }
      Object.assign(selectorOverrides, cleaned);
    }
  } catch {}
  return { selectors: { ...defaults, ...selectorOverrides }, selectorOverrides };
}

async function loadVendors() {
  const raw = await fs.readFile(path.join(__dirname, 'vendors.json'), 'utf8');
  const parsed = JSON.parse(raw || '{}');
  const vendors = Array.isArray(parsed?.vendors) ? parsed.vendors : [];
  const cleaned = [];
  for (const v of vendors) {
    if (!v || typeof v !== 'object') continue;
    const id = String(v.id || '').trim();
    const name = String(v.name || '').trim();
    const url = String(v.url || '').trim();
    if (!id || !name || !url) continue;
    cleaned.push({ id, name, url, support: siteSupport(id) });
  }
  return cleaned;
}

// Asks the app that has this folder to show its window, as every second start
// does. Returns false when none answers: it is starting, ending or hung.
// The module is named without "./", so that app-revision.mjs does not count it: an
// app uses it only here, while it starts, so a change to it needs no restart.
async function showRunningApp(stateDir) {
  const signal = AbortSignal.timeout(5_000);
  try {
    const { ensureDesktopRunning, requestJson } = await import(new URL('mcp-lib.mjs', import.meta.url).href);
    const running = await ensureDesktopRunning({ stateDir, start: false, signal });
    await requestJson({ ...running, method: 'POST', path: '/show', signal });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  let browserBackend = null;
  let watchFolders = null;
  let server = null;
  let exportImportGrants = null;
  let releaseStateDir = null;
  try {
    // An MCP session can outlive the folder it runs in and start the app from
    // there. Resolving any path would then throw, and every query with it.
    try {
      process.cwd();
    } catch {
      process.chdir('/');
    }
    const stateDir = argValue('--state-dir') || defaultStateDir();
    const basePort = Number(argValue('--port') || process.env.AGENTIFY_DESKTOP_PORT || 0);
    const startMinimized = argFlag('--start-minimized');

  // Reduce obvious automation fingerprints (best-effort).
  try {
    app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
  } catch {}
  try {
    app.userAgentFallback = buildChromeUserAgent();
  } catch {}
  try {
    process.title = 'Agentify Desktop';
  } catch {}

  // After apps that crashed or were killed within seconds of their start, macOS can
  // ask whether to reopen the windows, and Electron gets ready only once someone has
  // answered (macOS 26.7.1, Electron 39.8.10). The app opens its windows itself.
  if (process.platform === 'darwin') systemPreferences.registerDefaults({ ApplePersistenceIgnoreState: true });
  app.setName('Agentify Desktop');
  const profileDir = path.join(stateDir, 'electron-user-data');
  app.setPath('userData', profileDir);
  releaseStateDir = claimFolder(stateDir);
  if (!releaseStateDir && !await showRunningApp(stateDir)) releaseStateDir = claimFolder(stateDir, { waitMs: 5_000 });
  if (releaseStateDir) {
    // An app lets go of its state folder when Electron quits, and of its profile
    // when its process is gone. That takes a moment, in which it closes the
    // profile, but on a busy Mac it took over 30 s (Electron 39.8.10). So after 5 s
    // the next app opens the profile anyway, and claims it when it quits itself.
    app.on('quit', () => {
      // Someone may have removed the folder by then. It must not come back.
      try {
        if (existsSync(profileDir)) claimFolder(profileDir);
      } catch {}
      app.releaseSingleInstanceLock();
      releaseStateDir();
    });
    claimFolder(profileDir, { waitMs: 5_000 });
  }
  if (!releaseStateDir || !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // A start that fails can close the last window. Without a listener Electron
  // would then end the app before its error is saved and shown.
  app.on('window-all-closed', () => {});
  const appRevision = trackAppRevision({ root: __dirname });

  let pendingSecondInstanceFocus = false;
  let focusDefaultTab = null;
  // From a second start on Windows. Elsewhere that one asks through showRunningApp.
  app.on('second-instance', () => {
    if (typeof focusDefaultTab === 'function') focusDefaultTab();
    else pendingSecondInstanceFocus = true;
  });

  // An app whose Electron lock met one that was just ending never gets ready on
  // macOS (Electron 39.8.10). It ends, so that the folder is free for the next.
  // No caller waits longer than this for an app.
  const neverReady = setTimeout(() => app.exit(0), 30_000);
  await app.whenReady();
  clearTimeout(neverReady);

  const token = await ensureToken(stateDir);
  const { selectors, selectorOverrides } = await loadSelectors(stateDir);
  const chatGptCompatibilityProfile = await loadChatGptCompatibilityProfile();
  const vendors = await loadVendors();
  let settings = await readSettings(stateDir);
  const browserBackendKind = resolveBrowserBackend({ settings });
  const compatibilityStore = createCompatibilityStore(stateDir, {
    contractHash: chatGptCompatibilityProfile.contractHash,
    capabilityIds: chatGptCompatibilityProfile.capabilities.map(({ id }) => id),
    capabilityModes: Object.fromEntries(
      chatGptCompatibilityProfile.capabilities.map(({ id, terminalMode }) => [id, terminalMode])
    )
  });
  await compatibilityStore.load();
  const getCompatibilityStatus = () => serializeChatGptCompatibilityStatus(compatibilityStore.getSnapshot());
  const chromeExecutablePath = resolveChromeExecutablePath({ settings });
  const chromeDebugPort = resolveChromeDebugPort({ settings });
  const chromeProfileMode = resolveChromeProfileMode({ settings });
  const chromeProfileName = resolveChromeProfileName({ settings });
  const serverId = crypto.randomUUID();

  const notify = (body) => {
    try {
      const n = new Notification({ title: 'Agentify Desktop', body });
      n.show();
    } catch {}
  };

  const onNeedsAttention = async ({ reason }) => {
    if (reason === 'all_clear') return;
    if (reason?.kind === 'login') notify('Agentify needs attention. Please sign in to ChatGPT.');
    else if (reason?.kind === 'ui') notify('Agentify is stuck. Please bring ChatGPT to a ready state (UI changed, blocked, or needs a click).');
    else notify('Agentify needs a human check. Please solve the CAPTCHA.');
  };

  let controlWin = null;
  let quitting = false;
  const showControlCenter = async () => {
    if (controlWin && !controlWin.isDestroyed()) {
      if (controlWin.isMinimized()) controlWin.restore();
      controlWin.show();
      controlWin.focus();
      return;
    }
    controlWin = new BrowserWindow({
      width: 520,
      height: 720,
      show: !startMinimized,
      title: 'Agentify Desktop',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, 'ui', 'preload.cjs')
      }
    });
    controlWin.setMenuBarVisibility(false);
    controlWin.on('close', (e) => {
      if (quitting) return;
      try {
        e.preventDefault();
        controlWin.hide();
      } catch {}
    });
    await controlWin.loadFile(path.join(__dirname, 'ui', 'control-center.html'));
  };

  const emitTabsChanged = () => {
    try {
      if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('agentify:tabsChanged');
    } catch {}
  };
  const emitRunsChanged = () => {
    try {
      if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('agentify:runsChanged');
    } catch {}
  };
  const emitLibraryChanged = () => {
    try {
      if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('agentify:libraryChanged');
    } catch {}
  };
  compatibilityStore.subscribe(() => emitTabsChanged());
  browserBackend = await createBrowserBackend({
    kind: browserBackendKind,
    stateDir,
    windowDefaults: { width: 1100, height: 800, show: !startMinimized, title: 'Agentify Desktop' },
    userAgent: app.userAgentFallback,
    onChanged: emitTabsChanged,
    allowAuthPopups: () => settings?.allowAuthPopups !== false,
    BrowserWindowClass: BrowserWindow,
    chromeExecutablePath,
    chromeDebugPort,
    chromeProfileMode,
    chromeProfileName
  });
  const browserState = await browserBackend.start();
  watchFolders = createWatchFolderManager({
    stateDir,
    onIngested: async () => {
      emitTabsChanged();
    }
  });
  await watchFolders.start();

  let transcriptQuery = null;
  const tabs = new TabManager({
    browserBackend,
    maxTabs: resolveMaxTabs(settings),
    onNeedsAttention,
    onChanged: emitTabsChanged,
    // The HTTP server starts after the tab manager; a tab that closes before
    // it exists has nothing kept there to forget.
    onClosed: (tabId) => server?.forgetTab(tabId),
    createController: createProviderControllerFactory({
      selectors,
      selectorOverrides,
      chatGptCompatibilityProfile,
      compatibilityStore,
      browserBackendKind,
      stateDir,
      serverId,
      onBlockedForTab: async (tabId, st) => await tabs.needsAttention(tabId, st),
      onUnblockedForTab: async (tabId) => await tabs.resolvedAttention(tabId),
      onMutationStart: async ({ identity, documentUrl }) => {
        await transcriptQuery?.onMutationStart?.(identity, { expectedDocumentUrl: documentUrl || null });
      },
      onMutationResolved: async ({ identity, state }) => {
        await transcriptQuery?.onMutationResolved?.(identity, state);
      }
    })
  });

  const transcriptBlobs = createPrivateLibraryBlobStore({ stateDir, fileSystem: privateFileSystem });
  const catalogStore = createConversationCatalogStore({
    stateDir,
    blobs: transcriptBlobs,
    fileSystem: privateFileSystem
  });
  const transcriptStore = createTranscriptStore({
    stateDir,
    blobs: transcriptBlobs,
    fileSystem: privateFileSystem
  });
  const libraryStartup = await recoverTranscriptLibraryStartup({ transcriptStore, catalogStore });
  const providerTabOperations = createProviderTabOperationLeases();
  exportImportGrants = createElectronExportImportGrants({ dialog });
  const requestExportGrant = async ({ profileScopeId, browserWindow = null } = {}) => {
    return await exportImportGrants.request({ profileScopeId, browserWindow });
  };
  const catalogSync = createConversationCatalogService({
    store: catalogStore,
    blobs: transcriptBlobs,
    grants: exportImportGrants,
    exportReader: createChatGptExportReader(),
    routeVerifier: createChatGptRouteVerifier({ tabs, providerTabOperations }),
    onChanged: emitLibraryChanged
  });
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const tailCaptureCache = createTailCaptureCache();
  const transcriptCapturePort = createProviderTranscriptCapturePort({ tabs, providerTabOperations });
  const transcriptSync = createTranscriptSyncService({
    store: transcriptStore,
    blobs: transcriptBlobs,
    capture: transcriptCapturePort,
    providerTabOperations,
    localArtifactIndex,
    tailCache: tailCaptureCache,
    onSourceForgotten: ({ revokedLifetimeId, identityKey }) => {
      transcriptQuery?.onSourceForgotten?.(revokedLifetimeId, identityKey);
    },
    onChanged: emitLibraryChanged
  });
  const transcriptRead = createTranscriptReadService({
    sources: transcriptStore,
    imported: catalogStore,
    blobs: transcriptBlobs
  });
  transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs: transcriptBlobs,
    imported: catalogStore,
    tailCache: tailCaptureCache,
    localArtifactIndex,
    capturePort: transcriptCapturePort,
    resolveSource: transcriptSync.resolveSource
  });

  // Default tab for legacy callers (no tabId).
  const defaultVendor =
    vendors.find((v) => v.id === 'chatgpt') ||
    vendors[0] || { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' };
  const defaultTabId = await tabs.createTab({
    key: 'default',
    name: 'default',
    url: defaultVendor.url,
    show: !startMinimized,
    protectedTab: true,
    vendorId: defaultVendor.id,
    vendorName: defaultVendor.name
  });

  focusDefaultTab = () => {
    try {
      const win = tabs.getWindowById(defaultTabId);
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    } catch {}
  };
  if (pendingSecondInstanceFocus) focusDefaultTab();

  const buildMenu = () => {
    const template = [
      {
        label: 'Agentify Desktop',
        submenu: [
          { label: 'Control Center', accelerator: 'CmdOrCtrl+Shift+A', click: () => showControlCenter().catch(() => {}) },
          { label: 'Show Default Tab', accelerator: 'CmdOrCtrl+Shift+D', click: () => focusDefaultTab?.() },
          { type: 'separator' },
          { label: 'Quit', role: 'quit' }
        ]
      },
      {
        label: 'Tabs',
        submenu: [
          {
            label: 'New ChatGPT Tab',
            click: async () => {
              try {
                await tabs.createTab({ url: defaultVendor.url, vendorId: defaultVendor.id, vendorName: defaultVendor.name, show: true });
              } catch {}
            }
          }
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' }
        ]
      }
    ];
    try {
      Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    } catch {}
  };
  buildMenu();
  try {
    if (process.platform === 'darwin' && app.dock) {
      const dockMenu = Menu.buildFromTemplate([
        { label: 'Control Center', click: () => showControlCenter().catch(() => {}) },
        { label: 'Show Default Tab', click: () => focusDefaultTab?.() }
      ]);
      app.dock.setMenu(dockMenu);
    }
  } catch {}

  ipcMain.handle('agentify:getState', async () => {
    return {
      ok: true,
      vendors,
      tabs: tabs.listTabs(),
      maxTabs: tabs.maxTabs,
      defaultTabId,
      stateDir,
      browserBackend: browserBackendKind,
      browser: browserState,
      compatibility: getCompatibilityStatus(),
      libraryStartup,
      runtime: server?.getRuntimeState?.() || { inflightQueries: 0, providerSlots: { max: settings.maxInflightQueries || 3, activeLeases: [], queued: [] }, activeQueries: [] }
    };
  });

  ipcMain.handle('agentify:getSettings', async () => {
    settings = await readSettings(stateDir);
    return settings;
  });

  ipcMain.handle('agentify:requestExportGrant', async (_evt, args) => {
    return await requestExportGrant({
      profileScopeId: args?.profileScopeId,
      browserWindow: controlWin && !controlWin.isDestroyed() ? controlWin : null
    });
  });

  ipcMain.handle('agentify:importChatGptExport', async (_evt, args) => {
    return await catalogSync.importExport(args || {});
  });

  ipcMain.handle('agentify:getCatalog', async (_evt, args) => {
    return await catalogSync.list(args || {});
  });

  ipcMain.handle('agentify:getCatalogImports', async () => {
    return await catalogSync.listImports();
  });

  ipcMain.handle('agentify:getTranscriptSources', async () => {
    return await transcriptSync.list();
  });

  ipcMain.handle('agentify:syncTranscript', async (_evt, args) => {
    return await transcriptSync.sync(args?.sourceId, 'manual');
  });

  ipcMain.handle('agentify:forgetTranscript', async (_evt, args) => {
    if (args?.confirm !== true) {
      const error = new Error('transcript_confirmation_required');
      error.code = 'transcript_confirmation_required';
      throw error;
    }
    return await transcriptSync.forget(args?.sourceId);
  });

  ipcMain.handle('agentify:verifyCatalogConversation', async (_evt, args) => {
    return await catalogSync.verifyByNavigation(args?.identity, args?.key);
  });

  ipcMain.handle('agentify:reassignCatalogImport', async (_evt, args) => {
    return await catalogSync.reassignImportScope(args || {});
  });

  ipcMain.handle('agentify:setSettings', async (_evt, args) => {
    if (args?.reset) {
      settings = await writeSettings(defaultSettings(), stateDir);
      tabs.setMaxTabs(resolveMaxTabs(settings));
      return settings;
    }
    const next = { ...settings };
    const has = (k) => Object.prototype.hasOwnProperty.call(args || {}, k);
    if (has('maxInflightQueries')) next.maxInflightQueries = args.maxInflightQueries;
    if (has('maxTabs')) next.maxTabs = args.maxTabs;
    if (has('maxQueriesPerMinute')) next.maxQueriesPerMinute = args.maxQueriesPerMinute;
    if (has('minTabGapMs')) next.minTabGapMs = args.minTabGapMs;
    if (has('minGlobalGapMs')) next.minGlobalGapMs = args.minGlobalGapMs;
    if (has('browserBackend')) next.browserBackend = args.browserBackend;
    if (has('chromeDebugPort')) next.chromeDebugPort = args.chromeDebugPort;
    if (has('chromeExecutablePath')) next.chromeExecutablePath = args.chromeExecutablePath;
    if (has('chromeProfileMode')) next.chromeProfileMode = args.chromeProfileMode;
    if (has('chromeProfileName')) next.chromeProfileName = args.chromeProfileName;
    if (has('showTabsByDefault')) next.showTabsByDefault = args.showTabsByDefault;
    if (has('allowAuthPopups')) next.allowAuthPopups = args.allowAuthPopups;
    if (has('defaultProjectUrl')) next.defaultProjectUrl = args.defaultProjectUrl;
    if (has('defaultChatModeIntent')) next.defaultChatModeIntent = args.defaultChatModeIntent;
    if (has('defaultImageProjectUrl')) next.defaultImageProjectUrl = args.defaultImageProjectUrl;
    if (has('defaultImageModeIntent')) next.defaultImageModeIntent = args.defaultImageModeIntent;
    if (has('defaultImageKey')) next.defaultImageKey = args.defaultImageKey;
    if (args?.acknowledge) next.acknowledgedAt = new Date().toISOString();
    settings = await writeSettings(next, stateDir);
    tabs.setMaxTabs(resolveMaxTabs(settings));
    return settings;
  });

  ipcMain.handle('agentify:createTab', async (_evt, args) => {
    const vendorId = String(args?.vendorId || '').trim() || 'chatgpt';
    const vendor = vendors.find((v) => v.id === vendorId) || vendors.find((v) => v.id === 'chatgpt') || vendors[0];
    if (!vendor) throw new Error('missing_vendor');
    const key = args?.key ? String(args.key).trim() : '';
    const name = args?.name ? String(args.name).trim() : '';
    const show = !!args?.show;

    const tabId = key
      ? await tabs.ensureTab({ key, name: name || null, url: vendor.url, vendorId: vendor.id, vendorName: vendor.name })
      : await tabs.createTab({ name: name || null, show, url: vendor.url, vendorId: vendor.id, vendorName: vendor.name });

    if (show) {
      const win = tabs.getWindowById(tabId);
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    }
    return { ok: true, tabId };
  });

  ipcMain.handle('agentify:showTab', async (_evt, args) => {
    const tabId = String(args?.tabId || '').trim();
    if (!tabId) throw new Error('missing_tabId');
    const win = tabs.getWindowById(tabId);
    if (win.isMinimized?.()) win.restore?.();
    win.show?.();
    win.focus?.();
    return { ok: true };
  });

  ipcMain.handle('agentify:hideTab', async (_evt, args) => {
    const tabId = String(args?.tabId || '').trim();
    if (!tabId) throw new Error('missing_tabId');
    const win = tabs.getWindowById(tabId);
    win.minimize?.();
    return { ok: true };
  });

  const setTabsVisible = async (visible) => {
    let changed = 0;
    for (const tab of tabs.listTabs()) {
      try {
        const win = tabs.getWindowById(tab.id);
        if (visible) {
          if (win.isMinimized?.()) win.restore?.();
          win.show?.();
          win.focus?.();
        } else {
          win.minimize?.();
        }
        changed += 1;
      } catch {}
    }
    emitTabsChanged();
    return { ok: true, changed };
  };

  ipcMain.handle('agentify:setTabsVisible', async (_evt, args) => {
    return await setTabsVisible(!!args?.visible);
  });

  ipcMain.handle('agentify:showAllTabs', async () => {
    return await setTabsVisible(true);
  });

  ipcMain.handle('agentify:hideAllTabs', async () => {
    return await setTabsVisible(false);
  });

  ipcMain.handle('agentify:closeTab', async (_evt, args) => {
    const tabId = String(args?.tabId || '').trim();
    if (!tabId) throw new Error('missing_tabId');
    if (tabId === defaultTabId) throw new Error('default_tab_protected');
    await tabs.closeTab(tabId);
    return { ok: true };
  });
  ipcMain.handle('agentify:stopQuery', async (_evt, args) => {
    const tabId = String(args?.tabId || '').trim() || defaultTabId;
    return await server?.stopActiveQuery?.({ tabId, runId: args?.runId });
  });
  ipcMain.handle('agentify:getRuns', async (_evt, args) => {
    const includeArchived = !!args?.includeArchived;
    const limit = Number(args?.limit) || 100;
    const runs = await server?.listRuns?.({ includeArchived, limit }) || [];
    return { ok: true, runs };
  });
  ipcMain.handle('agentify:openRun', async (_evt, args) => {
    const runId = String(args?.runId || '').trim();
    if (!runId) throw new Error('missing_run_id');
    return await server?.openRun?.({ runId, timeoutMs: args?.timeoutMs, show: args?.show !== false });
  });
  ipcMain.handle('agentify:retryRun', async (_evt, args) => {
    const runId = String(args?.runId || '').trim();
    if (!runId) throw new Error('missing_run_id');
    return await server?.retryRun?.({
      runId,
      timeoutMs: args?.timeoutMs,
      fireAndForget: !!args?.fireAndForget,
      show: !!args?.show,
      source: 'ui'
    });
  });
  ipcMain.handle('agentify:archiveRun', async (_evt, args) => {
    const runId = String(args?.runId || '').trim();
    if (!runId) throw new Error('missing_run_id');
    const archived = await server?.archiveRun?.({ runId });
    return {
      ok: true,
      runId: archived?.id || runId,
      archivedAt: archived?.archivedAt || null
    };
  });

  ipcMain.handle('agentify:openStateDir', async () => {
    const result = await shell.openPath(stateDir);
    if (result) throw new Error(result);
    return { ok: true };
  });

  ipcMain.handle('agentify:openArtifactsDir', async () => {
    await fs.mkdir(path.join(stateDir, 'artifacts'), { recursive: true });
    const result = await shell.openPath(path.join(stateDir, 'artifacts'));
    if (result) throw new Error(result);
    return { ok: true };
  });

  ipcMain.handle('agentify:openWatchFolder', async (_evt, args) => {
    const targetName = String(args?.name || '').trim();
    const selected = await watchFolders.getFolderByName(targetName);
    if (!selected) throw new Error('watch_folder_not_found');
    const folderPath = selected.path;
    await fs.mkdir(folderPath, { recursive: true });
    const result = await shell.openPath(folderPath);
    if (result) throw new Error(result);
    return { ok: true, folderPath, folder: selected };
  });

  ipcMain.handle('agentify:listWatchFolders', async () => {
    const folders = await watchFolders.listFolders();
    return { ok: true, folders };
  });

  ipcMain.handle('agentify:addWatchFolder', async (_evt, args) => {
    const folder = await watchFolders.addFolder({
      name: String(args?.name || '').trim(),
      folderPath: String(args?.path || '').trim()
    });
    emitTabsChanged();
    return { ok: true, folder };
  });

  ipcMain.handle('agentify:removeWatchFolder', async (_evt, args) => {
    const deleted = await watchFolders.removeFolder({ name: String(args?.name || '').trim() });
    emitTabsChanged();
    return { ok: true, deleted };
  });

  ipcMain.handle('agentify:pickWatchFolder', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !Array.isArray(res.filePaths) || !res.filePaths[0]) return { ok: true, path: null };
    return { ok: true, path: res.filePaths[0] };
  });

  ipcMain.handle('agentify:scanWatchFolders', async () => {
    const result = await watchFolders.scan();
    emitTabsChanged();
    return { ok: true, ...(result || {}) };
  });

  // Launch control center only after IPC handlers are registered,
  // otherwise early renderer calls can race and fail with missing handlers.
  await showControlCenter().catch(() => {});

  const requestAgentExportGrant = async ({ profileScopeId }) => {
    let browserWindow = BrowserWindow.getFocusedWindow() || controlWin;
    if (!browserWindow || browserWindow.isDestroyed?.()) browserWindow = null;
    if (browserWindow) {
      // Foregrounding is best-effort. Keep the valid parent when one action is
      // unavailable, and avoid persistent window-level mutations around a
      // human-owned native dialog.
      const foregroundActions = [
        () => browserWindow.isMinimized?.() && browserWindow.restore?.(),
        () => browserWindow.show?.(),
        () => browserWindow.moveTop?.(),
        () => browserWindow.focus?.(),
        () => app.show?.(),
        () => app.focus?.({ steal: true })
      ];
      for (const action of foregroundActions) {
        try {
          action();
        } catch {}
      }
    }
    return await requestExportGrant({ profileScopeId, browserWindow });
  };

  let port = basePort;
  const tries = port === 0 ? 1 : 20;
  for (let i = 0; i < tries; i++) {
    try {
      server = await startHttpApi({
        port,
        token,
        tabs,
        defaultTabId,
        vendors,
        serverId,
        appRevision,
        stateDir,
        transcriptSync,
        transcriptRead,
        transcriptQuery,
        localArtifactIndex,
        catalogSync,
        requestExportGrant: requestAgentExportGrant,
        providerTabOperations,
        getSettings: async () => settings,
        onShow: async ({ tabId }) => {
          const win = tabs.getWindowById(tabId || defaultTabId);
          if (win.isMinimized?.()) win.restore?.();
          win.show?.();
          win.focus?.();
        },
        onHide: async ({ tabId }) => {
          const win = tabs.getWindowById(tabId || defaultTabId);
          win.minimize?.();
        },
        onShutdown: async () => {
          try {
            server?.close?.();
          } catch {}
          app.quit();
        },
        onOpenArtifactsFolder: async ({ folderPath }) => {
          await fs.mkdir(folderPath, { recursive: true });
          const result = await shell.openPath(folderPath);
          return !result;
        },
        onWatchFoldersList: async () => await watchFolders.listFolders(),
        onAddWatchFolder: async ({ name, folderPath }) => await watchFolders.addFolder({ name, folderPath }),
        onRemoveWatchFolder: async ({ name }) => await watchFolders.removeFolder({ name }),
        onOpenWatchFolder: async ({ folderPath }) => {
          await fs.mkdir(folderPath, { recursive: true });
          const result = await shell.openPath(folderPath);
          return !result;
        },
        onScanWatchFolder: async () => await watchFolders.scan(),
        onRuntimeChanged: async () => {
          emitTabsChanged();
        },
        onRunsChanged: async () => {
          emitRunsChanged();
        },
        getCompatibilityStatus,
        getStatus: async ({ tabId }) => {
          const controller = tabId ? tabs.getControllerById(tabId) : tabs.getControllerById(defaultTabId);
          const url = await controller.getUrl().catch(() => '');
          const challenge = await controller.detectChallenge().catch(() => null);
          return {
            ok: true,
            tabId: tabId || defaultTabId,
            url,
            blocked: !!challenge?.blocked,
            promptVisible: !!challenge?.promptVisible,
            kind: challenge?.kind || null,
            indicators: challenge?.indicators || null,
            tabs: tabs.listTabs()
          };
        }
      });
      try {
        port = server.address().port;
      } catch {}
      break;
    } catch (e) {
      if (e?.code === 'EADDRINUSE') {
        port += 1;
        continue;
      }
      throw e;
    }
  }
  if (!server) throw new Error('http_api_start_failed');

  await writeState({ ok: true, port, pid: process.pid, serverId, startedAt: new Date().toISOString() }, stateDir);

  const shutdown = createGracefulShutdown({
    closeServer: (done) => {
      try {
        if (!server?.listening) {
          done?.();
          return;
        }
        server.close(async () => {
          await server.flushToolUsage();
          done?.();
        });
      } catch {
        done?.();
      }
    },
    stopWatchFolders: async () => {
      await exportImportGrants.closeAll();
      await watchFolders.stop();
    },
    disposeBrowserBackend: async () => {
      await browserBackend.dispose?.();
    },
    setTabsQuitting: () => tabs.setQuitting(true),
    markQuitting: () => {
      quitting = true;
    },
    quitApp: () => app.quit()
  });

  app.on('before-quit', shutdown.handleBeforeQuit);

  registerShutdownSignals({ requestQuit: shutdown.requestQuit });

  app.on('window-all-closed', () => {
    app.quit();
  });

    return { stateDir, browserBackend, watchFolders, server, exportImportGrants };
  } catch (error) {
    error.browserBackend = browserBackend;
    error.watchFolders = watchFolders;
    error.server = server;
    error.exportImportGrants = exportImportGrants;
    error.releaseStateDir = releaseStateDir;
    throw error;
  }
}

main().catch(async (e) => {
  const stateDir = argValue('--state-dir') || defaultStateDir();
  try {
    const maybeServer = typeof e?.server?.close === 'function' ? e.server : null;
    await cleanupRuntimeResources({
      closeServer: (done) => {
        try {
          if (!maybeServer?.listening) {
            done?.();
            return;
          }
          maybeServer.close(() => done?.());
        } catch {
          done?.();
        }
      },
      stopWatchFolders: async () => {
        await e?.exportImportGrants?.closeAll?.();
        await e?.watchFolders?.stop?.();
      },
      disposeBrowserBackend: async () => {
        await e?.browserBackend?.dispose?.();
      }
    });
  } catch {}
  const detail = e?.data?.hint === 'close_regular_chrome_and_retry'
    ? 'Chrome is already using that profile. Fully quit regular Chrome, then retry Agentify Desktop.'
    : e?.message || String(e);
  // Only the app that has the folder writes state.json, and before it lets go: the
  // box below stays until someone closes it, and the next app may start meanwhile.
  if (e?.releaseStateDir) {
    await writeState(
      {
        ok: false,
        error: e?.message || String(e),
        data: e?.data || null,
        startedAt: new Date().toISOString()
      },
      stateDir
    ).catch(() => {});
    app.releaseSingleInstanceLock();
    e.releaseStateDir();
  }
  try {
    dialog.showErrorBox('Agentify Desktop failed to start', detail);
  } catch {}
  console.error('agentify-desktop fatal:', e);
  process.exit(1);
});
