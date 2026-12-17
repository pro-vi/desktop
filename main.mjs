#!/usr/bin/env node
import { app, Notification, BrowserWindow, ipcMain, shell, Menu, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import {
  createBrowserBackend,
  resolveBrowserBackend,
  resolveChromeDebugPort,
  resolveChromeExecutablePath,
  resolveChromeProfileMode,
  resolveChromeProfileName
} from './browser-backend.mjs';
import { ChatGPTController } from './chatgpt-controller.mjs';
import { OneShotController } from './oneshot-engine.mjs';
import { oneShotAdapterFor } from './oneshot-sites/index.mjs';
import {
  createProviderCompatibilityBridge,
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
  createChatGptTranscriptCapture,
  createProviderTranscriptCapturePort,
  createTranscriptSyncService
} from './transcript-sync.mjs';
import { createTranscriptStore } from './transcript-store.mjs';
import { defaultStateDir, ensureToken, readSettings, writeSettings, defaultSettings, writeState } from './state.mjs';
import { createWatchFolderManager } from './watch-folder.mjs';
import { getWorkspace, setWorkspace } from './orchestrator/storage.mjs';
import { logPath as orchestratorLogPath } from './orchestrator/logging.mjs';
import { shouldAllowPopup } from './popup-policy.mjs';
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
    const status = String(v.status || 'planned').trim();
    if (!id || !name || !url) continue;
    cleaned.push({ id, name, url, status });
  }
  return cleaned;
}

