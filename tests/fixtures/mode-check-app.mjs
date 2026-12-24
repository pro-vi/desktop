// The app's HTTP server, tab manager and ChatGPT controller over fake pages that
// share one account. Each page keeps its own selection, saves it to the account a
// moment later, and loses a save that is still waiting when it is loaded again or
// closed. That is the harder case for the check; how the live page saves was not
// looked at (2026-12-24). The account is a file, so it outlives an app that a test
// runs as a program and kills.
import fs from 'node:fs';
import path from 'node:path';
import { startHttpApi } from '../../http-api.mjs';
import { createProviderControllerFactory } from '../../provider-controller-factory.mjs';
import { createProviderTabOperationLeases } from '../../provider-tab-operation-leases.mjs';
import { writeState, writeToken } from '../../state.mjs';
import { TabManager } from '../../tab-manager.mjs';
import { CHAT_ONLY_LEVELS, LIMITED_LEVELS, createChatOnlyMenuPage, createLimitedAccountMenuPage } from './chat-only-model-menu.mjs';

const READY = {
  readyState: 'complete', blocked: false, promptVisible: true, kind: null, projectAccess: null, indicators: {},
  chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed' }
};

export async function startModeCheckApp({ stateDir, limited = false, menu = {}, saveDelayMs = 150, modeCheckTimings = { saveMs: 300 }, onPage = () => {} }) {
  const accountFile = path.join(stateDir, 'account.json');
  const account = {
    read: () => JSON.parse(fs.readFileSync(accountFile, 'utf8')),
    write: (setting) => fs.writeFileSync(accountFile, JSON.stringify(setting))
  };
  if (!fs.existsSync(accountFile)) account.write(limited ? { model: 'GPT-6.2 Sol', level: 'Instant' } : { model: 'Latest', level: 'Medium' });

  const pages = [];
  const levelsOf = menu.levels || (limited ? LIMITED_LEVELS : CHAT_ONLY_LEVELS);
  const createSession = async ({ url, onClosed }) => {
    const page = (limited ? createLimitedAccountMenuPage : createChatOnlyMenuPage)({ ...menu, ...account.read(), url });
    const { state } = page;
    const local = { model: state.model, step: state.step, fast: state.fast };
    let saving = null;
    const save = () => {
      clearTimeout(saving);
      saving = setTimeout(() => account.write({ model: local.model, level: levelsOf[local.model][local.step], ...(local.fast === null ? {} : { fast: local.fast }) }), saveDelayMs);
    };
    for (const field of Object.keys(local)) {
      Object.defineProperty(state, field, { get: () => local[field], set: (value) => { local[field] = value; save(); } });
    }
    const { evaluate, navigate } = page;
    page.evaluate = async (js) => (js.includes('const hasTurnstile') ? { url: page.url, title: 'A private chat title', ...READY } : await evaluate(js));
    page.navigate = async (next) => {
      clearTimeout(saving);
      await navigate(next);
      const kept = account.read();
      Object.assign(local, { model: kept.model, step: levelsOf[kept.model].indexOf(kept.level), fast: kept.fast ?? local.fast });
      Object.assign(state, { open: false, view: 'simple', dialog: false });
    };
    pages.push(page);
    await onPage(page, pages.length);
    let closed = false;
    return {
      page,
      presenter: { isVisible: () => false, isMinimized: () => false },
      isClosed: () => closed,
      close: async () => {
        await page.beforeClose;
        closed = true;
        page.closed = true;
        clearTimeout(saving);
        onClosed?.();
      }
    };
  };

  const tabs = new TabManager({ browserBackend: { createSession }, createController: createProviderControllerFactory({ stateDir }) });
  const vendors = [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', status: 'supported' }];
  const defaultTabId = await tabs.createTab({ key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', url: vendors[0].url, protectedTab: true });
  const server = await startHttpApi({
    port: 0, token: 'secret', tabs, defaultTabId, vendors, serverId: 'mode-check-app', stateDir,
    getStatus: async () => ({ ok: true }), getSettings: async () => ({ maxInflightQueries: 2 }),
    providerTabOperations: createProviderTabOperationLeases(), modeCheckTimings
  });
  const { port } = server.address();
  await writeToken('secret', stateDir);
  await writeState({ port, serverId: 'mode-check-app' }, stateDir);
  return { server, port, tabs, pages, account };
}

if (import.meta.main) {
  // Ends with the test run that started it, however that ends.
  process.once('disconnect', () => process.exit());
  await startModeCheckApp(JSON.parse(process.argv[2]));
}
