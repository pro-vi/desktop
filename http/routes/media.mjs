import fs from 'node:fs/promises';
import { artifactsRoot, ensureArtifactsDir, listArtifacts } from '../../artifact-store.mjs';
import { deleteBundle, getBundle, listBundles, saveBundle } from '../../bundle-store.mjs';
import { PROVIDER_DESCRIPTORS } from '../../providers/descriptors.mjs';
import {
  getTabIdFromUrl,
  normalizeAbsolutePathList,
  normalizeAbsoluteSinglePath,
  positiveIntOr
} from '../request-fields.mjs';
import { finalizeCompatibilityTerminal, getTabMeta, resolveTab, runExclusive } from '../tab-targets.mjs';
import { collectRegisteredArtifacts } from '../run-outputs.mjs';
import { parseBody, sendJson } from '../router.mjs';

async function saveArtifactsForTab({
  stateDir,
  tabs,
  tabId,
  controller,
  mode = 'images',
  maxImages = 6,
  maxFiles = 6
}) {
  const normalizedMode = String(mode || 'images').trim().toLowerCase();
  if (!['images', 'files', 'all'].includes(normalizedMode)) {
    const err = new Error('invalid_artifact_mode');
    err.data = { mode };
    throw err;
  }
  const meta = getTabMeta(tabs, tabId);
  const outDir = await ensureArtifactsDir({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null
  });
  const realOutDir = await fs.realpath(outDir);
  const candidates = [];

  if ((normalizedMode === 'images' || normalizedMode === 'all') && typeof controller.downloadLastAssistantImages === 'function') {
    const images = await controller.downloadLastAssistantImages({ maxImages, outDir });
    for (const item of images || []) {
      candidates.push({
        kind: 'image',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: { alt: item?.alt || null }
      });
    }
  }

  if ((normalizedMode === 'files' || normalizedMode === 'all') && typeof controller.downloadLastAssistantFiles === 'function') {
    const files = await controller.downloadLastAssistantFiles({ maxFiles, outDir });
    for (const item of files || []) {
      candidates.push({
        kind: 'file',
        filePath: item?.path,
        originalName: item?.name || null,
        mime: item?.mime || null,
        source: item?.source || null,
        meta: null
      });
    }
  }

  const saved = await collectRegisteredArtifacts({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null,
    outDir: realOutDir,
    candidates
  });

  return { dir: outDir, items: saved };
}

async function exportResearchArtifactsForTab({
  stateDir,
  tabs,
  tabId,
  controller,
  maxFiles = 6,
  timeoutMs = 20_000
}) {
  const meta = getTabMeta(tabs, tabId);
  const outDir = await ensureArtifactsDir({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null
  });
  const realOutDir = await fs.realpath(outDir);
  const exported = typeof controller.exportResearchReport === 'function'
    ? await controller.exportResearchReport({ maxFiles, outDir, timeoutMs })
    : {
        files: await controller.downloadLastAssistantFiles({ maxFiles, outDir, linkMode: 'export' }),
        exportedMarkdownPath: null,
        state: null
      };
  const candidates = [];
  for (const item of exported?.files || []) {
    candidates.push({
      kind: 'file',
      filePath: item?.path,
      originalName: item?.name || null,
      mime: item?.mime || null,
      source: item?.source || null,
      meta: { role: 'download' }
    });
  }
  const saved = await collectRegisteredArtifacts({
    stateDir,
    tabId,
    tabKey: meta?.key || null,
    vendorId: meta?.vendorId || null,
    outDir: realOutDir,
    candidates
  });
  return {
    dir: outDir,
    items: saved,
    exportState: exported?.state || null,
    exportedMarkdownPath: exported?.exportedMarkdownPath || null
  };
}

// Gemini's image run saves its full-size images inline during the run and Kimi
// makes none, so latest-image download refuses both before a tab is opened
// (preventing an empty list from reading as "no images").
const assertLatestImageDownload = (vendorId) => {
  const id = String(vendorId || '').trim().toLowerCase();
  const descriptor = Object.hasOwn(PROVIDER_DESCRIPTORS, id) ? PROVIDER_DESCRIPTORS[id] : null;
  if (!descriptor || descriptor.supportsLatestImageDownload) return;
  const error = new Error('image_download_unsupported');
  error.data = { vendorId, generatesImages: descriptor.generatesImages === true };
  throw error;
};

