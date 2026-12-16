// Source files that hold ChatGPT controller implementation code. Text-level
// checks (run-failure coverage, compatibility selector sentinel, native submit
// source digest) read every file listed here so moving code out of
// chatgpt-controller.mjs does not drop it from checks.
export const CHATGPT_CONTROLLER_MODULES = Object.freeze([
  'chatgpt-controller.mjs',
  'chatgpt-page.mjs',
  'chatgpt-mode-picker.mjs'
]);