async function main() {
  let browserBackend = null;
  let watchFolders = null;
  let server = null;
  let exportImportGrants = null;
  try {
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

  app.setName('Agentify Desktop');
  app.setPath('userData', path.join(stateDir, 'electron-user-data'));
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  let pendingSecondInstanceFocus = false;
  let focusDefaultTab = null;
  app.on('second-instance', () => {
    if (typeof focusDefaultTab === 'function') focusDefaultTab();
    else pendingSecondInstanceFocus = true;
  });

  await app.whenReady();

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
  const orchestrators = new Map(); // key -> { child, pid, startedAt }
  const orchestratorHistory = new Map(); // key -> { pid, startedAt, exitedAt, exitCode, signal, logPath }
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
    popupPolicy: ({ url, vendorId }) =>
      shouldAllowPopup({
        url,
        vendorId,
        allowAuthPopups: settings?.allowAuthPopups !== false
      }),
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

  const tabs = new TabManager({
    browserBackend,
    maxTabs: resolveMaxTabs(settings),
    onNeedsAttention,
    onChanged: emitTabsChanged,
    // The HTTP server starts after the tab manager; a tab that closes before
    // it exists has nothing kept there to forget.
    onClosed: (tabId) => server?.forgetTab(tabId),
    createController: async ({ tabId, page, vendorId, vendorName, recipient }) => {
      const onBlocked = async (st) => {
        await tabs.needsAttention(tabId, st);
      };
      const onUnblocked = async () => {
        await tabs.resolvedAttention(tabId);
      };
      const oneShotAdapter = oneShotAdapterFor(vendorId);
      if (oneShotAdapter) {
        return new OneShotController({ page, adapter: oneShotAdapter, vendorId, vendorName, onBlocked, onUnblocked });
      }
      const compatibilityBridge = createProviderCompatibilityBridge({
        vendorId,
        vendorName,
        selectors,
        selectorOverrides,
        profile: chatGptCompatibilityProfile,
        onCompatibilityObservation: async (observation) => await compatibilityStore.record(observation)
      });
      const controllerSelectors = compatibilityBridge.uiContract.kind === 'chatgpt'
        ? compatibilityBridge.uiContract.legacySelectors
        : selectors;
      const controller = new ChatGPTController({
        page,
        selectors: controllerSelectors,
        vendorId,
        vendorName,
        recipient,
        ...compatibilityBridge,
        compatibilityBackend: browserBackendKind === 'chrome-cdp' ? 'chrome-cdp' : 'electron',
        stateDir,
        onBlocked,
        onUnblocked
      });
      controller.serverId = serverId;
      return controller;
    }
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
  const transcriptSync = createTranscriptSyncService({
    store: transcriptStore,
    blobs: transcriptBlobs,
    capture: createChatGptTranscriptCapture({ tabs, providerTabOperations }),
    providerTabOperations,
    onChanged: emitLibraryChanged
  });
  const transcriptRead = createTranscriptReadService({
    sources: transcriptStore,
    imported: catalogStore,
    blobs: transcriptBlobs
  });
  const localArtifactIndex = createLocalArtifactIndex({ stateDir });
  const tailCaptureCache = createTailCaptureCache();
  const transcriptQuery = createTranscriptQueryService({
    store: transcriptStore,
    blobs: transcriptBlobs,
    imported: catalogStore,
    tailCache: tailCaptureCache,
    localArtifactIndex,
    capturePort: createProviderTranscriptCapturePort({ tabs, providerTabOperations }),
    resolveSource: transcriptSync.resolveSource
  });

  // Default tab for legacy callers (no tabId).
  const defaultVendor =
    vendors.find((v) => v.id === 'chatgpt') ||
    vendors[0] || { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', status: 'supported' };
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
    const runId = String(args?.runId || '').trim() || null;
    return await server?.stopActiveQuery?.({ tabId, runId });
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

  ipcMain.handle('agentify:getOrchestrators', async () => {
    const running = [];
    for (const [k, v] of orchestrators.entries()) {
      if (!v?.child) continue;
      running.push({ key: k, pid: v.pid, startedAt: v.startedAt, logPath: orchestratorLogPath(stateDir, k) });
    }
    const recent = [];
    for (const [k, v] of orchestratorHistory.entries()) {
      recent.push({ key: k, ...v });
    }
    // show most recent first
    recent.sort((a, b) => String(b.exitedAt || '').localeCompare(String(a.exitedAt || '')));
    return { ok: true, running, recent: recent.slice(0, 10) };
  });

  ipcMain.handle('agentify:setWorkspaceForKey', async (_evt, args) => {
    const key = String(args?.key || '').trim();
    const workspace = String(args?.workspace || '').trim();
    if (!key) throw new Error('missing_key');
    if (!workspace) throw new Error('missing_workspace');
    const resolved = path.resolve(workspace);
    const st = await fs.stat(resolved);
    if (!st.isDirectory()) throw new Error('workspace_not_directory');
    if (resolved === path.parse(resolved).root) throw new Error('workspace_cannot_be_filesystem_root');
    await setWorkspace(stateDir, { key, workspace: { root: resolved, allowRoots: [resolved] } });
    return { ok: true };
  });

  ipcMain.handle('agentify:getWorkspaceForKey', async (_evt, args) => {
    const key = String(args?.key || '').trim();
    if (!key) throw new Error('missing_key');
    const ws = await getWorkspace(stateDir, { key });
    return { ok: true, workspace: ws };
  });

  ipcMain.handle('agentify:startOrchestrator', async (_evt, args) => {
    const key = String(args?.key || '').trim();
    if (!key) throw new Error('missing_key');
    if (orchestrators.has(key)) return { ok: true, alreadyRunning: true };

    const ws = await getWorkspace(stateDir, { key });
    const cwd = path.resolve(ws?.root || process.cwd());
    const entry = path.join(__dirname, 'orchestrator.mjs');
    const child = spawn(process.execPath, [entry, '--state-dir', stateDir, '--key', key], {
      cwd,
      stdio: 'ignore',
      env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir }
    });
    const startedAt = new Date().toISOString();
    orchestrators.set(key, { child, pid: child.pid, startedAt });
    child.on('exit', (code, signal) => {
      orchestrators.delete(key);
      orchestratorHistory.set(key, {
        pid: child.pid,
        startedAt,
        exitedAt: new Date().toISOString(),
        exitCode: typeof code === 'number' ? code : null,
        signal: signal || null,
        logPath: orchestratorLogPath(stateDir, key)
      });
      try {
        if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('agentify:tabsChanged');
      } catch {}
    });
    return { ok: true, pid: child.pid };
  });

  ipcMain.handle('agentify:stopOrchestrator', async (_evt, args) => {
    const key = String(args?.key || '').trim();
    if (!key) throw new Error('missing_key');
    const cur = orchestrators.get(key);
    if (!cur?.child) return { ok: true, notRunning: true };
    try {
      cur.child.kill('SIGTERM');
    } catch {}
    orchestrators.delete(key);
    return { ok: true };
  });

  ipcMain.handle('agentify:stopAllOrchestrators', async () => {
    for (const [k, v] of orchestrators.entries()) {
      try {
        v?.child?.kill?.('SIGTERM');
      } catch {}
      orchestrators.delete(k);
    }
    return { ok: true };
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
        stateDir,
        transcriptSync,
        transcriptRead,
        transcriptQuery,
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
    stopOrchestrators: () => {
      for (const v of orchestrators.values()) {
        try {
          v?.child?.kill?.('SIGTERM');
        } catch {}
      }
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
  writeState(
    {
      ok: false,
      error: e?.message || String(e),
      data: e?.data || null,
      startedAt: new Date().toISOString()
    },
    stateDir
  ).catch(() => {});
  try {
    dialog.showErrorBox('Agentify Desktop failed to start', detail);
  } catch {}
  console.error('agentify-desktop fatal:', e);
  process.exit(1);
});
