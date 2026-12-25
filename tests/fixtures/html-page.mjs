// Builds the elements of provider-fake-dom.mjs from HTML text, and matches real
// selectors against them, where el() on its own matches only the selector strings a
// test lists. It knows tags, #ids, .classes, [attributes] and descendants. Any other
// selector is recorded in `unsupportedSelectors`, because page scripts catch what a
// selector throws and would go on as if nothing matched.
import { el } from './provider-fake-dom.mjs';

export const unsupportedSelectors = new Set();

const PART = /^(?:([a-z][a-z0-9-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:([*^$]?=)"([^"]*)")?\])/i;

function parseCompound(text) {
  const tests = [];
  for (let rest = text; rest;) {
    const match = PART.exec(rest);
    if (!match) return null;
    const [whole, tag, id, className, name, operator, value] = match;
    if (tag && tag !== '*') tests.push((node) => node.tagName.toLowerCase() === tag.toLowerCase());
    if (id) tests.push((node) => node.getAttribute('id') === id);
    if (className) tests.push((node) => node.className.split(/\s+/).includes(className));
    if (name) {
      const holds = { '=': (seen) => seen === value, '*=': (seen) => seen.includes(value), '^=': (seen) => seen.startsWith(value), '$=': (seen) => seen.endsWith(value) }[operator];
      tests.push((node) => node.hasAttribute(name) && (!holds || holds(node.getAttribute(name))));
    }
    rest = rest.slice(whole.length);
  }
  return (node) => tests.every((test) => test(node));
}

const parsed = new Map();
function parseSelector(selector) {
  if (parsed.has(selector)) return parsed.get(selector);
  // Commas and spaces inside quotes belong to the value.
  const split = (text, at) => text.match(new RegExp(`(?:"[^"]*"|[^"${at}])+`, 'g')) || [];
  const branches = split(selector, ',').map((branch) => split(branch, '\\s').map(parseCompound));
  if (!branches.length || branches.some((steps) => !steps.length || steps.includes(null))) {
    unsupportedSelectors.add(selector);
    throw new SyntaxError(`unsupported selector: ${selector}`);
  }
  parsed.set(selector, branches);
  return branches;
}

function matches(node, selector) {
  return parseSelector(selector).some((steps) => {
    if (!steps.at(-1)(node)) return false;
    let at = steps.length - 2;
    for (let above = node.parentElement; at >= 0 && above; above = above.parentElement) if (steps[at](above)) at -= 1;
    return at < 0;
  });
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr']);
const unescape = (text) => text.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// `onClick` answers a click on an element that carries data-click="<name>".
// data-box="<scrollHeight>/<clientHeight>" makes a box that scrolls, and
// data-left="<x>" moves an element with all it holds.
export function parseHtml(html, { onClick = {} } = {}) {
  const root = { tag: null, attrs: {}, children: [] };
  const open = [root];
  for (const [, closing, tag, rawAttrs, text] of html.matchAll(/<(\/?)([a-z][\w-]*)((?:\s+[\w:@.()-]+(?:=(?:"[^"]*"|'[^']*'))?)*)\s*\/?>|([^<]+)/gi)) {
    if (text !== undefined) {
      open.at(-1).children.push(unescape(text));
    } else if (closing) {
      if (open.pop().tag !== tag) throw new Error(`unexpected </${tag}>`);
    } else {
      const attrs = Object.fromEntries([...rawAttrs.matchAll(/([\w:@.()-]+)(?:=(?:"([^"]*)"|'([^']*)'))?/g)]
        .map(([, name, double, single]) => [name, unescape(double ?? single ?? '')]));
      const node = { tag, attrs, children: [] };
      open.at(-1).children.push(node);
      if (!VOID_TAGS.has(tag)) open.push(node);
    }
  }
  if (open.length !== 1) throw new Error(`<${open.at(-1).tag}> is not closed`);
  const build = ({ tag, attrs, children }, hiddenAbove, leftAbove = 0) => {
    const left = leftAbove + Number(attrs['data-left'] || 0);
    const hidden = hiddenAbove || 'hidden' in attrs;
    const [scrollHeight, clientHeight] = (attrs['data-box'] || '0/0').split('/').map(Number);
    const node = el(tag, {
      attrs,
      hidden,
      children: children.map((child) => (typeof child === 'string' ? child : build(child, hidden, left))),
      rect: { x: left, y: 0, w: 100, h: 20 },
      props: { scrollHeight, clientHeight, ...(attrs['data-box'] ? { overflowY: 'auto' } : {}) },
      onClick: onClick[attrs['data-click']] || null
    });
    node.matches = (selector) => matches(node, selector);
    node.getAttributeNames = () => Object.keys(node.attrs);
    return node;
  };
  return root.children.filter((child) => typeof child !== 'string').map((child) => build(child, false));
}
