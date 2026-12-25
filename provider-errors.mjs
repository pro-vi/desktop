// Shared provider error codes with their HTTP statuses and human-readable
// run outcome detail formatters. Each code's label lives in `run-failure.mjs`.

export const hiddenWindowNote = (d) => (d?.pageVisibility === 'hidden'
  ? ' The provider tab was hidden. Show the tab and retry.'
  : '');

// A mode check holds every provider slot. /status lists it among the active
// queries, but it has no run record. The app adds this sentence to a refusal for
// want of a slot, and to one that concerns the check's ID.
export const MODE_CHECK_RUNNING = 'A check of the ChatGPT modes (npm run check-modes) is running, and no run can start beside it. Try again in a few minutes.';

// Why a list of chats could not be read, with what to do. A listing makes no run, so
// these have no label in `run-failure.mjs`.
const NOT_EMPTY = 'This does not mean that there are no chats.';
const LIST_WAITS = Object.freeze({
  page_did_not_open: 'The page did not open. The network may be down.',
  page_unreadable: 'The page did not answer.',
  other_site: 'The tab shows another site.',
  not_the_app: 'The page shows neither a sidebar nor a prompt box, so it is probably an error page.',
  still_loading: 'The page was still loading.',
  rows_empty: 'The page showed places for chats, with nothing in them yet.'
});
// Only a refusal about a tab that the caller named holds a tabId. The tool loads its own
// tab again by itself, unless a person may be using it.
const OWN_TAB = 'the tab "Gemini chat list" in the Agentify Control Center';
function nextForList({ reason, tabId } = {}) {
  if (reason === 'still_loading' || reason === 'rows_empty') return 'Call again in a moment.';
  if (tabId) return 'Call again without key and tabId.';
  if (reason === 'other_site') return `It is left alone in case a person is using it. Ask the person to finish there or to close ${OWN_TAB}, then call again.`;
  return `Call again in half a minute. If that does not help, ask the person to close ${OWN_TAB}, or to restart the app when no run is active.`;
}
const LIST_CHANGES = Object.freeze({
  rows_without_links: 'It shows chats, but names no link or id for them.',
  sidebar_closed: 'Its sidebar is closed and did not open.',
  no_rows_found: 'No list of chats was found on it.'
});

export const CONVERSATION_LIST_ERRORS = Object.freeze({
  conversations_unsupported: {
    status: 400,
    detail: (d) => `The chats of ${d?.vendor || 'this site'} cannot be listed yet. Only Gemini's can: pass model "gemini", or no tab.`
  },
  conversations_signed_out: {
    status: 409,
    detail: (d) => `Gemini is signed out in this tab, so it shows no chats. ${NOT_EMPTY} Ask the person to show ${d?.tabId ? 'the tab' : OWN_TAB} and sign in, then call again.`
  },
  conversations_page_blocked: {
    status: 409,
    detail: (d) => `${d?.kind === 'captcha' ? 'Google asks for a check that only a person can pass' : 'Gemini asks a person to accept something first'}, so the chats are not shown. ${NOT_EMPTY} Ask the person to show ${d?.tabId ? 'the tab' : OWN_TAB} and answer it, then call again.`
  },
  conversations_not_loaded: {
    status: 409,
    detail: (d) => `Gemini's list of chats did not load${d?.waitedMs ? ` within ${Math.round(d.waitedMs / 1000)} s` : ''}. ${LIST_WAITS[d?.reason] || ''} ${NOT_EMPTY} ${nextForList(d)}`.replace(/ {2,}/g, ' ')
  },
  // Nobody has recorded how Gemini shows an account without chats.
  conversations_none_shown: {
    status: 409,
    detail: () => `Gemini's list of chats is open, with nothing in it. ${NOT_EMPTY} An account without chats and a list that failed to load look the same here. Ask the person to look at the tab in the Agentify Control Center.`
  },
  conversations_page_changed: {
    status: 409,
    detail: (d) => `Gemini's page is not built as this tool expects. ${LIST_CHANGES[d?.reason] || ''} ${NOT_EMPTY} Calling again will not help. The structure report says what the page holds, without any title or text: give it to whoever maintains Agentify Desktop.`.replace(/ {2,}/g, ' ')
  }
});

export function conversationListError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = data;
  return error;
}