export function createMediaRoutes({
  stateDir, tabs, defaultTabId, vendors, onOpenArtifactsFolder, onWatchFoldersList, onAddWatchFolder,
  onRemoveWatchFolder, onOpenWatchFolder, onScanWatchFolder, assertResearchTab
}) {
  const resolveLatestImageTab = async ({ body, url, showTabsByDefault }) => {
    const tabId = await resolveTab({
      tabs,
      defaultTabId,
      body,
      url,
      showTabsByDefault,
      createIfMissing: true,
      vendors,
      beforeEnsureTab: (vendor) => assertLatestImageDownload(vendor?.id)
    });
    assertLatestImageDownload(getTabMeta(tabs, tabId)?.vendorId);
    return tabId;
  };

  return {
    'POST /download-images': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const maxImages = positiveIntOr(body.maxImages, 6, 50);
      const tabId = await resolveLatestImageTab({ body, url, showTabsByDefault: governor.showTabsByDefault });
      const controller = tabs.getControllerById(tabId);
      let saved;
      try {
        saved = await runExclusive(controller, async () =>
          saveArtifactsForTab({ stateDir, tabs, tabId, controller, mode: 'images', maxImages })
        );
      } catch (error) {
        await finalizeCompatibilityTerminal(controller, 'image', { mode: 'artifact-backed', status: 'failed' });
        throw error;
      }
      const imageCount = saved.items.filter((item) => item?.kind === 'image').length;
      await finalizeCompatibilityTerminal(controller, 'image', {
        mode: 'artifact-backed', status: imageCount > 0 ? 'satisfied' : 'failed', artifactCount: imageCount
      });
      return sendJson(res, 200, { ok: true, tabId, files: saved.items, dir: saved.dir });
    },

    'POST /artifacts/save': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const mode = String(body.mode || 'all').trim().toLowerCase();
      const maxImages = positiveIntOr(body.maxImages, 6, 50);
      const maxFiles = positiveIntOr(body.maxFiles, 6, 50);
      const tabId = mode === 'images' || mode === 'all'
        ? await resolveLatestImageTab({ body, url, showTabsByDefault: governor.showTabsByDefault })
        : await resolveTab({
          tabs,
          defaultTabId,
          body,
          url,
          showTabsByDefault: governor.showTabsByDefault,
          createIfMissing: true,
          vendors
        });
      const controller = tabs.getControllerById(tabId);
      let saved;
      try {
        saved = await runExclusive(controller, async () =>
          saveArtifactsForTab({ stateDir, tabs, tabId, controller, mode, maxImages, maxFiles })
        );
      } catch (error) {
        if (mode === 'images' || mode === 'all') {
          await finalizeCompatibilityTerminal(controller, 'image', { mode: 'artifact-backed', status: 'failed' });
        }
        throw error;
      }
      if (mode === 'images' || mode === 'all') {
        const imageCount = saved.items.filter((item) => item?.kind === 'image').length;
        await finalizeCompatibilityTerminal(controller, 'image', {
          mode: 'artifact-backed', status: imageCount > 0 ? 'satisfied' : 'failed', artifactCount: imageCount
        });
      }
      return sendJson(res, 200, { ok: true, tabId, artifacts: saved.items, dir: saved.dir });
    },

    'POST /research/export': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const maxFiles = positiveIntOr(body.maxFiles, 6, 50);
      const timeoutMs = positiveIntOr(body.timeoutMs, 20_000, 60_000);
      const tabId = await resolveTab({
        tabs,
        defaultTabId,
        body,
        url,
        showTabsByDefault: governor.showTabsByDefault,
        createIfMissing: false,
        vendors
      });
      assertResearchTab(tabId);
      const controller = tabs.getControllerById(tabId);
      const saved = await runExclusive(controller, async () =>
        exportResearchArtifactsForTab({ stateDir, tabs, tabId, controller, maxFiles, timeoutMs })
      );
      return sendJson(res, 200, {
        ok: true,
        tabId,
        artifacts: saved.items,
        dir: saved.dir,
        exportState: saved.exportState,
        exportedMarkdownPath: saved.exportedMarkdownPath
      });
    },

    'POST /artifacts/list': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const limit = positiveIntOr(body.limit, 50, 500);
      const hasScopedTab = !!(
        (body?.tabId ? String(body.tabId).trim() : '') ||
        (body?.key ? String(body.key).trim() : '') ||
        (body?.vendorId ? String(body.vendorId).trim() : '') ||
        (body?.model ? String(body.model).trim() : '') ||
        getTabIdFromUrl(url)
      );
      const tabId = hasScopedTab
        ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
        : null;
      const artifacts = await listArtifacts({ stateDir, tabId, limit });
      return sendJson(res, 200, { ok: true, tabId, artifacts });
    },

    'POST /artifacts/open-folder': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const hasScopedTab = !!(
        (body?.tabId ? String(body.tabId).trim() : '') ||
        (body?.key ? String(body.key).trim() : '') ||
        (body?.vendorId ? String(body.vendorId).trim() : '') ||
        (body?.model ? String(body.model).trim() : '')
      );
      const tabId = hasScopedTab
        ? await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
        : null;
      const meta = tabId ? getTabMeta(tabs, tabId) : null;
      const folderPath = tabId
        ? await ensureArtifactsDir({ stateDir, tabId, tabKey: meta?.key || null, vendorId: meta?.vendorId || null })
        : artifactsRoot(stateDir);
      const opened = await onOpenArtifactsFolder?.({ tabId, folderPath });
      if (opened === false) {
        const err = new Error('artifacts_folder_open_failed');
        err.data = { folderPath };
        throw err;
      }
      return sendJson(res, 200, { ok: true, tabId, folderPath });
    },

    'GET /bundles/list': async ({ res }) => {
      const bundles = await listBundles(stateDir);
      return sendJson(res, 200, { ok: true, bundles });
    },

    'POST /bundles/save': async ({ req, res }) => {
      const body = await parseBody(req);
      const bundle = await saveBundle(stateDir, {
        name: body.name,
        promptPrefix: body.promptPrefix,
        attachments: normalizeAbsolutePathList(body.attachments, { field: 'attachments' }),
        contextPaths: normalizeAbsolutePathList(body.contextPaths, { field: 'contextPaths' })
      });
      return sendJson(res, 200, { ok: true, bundle });
    },

    'POST /bundles/get': async ({ req, res }) => {
      const body = await parseBody(req);
      const bundle = await getBundle(stateDir, body.name);
      if (!bundle) {
        const err = new Error('bundle_not_found');
        err.data = { name: String(body.name || '').trim() };
        throw err;
      }
      return sendJson(res, 200, { ok: true, bundle });
    },

    'POST /bundles/delete': async ({ req, res }) => {
      const body = await parseBody(req);
      const deleted = await deleteBundle(stateDir, body.name);
      return sendJson(res, 200, { ok: true, deleted });
    },

    'GET /watch-folders/list': async ({ res }) => {
      const folders = (await onWatchFoldersList?.()) || [];
      return sendJson(res, 200, { ok: true, folders });
    },

    'POST /watch-folders/add': async ({ req, res }) => {
      const body = await parseBody(req);
      const folder = await onAddWatchFolder?.({
        name: String(body.name || '').trim(),
        folderPath: normalizeAbsoluteSinglePath(body.path, { field: 'path' })
      });
      return sendJson(res, 200, { ok: true, folder });
    },

    'POST /watch-folders/delete': async ({ req, res }) => {
      const body = await parseBody(req);
      const deleted = await onRemoveWatchFolder?.({ name: String(body.name || '').trim() });
      return sendJson(res, 200, { ok: true, deleted: !!deleted });
    },

    'POST /watch-folders/open': async ({ req, res }) => {
      const body = await parseBody(req);
      const folders = (await onWatchFoldersList?.()) || [];
      const targetName = String(body.name || 'inbox').trim() || 'inbox';
      const target = folders.find((item) => String(item?.name || '') === targetName) || null;
      if (!target) throw new Error('watch_folder_not_found');
      const folderPath = target?.path || null;
      if (!folderPath) return sendJson(res, 500, { error: 'watch_folder_unavailable' });
      const opened = await onOpenWatchFolder?.({ name: targetName, folderPath });
      if (opened === false) {
        const err = new Error('artifacts_folder_open_failed');
        err.data = { folderPath };
        throw err;
      }
      return sendJson(res, 200, { ok: true, folder: { name: targetName, path: folderPath } });
    },

    'POST /watch-folders/scan': async ({ res }) => {
      const result = await onScanWatchFolder?.();
      return sendJson(res, 200, { ok: true, ...(result || {}) });
    }
  };
}
