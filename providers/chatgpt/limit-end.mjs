import { pageScript } from '../../page-script.mjs';

// When the model menu of a limited account says the limit ends. Only a date or a
// time leaves this file, never the sentence around it. The sentence itself was
// not read (2026-12-25): its words "usage" and "until" were seen in the menu.

// The end of a word in any script: \b takes "Satō" for a Saturday.
const END = '(?![\\p{L}\\p{M}\\p{N}_@-])';
const MONTH = `(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)${END}\\.?`;
const WEEKDAY = `(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?${END}`;
const DAY = '\\d{1,2}(?:st|nd|rd|th)?\\b';
const YEAR = '(?:,? \\d{4}\\b)?';
const DATE = `(?:${MONTH} ${DAY}${YEAR}|${DAY} ${MONTH}${YEAR}|\\d{4}-\\d{2}-\\d{2}\\b|\\d{1,2}/\\d{1,2}/\\d{2,4}\\b)`;
const ZONE = `(?:(?:utc|gmt)(?:[+-]\\d{1,2}(?::\\d{2})?)?|[ecmp][sd]?t|ak[sd]t|hst|bst|cet|cest|eet|eest|ist|jst|kst|sgt|hkt|aest|aedt|nzst|nzdt)${END}`;
const HALF_OF_DAY = '(?: ?(?:[ap]m\\b|[ap]\\.m\\.))';
const TIME = `(?:(?:\\d{1,2}(?::\\d{2}){1,2}${HALF_OF_DAY}?|\\d{1,2}${HALF_OF_DAY})(?: ${ZONE})?|(?:noon|midnight)${END})`;
const ON_DAY = `(?:${WEEKDAY}(?:\\.?,? ${DATE})?|${DATE}|(?:today|tonight|tomorrow)${END})`;
const WHEN = `(?:${ON_DAY}(?:,? (?:at )?${TIME})?|${TIME}(?:,? (?:on )?${ON_DAY})?)`;
const STARTS_WITH_WHEN = new RegExp(`^${WHEN}`, 'iu');
const WHEN_OR_WORD = new RegExp(`${WHEN}|[\\p{L}\\p{N}]\\S*`, 'giu');

// `date` as the page writes it. Where the text does not begin with one, `shape`
// says what stands there instead, with any later date in its place.
export function limitEnd(afterUntil) {
  const text = afterUntil.replace(/\s+/g, ' ').trim();
  const date = STARTS_WITH_WHEN.exec(text)?.[0];
  if (date) return { date };
  const shape = (text.match(WHEN_OR_WORD) || []).slice(0, 8)
    .map((part) => STARTS_WITH_WHEN.exec(part)?.[0] ?? (/^\p{N}/u.test(part) ? '<number>' : '<word>'));
  return { shape: shape.join(' ') };
}

// Leaves out the menu's rows: "until" in a model's row says when the model goes.
function readTextsAfterUntil(_a, h) {
  const until = /\buntil\s+(\S[\s\S]*)/i;
  // An element that is not shown can still give its text. One without a size of its
  // own can hold others that are shown.
  const isShown = (node) => h.visible(node) || Array.from(node.children).some(isShown);
  const saysUntil = (node) => isShown(node) && until.test(h.textOf(node));
  const innermost = (node) => {
    const inside = Array.from(node.children).filter(saysUntil);
    return inside.length ? inside.flatMap(innermost) : [node];
  };
  return Array.from(document.querySelectorAll('[role="menu"]')).filter(saysUntil).slice(0, 1).flatMap(innermost)
    .filter((node) => !node.closest('[role^="menuitem"]') && /\b(?:usage|limit)/i.test(h.textOf(node)))
    .map((node) => until.exec(h.textOf(node))[1]);
}

// Reads the open menu, and presses and waits for nothing.
export async function readLimitEnds(page) {
  const ends = (await page.evaluate(pageScript(readTextsAfterUntil))).map(limitEnd);
  const each = (field) => Array.from(new Set(ends.map((end) => end[field]).filter(Boolean)));
  return { dates: each('date'), shapes: each('shape') };
}