export const PROVIDER_ERRORS = Object.freeze({
  site_not_queryable: {
    status: 400,
    detail: (d) => `${d?.vendor || 'This site'} can be opened and read, but not queried.${d?.supported?.length ? ` Sites that can be queried: ${d.supported.join(', ')}.` : ''} No prompt was sent.`
  },
  mode_intent_unsupported: {
    status: 400,
    detail: (d) => `${d?.vendorId || 'This site'} has no mode intent "${d?.modeIntent || ''}"${Array.isArray(d?.supported) ? ` (supported: ${d.supported.join(', ')})` : ''}. No prompt was sent.`
  },
  account_limited: {
    status: 409,
    detail: (d) => {
      const what = d?.axis === 'model' ? 'model' : typeof d?.requested === 'number' ? 'slider position' : 'level';
      const turnedOff = (d?.availableOptions?.models || []).filter((m) => m.disabled).map((m) => m.label).join(', ');
      const refused = d?.reason === 'level_name_unreadable'
        ? 'could not be confirmed, because not every level could be read'
        : 'could not be selected';
      const open = d?.supported?.length ? ` ${what === 'model' ? 'Models' : 'Levels'} found open: ${d.supported.join(', ')}.` : '';
      return `ChatGPT is limiting this account, judging by its model menu, which offers credits and has ${turnedOff} turned off. The ${what} ${JSON.stringify(d?.requested ?? null)} ${refused}.${open} No prompt was sent.`;
    }
  },
  image_generation_unsupported: {
    status: 400,
    detail: (d) => `${d?.vendorId || 'This site'} runs text queries only. No prompt was sent.`
  },
  image_download_unsupported: {
    status: 400,
    detail: (d) => (d?.generatesImages
      ? `${d?.vendorId || 'This site'} saves its images during the image run (agentify_image_gen); its tab has no latest-image download.`
      : `${d?.vendorId || 'This site'} does not generate images; its tab has no latest-image download.`)
  },
  image_tool_not_found: {
    status: 409,
    detail: (d) => `The page offered no image tool${d?.reason === 'tools_button_missing' ? ' (no tools button)' : ''}. No prompt was sent.`
  },
  image_tool_not_confirmed: {
    status: 409,
    detail: (d) => (d?.reason === 'tools_menu_not_opened'
      ? `The tools menu did not open when clicked.${hiddenWindowNote(d)} No prompt was sent.`
      : `The page did not show the image tool as on${d?.stage === 'before_send' ? ' when the prompt was ready to send' : ''}.${hiddenWindowNote(d)} No prompt was sent.`)
  },
  image_not_generated: {
    status: 409,
    imageDebug: true,
    detail: (d) => `The provider answered with text and no image${d?.preview ? `: "${d.preview}"` : ''}. No image was saved.`
  },
  image_download_failed: {
    status: 409,
    imageDebug: true,
    detail: (d) => {
      const seconds = Math.round((d?.limitMs || 0) / 1000);
      const cause = d?.reason === 'timeout'
        ? `The ${seconds}-second wait for the full-size image expired.`
        : d?.reason === 'capture_busy'
          ? `Another tab's download held the browser's download folder for ${seconds} s, so the full-size image was not requested.`
          : `The full-size image could not be saved (${d?.reason || 'unknown'}).`;
      return `${cause} No image was saved as the run's output.`;
    }
  },
  attachment_unreadable: {
    status: 400,
    attachment: true,
    detail: (d) => `An attachment could not be read from disk${d?.file ? `: ${d.file}` : ''}. No prompt was sent.`
  },
  attachment_too_large: {
    status: 400,
    attachment: true,
    detail: () => 'The attachments exceed the size limit. No prompt was sent.'
  },
  mode_intent_unavailable: {
    status: 409,
    detail: (d) => `The page did not confirm mode "${d?.modeIntent || ''}" (${d?.reason || 'unconfirmed'}).${hiddenWindowNote(d)} No prompt was sent.`
  },
  fresh_chat_unavailable: {
    status: 409,
    detail: (d) => (d?.reason === 'draft_attachments'
      ? 'The new chat still held files from an earlier draft, and they could not be removed. No prompt was sent.'
      : 'The provider did not open an empty chat. No prompt was sent.')
  },
  attachment_input_missing: {
    status: 409,
    attachment: true,
    detail: () => 'No file input was found on the page. No prompt was sent.'
  },
  attachment_not_shown: {
    status: 409,
    attachment: true,
    detail: (d) => `The page did not show exactly the attached files as uploaded${d?.stage === 'before_send' ? ' when the prompt was ready to send' : ''}. No prompt was sent.`
  },
  prompt_sent_early: {
    status: 409,
    detail: () => 'The page sent part of the prompt before typing finished; the chat holds an incomplete prompt.'
  },
  send_refused: {
    status: 409,
    detail: (d) => `${d?.stage === 'after_send' ? 'The provider took the prompt, then refused it' : 'The provider refused the send'}${d?.notice ? `: "${d.notice}"` : ''}. No answer was produced.`
  },
  send_unconfirmed: {
    status: 409,
    detail: () => 'Send was clicked, but the page showed no new user turn or stop control in time. The prompt may have reached the provider.'
  },
  click_target_missing: {
    status: 409,
    detail: () => 'A control the run needed had no size on the page. No prompt was sent.'
  },
  answer_capture_failed: {
    status: 409,
    detail: () => 'The answer finished but could not be read from the page.'
  },
  provider_response_error: {
    status: 409,
    detail: () => 'The provider showed an error in place of an answer.'
  }
});
