// Source files that hold ChatGPT controller implementation code. Text-level
// checks (run-failure coverage, compatibility selector sentinel, native submit
// source digest) read every file listed here so moving code out of
// chatgpt-controller.mjs does not drop it from checks.
export const CHATGPT_CONTROLLER_MODULES = Object.freeze([
  'chatgpt-controller.mjs',
  'provider-core.mjs',
  'providers/chatgpt/adapter.mjs',
  'providers/chatgpt/location.mjs',
  'providers/chatgpt/dot.mjs',
  'providers/chatgpt/research.mjs',
  'providers/chatgpt/media.mjs',
  'providers/chatgpt/page.mjs',
  'providers/chatgpt/entry.mjs',
  'providers/chatgpt/picker.mjs',
  'providers/chatgpt/send.mjs',
  'providers/chatgpt/message-identity.mjs',
  'providers/chatgpt/capture.mjs',
  'providers/chatgpt/backend-parser.mjs',
  'providers/chatgpt/artifacts.mjs',
  'providers/chatgpt/wait.mjs',
  'providers/chatgpt/response-metadata.mjs'
]);
