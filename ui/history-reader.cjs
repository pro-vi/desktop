'use strict';

const CHAT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const PROJECT = /^g-p-[A-Za-z0-9_-]+$/;
const ORIGIN = 'https://chatgpt.com';
const LIST = 'agentify-chat-list';
const FILE_LIMIT = 64 * 1024 * 1024;
const validChat = id => typeof id === 'string' && CHAT.test(id);
const validProject = id => typeof id === 'string' && PROJECT.test(id);

// A failed destination can mention a Project even if a separate record
// confirms the chat. Keep the strongest evidence for each Project ID.
function noteProject(projects, id, tentative) {
  if (!tentative || !projects.has(id)) projects.set(id, tentative);
}

function projectEvidence(projects) {
  const projectIds = [...projects.keys()];
  return { projectIds, tentativeProjectIds: projectIds.filter(id => projects.get(id)) };
}
// Only a Project identifier can contribute membership. A custom GPT or a
// Project name in a message is unrelated.
const validRecordProject = id => typeof id === 'string' && /^g-p-[0-9a-f]{32}$/.test(id);
function recordProjects(row) {
  return [row.gizmo_id, row.project_id].filter(validRecordProject);
}

function validArchiveProject(source) {
  if (source.kind === 'run') return validProject(source.project);
  return source.kind === 'import' && !!source.raw?.path && validRecordProject(source.project);
}

function fileName(value) {
  const name = label(value);
  return /[\\/:?#]|^\.{1,2}$/.test(name) ? '' : name;
}
const validScope = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) &&
  !/:(?:acct-\d+|kimi-(?:ai|com))$/.test(id);

function label(text) {
  if (typeof text !== 'string' || text.length > 512 || !text.isWellFormed()) return '';
  const clean = text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  if (/^https?:|oaiusercontent\.com|googleusercontent\.com|backend-api\/estuary\/content/i.test(clean)) return '';
  if (/https?:\/\/.*[?&#]/is.test(clean)) return '';
  if (/(?:cookie|authorization)\s*:|\bbearer\s|__Secure-|cf_clearance\s*=/i.test(clean)) return '';
  return clean;
}

// Only keep IDs. In particular a fragment, query, share link or temporary
// chat address must never supply a second identity or a downloadable URL.
function address(value) {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return null;
  const route = value.split(/[?#]/, 1)[0]
    .replace(/^(?:https:\/\/)?(?:chatgpt\.com(?::443)?(?=\/)|chat\.openai\.com(?::443)?(?=\/c\/))/i, '');
  const match = /^(?:\/g\/(g-p-[^/]+))?\/(?:c\/([A-Za-z0-9_-]+)|project)\/?$/.exec(route);
  if (!match) return null;
  const [, segment, id] = match;
  const project = segment && (/^g-p-[0-9a-f]{32}/.exec(segment)?.[0] || segment);
  if (segment && !validProject(project)) return null;
  if (!id) return project ? { project } : null;
  return validChat(id) ? { id, project } : null;
}

function* plainLinks(text, spans = []) {
  // Process the first address in full. Its label or query can overlap
  // another token, even a Markdown link with a multi-line label.
  spans.sort((a, b) => a.start - b.start);
  const pattern = /(?<=^|[\s(<>"'])([*_]*)(https?:\/\/|chatgpt\.com\/|chat\.openai\.com\/|\/(?:g|c)\/)/gi;
  let index = 0, cursor = 0;
  for (;;) {
    const match = pattern.exec(text);
    const start = match ? pattern.lastIndex - match[2].length : text.length;
    while (index < spans.length && spans[index].start <= start) {
      const span = spans[index++];
      if (span.start >= cursor) {
        if (span.node.type === 'link') yield span.node.destination;
        if (span.node.type === 'code') yield* plainLinks(span.node.literal);
      }
      cursor = Math.max(cursor, span.end);
    }
    if (!match) return;
    if (start < cursor) {
      pattern.lastIndex = Math.max(pattern.lastIndex, cursor);
      continue;
    }
    const emphasis = match[1];
    const opener = text[start - emphasis.length - 1];
    // Parentheses and apostrophes can belong to the URL. Only a matching
    // outer delimiter ends the address before the next whitespace.
    let depth = 0;
    cursor = pattern.lastIndex;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (/[\s<>]/.test(ch) || (ch === opener && /["']/.test(ch))) break;
      if (opener === '(') {
        if (ch === '(') depth++;
        if (ch === ')' && depth-- === 0) break;
      }
      cursor++;
    }
    pattern.lastIndex = cursor;
    let href = text.slice(start, cursor).replace(/[.,;!)\]]+$/, '');
    if (emphasis && href.endsWith(emphasis)) href = href.slice(0, -emphasis.length);
    yield href;
  }
}

const markup = /[<\[`]/;

function projectPage(id, title, anchors, names) {
  if (!validProject(id)) throw Error('Invalid Project ID.');
  const chats = new Map();
  for (const { href, title } of anchors) {
    const link = address(href.trim());
    if (!link?.id || (link.project && link.project !== id)) continue;
    // A page listing alone never changes a chat's URL.
    const chat = chats.get(link.id) || { id: link.id, title: '', projectIds: [], pageIds: [id] };
    chat.title ||= label(title);
    if (link.project) chat.projectIds = [id];
    chats.set(chat.id, chat);
  }
  const pageFileNames = [...new Set(names.map(fileName).filter(Boolean))];
  return structuredClone({ page: id, projects: [{ id, title: label(title), pageFileNames }], chats: [...chats.values()] });
}

function savedProject(root, html, expected) {
  const addresses = [];
  const saved = /^\s*(?:<!doctype\s+html\s*>\s*)?<!--\s*saved from url=\(\d+\)(\S+?)\s*-->/i.exec(html);
  if (saved) addresses.push(saved[1]);
  for (const node of root.querySelectorAll('link[rel~="canonical" i][href],meta[property="og:url" i][content]')) {
    addresses.push((node.getAttribute('href') ?? node.getAttribute('content')).trim());
  }
  const routes = addresses.filter(url => !/^https:\/\/chatgpt\.com\/?$/i.test(url)).map(address);
  const id = expected || routes.find(route => route?.project && !route.id)?.project;
  if (!id) return null;
  if (routes.some(route => route?.project !== id || route.id)) {
    throw Error('The saved page addresses disagree with this Project. Check the Project link.');
  }
  for (const node of root.querySelectorAll('nav,aside,footer,[role="navigation"],[role="complementary"],[hidden],[aria-hidden="true"]')) {
    node.remove();
  }
  const sections = root.querySelectorAll('main,[role="main"]');
  if (sections.length !== 1) throw Error('Cannot identify one main section. Paste the chat links instead.');
  const main = sections[0];
  const names = [];
  for (const node of main.querySelectorAll('a[download],[data-file-name],[data-filename]')) {
    const name = node.getAttribute('data-file-name') || node.getAttribute('data-filename') || node.getAttribute('download');
    if (name) names.push(name);
    else if (node.hasAttribute('download') && /\.[a-z0-9]+\s*$/i.test(node.textContent)) names.push(node.textContent);
  }
  const anchors = Array.from(main.querySelectorAll('a[href]:not([download])'), node => ({
    href: node.getAttribute('href'), title: node.textContent
  }));
  return projectPage(id, main.querySelector('h1')?.textContent, anchors, names);
}

function inertHtml(html) {
  // Template contents remain inert. Never adopt nodes or resolve hrefs
  // against a pasted base URL.
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const node of template.content.querySelectorAll('script, style, noscript, template')) node.remove();
  return template.content;
}

function htmlLinks(root) {
  const blocks = 'br, div, p, li, td, pre, section';
  for (const block of root.querySelectorAll(blocks + ', [style]')) {
    if (!block.matches(blocks) && block.style.display !== 'block') continue;
    block.before('\n');
    block.after('\n');
  }
  const anchors = root.querySelectorAll('a[href]');
  for (const anchor of anchors) anchor.replaceWith(' ');
  return { anchors, text: root.textContent };
}

function* textLinks(text) {
  if (!markup.test(text)) {
    yield* plainLinks(text);
    return;
  }
  const { Parser, Node } = typeof module === 'undefined' ? globalThis.commonmark : require('commonmark');
  if (text.includes('<!--') && text.includes('-->')) {
    // Comments can hide reference definitions. Find their bounds before
    // resolving links, ignoring openers in code blocks and inline code.
    text = text.replace(/\r\n?/g, '\n');
    const scan = new Parser();
    scan.processInlines = () => {};
    const lines = text.split('\n');
    const walker = scan.parse(text).walker();
    for (let event; (event = walker.next());) {
      const { node } = event;
      if (node.type !== 'code_block') continue;
      for (let i = node.sourcepos[0][0] - 1; i < node.sourcepos[1][0]; i++) {
        lines[i] = lines[i].replaceAll('<!--', '    ');
      }
    }
    const source = lines.join('\n');
    const inline = scan.inlineParser;
    const tag = inline.parseHtmlTag;
    const offset = source.length - source.trimStart().length;
    const parts = [];
    let cursor = 0;
    inline.parseHtmlTag = function (block) {
      // Skip a complete opening tag, including quoted attribute values.
      if (!this.subject.startsWith('<!--', this.pos)) {
        return /[a-z]/i.test(this.subject.charAt(this.pos + 1)) && tag.call(this, block);
      }
      const start = this.pos;
      if (!tag.call(this, block)) {
        this.pos = this.subject.length;
        return true;
      }
      // Preserve the line's original indentation. A standalone comment
      // must leave a blank line before a reference definition.
      const prefix = text.slice(cursor, offset + start);
      cursor = offset + this.pos;
      parts.push(prefix);
      if (/\S$/.test(prefix)) parts.push(' ');
      while (text[cursor] === ' ' || text[cursor] === '\t') cursor++;
      return true;
    };
    const paragraph = new Node('paragraph');
    paragraph._string_content = source;
    inline.parse(paragraph);
    text = parts.join('') + text.slice(cursor);
  }
  if (/<a\s/i.test(text)) {
    // Let the browser match even multi-paragraph labels to their anchors.
    // Preserve Markdown autolinks, literal comment openers and bare queries.
    const fragment = htmlLinks(inertHtml(text.replaceAll('&', '&amp;').replace(/<(?=https?:\/\/|!--)/gi, '&lt;')));
    for (const anchor of fragment.anchors) yield anchor.getAttribute('href');
    text = fragment.text;
  }
  const parser = new Parser();
  // CommonMark 0.31.2 exposes source offsets while parsing inline links.
  // Keep the original text for bare URLs. Decoded entities and formatting
  // can turn part of one URL into a new word or split an ID at underscores.
  const blocks = new WeakMap();
  const tag = parser.inlineParser.parseHtmlTag;
  parser.inlineParser.parseHtmlTag = function (block) {
    // Avoid rescanning the remaining input for every unmatched opener.
    const part = blocks.get(block);
    if (this.subject.startsWith('<!--', this.pos) && this.pos > part.lastClose) {
      if (block.type === 'html_block') part.spans.push({ start: this.pos, end: this.subject.length, node: block });
      return false;
    }
    if (this.subject.startsWith('<?', this.pos) && this.pos > part.lastInstruction) return false;
    return tag.call(this, block);
  };
  const parse = parser.inlineParser.parseInline;
  parser.inlineParser.parseInline = function (block) {
    if (!blocks.has(block)) blocks.set(block, {
      text: this.subject, spans: [], lastClose: this.subject.lastIndexOf('-->'), lastInstruction: this.subject.lastIndexOf('?>')
    });
    const from = this.pos;
    const opener = this.brackets;
    const ok = parse.call(this, block);
    if (!ok) return false;
    const node = block.lastChild;
    if (['link', 'image', 'html_inline', 'code'].includes(node.type)) {
      const start = this.subject[from] === ']' ? opener.index : from;
      blocks.get(block).spans.push({ start, end: this.pos, node });
    }
    return true;
  };
  const walker = parser.parse(text).walker();
  for (let event; (event = walker.next());) {
    const { node, entering } = event;
    if (!entering) continue;
    // CommonMark 0.31.2 can group subsequent plain lines with a block
    // tag up to the next blank line. Parse the inlines to mask attributes
    // and comments while keeping visible URLs in the same block.
    if (node.type === 'html_block' && !/<(?:script|style|template|noscript)\b/i.test(node.literal)) {
      node._string_content = node.literal;
      parser.inlineParser.parse(node);
    }
    const block = blocks.get(node);
    if (block) {
      walker.resumeAt(node, false);
      yield* plainLinks(block.text, block.spans);
    } else if (node.type === 'code_block') yield* plainLinks(node.literal);
  }
}

function links({ html = '', text = '', uris = '', expectedProject }) {
  const chats = [], projects = [];
  const seen = new Set();
  const labels = new Set();
  let skipped = 0;
  function add(href, title) {
    href = href.trim();
    if (seen.has(href) && !title) return;
    seen.add(href);
    const link = address(href);
    if (!link) { skipped++; return; }
    if (link.id) chats.push({ id: link.id, title: label(title), projectIds: link.project ? [link.project] : [] });
    else projects.push({ id: link.project, title: label(title) });
  }
  if (html) {
    const root = inertHtml(html);
    const page = savedProject(root, html, expectedProject);
    if (page) return page;
    const fragment = htmlLinks(root);
    for (const anchor of fragment.anchors) {
      add(anchor.getAttribute('href'), anchor.textContent);
      // A rich copy repeats link labels in its plain text. Those labels
      // can look like URLs to other conversations.
      if (text) {
        const title = anchor.textContent;
        // Selection text includes breaks around display:block spans. An
        // inert template has no computed layout, so check both spellings.
        for (const part of anchor.querySelectorAll('*')) {
          part.before(' ');
          part.after(' ');
        }
        const both = title + '\n' + anchor.textContent;
        for (const display of plainLinks(both)) labels.add(display);
        if (markup.test(both)) for (const display of textLinks(both)) labels.add(display);
      }
    }
    for (const href of textLinks(fragment.text)) add(href);
  }
  if (uris) {
    for (const line of uris.split(/\r?\n/)) if (line.trim() && !line.startsWith('#')) add(line);
  }
  for (const href of textLinks(text)) if (!labels.has(href)) add(href);
  if (!chats.length && !projects.length) {
    throw Error('No chat or Project links found. Drag the selection here or paste the full URLs. Titles alone cannot identify chats.');
  }
  // A short substring can keep its entire input file alive through Undo.
  return structuredClone({ chats, projects, skipped });
}

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const gaps = new Set(['missing', 'invalid', 'changed', 'withheld', 'unassigned', 'incomplete', 'unsupported']);

function archive(data) {
  const invalid = () => { throw Error('Invalid archive list. Choose the original Agentify manifest.json.'); };
  const sizes = new Map(), snapshotsByHash = new Map(), originals = new Map();
  function record(map, key, value) {
    if (map.has(key) && map.get(key) !== value) invalid();
    map.set(key, value);
  }
  const gap = ref => gaps.has(ref?.reason) && Object.keys(ref).length === 1;
  function member(file, type) {
    if (file?.type !== type || Object.keys(file).length !== 4 || !digest(file.sha256) ||
        file.path !== 'members/' + file.sha256 + '.' + type || !Number.isSafeInteger(file.bytes) || file.bytes < 0) invalid();
    record(sizes, file.path, file.bytes);
  }
  if (data?.provider !== 'chatgpt' || !validScope(data.profileScopeId) ||
      !Array.isArray(data.chats) || data.counts?.knownChats !== data.chats.length) invalid();
  const chats = [], listed = new Map(), listedFiles = new Map(), partialFiles = new Set();
  let snapshots = 0, copied = 0, missing = 0;
  for (const row of data.chats) {
    const identity = row?.identity;
    const id = identity?.providerConversationId;
    if (identity?.provider !== 'chatgpt' || identity.profileScopeId !== data.profileScopeId ||
        !validChat(id) || listed.has(id) || !Array.isArray(row.sources) || !row.sources.length) invalid();
    let snapshot = false;
    const files = new Map(), versions = new Set(), assets = new Set(), projects = new Set();
    for (const source of row.sources) {
      if (!['tracked', 'run', 'import', 'asset'].includes(source?.kind)) invalid();
      if (Object.hasOwn(source, 'project')) {
        if (!validArchiveProject(source)) invalid();
        projects.add(source.project);
      }
      // An answer or raw record can share a member with a snapshot.
      if (source.kind === 'run') {
        for (const key of ['request', 'promptPrefix', 'answer']) {
          if (key !== 'answer' && !Object.hasOwn(source, key)) continue;
          if (!gap(source[key])) member(source[key], 'txt');
        }
      }
      if (source.kind === 'import' && !gap(source.raw)) member(source.raw, 'json');
      if (source.kind === 'asset') {
        if (!digest(source.snapshotHash) || typeof source.turnId !== 'string' || !source.turnId ||
            typeof source.fileKey !== 'string' || !/^ca2_[a-f0-9]{64}$/.test(source.fileKey)) invalid();
        if (!gap(source.file)) member(source.file, 'bin');
        assets.add(source.snapshotHash);
        record(files, source.fileKey, source.file.reason || source.file.path);
      }
      if (!Object.hasOwn(source, 'snapshot') && (source.kind === 'run' || source.kind === 'asset')) continue;
      const ref = source.snapshot;
      if (source.kind === 'asset') invalid();
      if (gap(ref)) continue;
      if (!digest(ref?.snapshotHash) || !digest(ref.contentHash) || Object.hasOwn(ref, 'reason') ||
          typeof ref.capturedAt !== 'string' || !Number.isFinite(Date.parse(ref.capturedAt)) ||
          new Date(ref.capturedAt).toISOString() !== ref.capturedAt) invalid();
      member(ref.original, 'json');
      member(ref.text, 'txt');
      if (ref.incompleteFiles !== undefined) {
        if (!Array.isArray(ref.incompleteFiles) || ref.incompleteFiles.some(item =>
          typeof item?.turnId !== 'string' || !item.turnId ||
          !['partial_unavailable', 'enumeration_unverified'].includes(item.state))) invalid();
        if (ref.incompleteFiles.length) partialFiles.add(id);
      }
      versions.add(ref.snapshotHash);
      record(originals, ref.original.sha256, ref.snapshotHash);
      record(snapshotsByHash, ref.snapshotHash, JSON.stringify([
        id, ref.contentHash, ref.capturedAt, ref.original.sha256, ref.text.sha256,
        ref.incompleteFiles?.map(item => [item.turnId, item.state]) ?? []
      ]));
      snapshot = true;
    }
    if (row.missingTranscript !== !snapshot) invalid();
    if (snapshot) snapshots++;
    for (const hash of assets) if (!versions.has(hash)) invalid();
    for (const [key, value] of files) {
      if (gaps.has(value)) missing++;
      else {
        copied++;
        files.set(key, 'listed');
      }
    }
    listed.set(id, snapshot);
    // The standalone reader cannot check the underlying run or import.
    const projectIds = [...projects];
    chats.push({ id, projectIds, tentativeProjectIds: projectIds });
    if (files.size) listedFiles.set(id, files);
  }
  if (data.counts.withSnapshot !== snapshots || data.counts.filesCopied !== copied ||
      data.counts.missingFiles !== missing) invalid();
  return { profileScopeId: data.profileScopeId, listed, listedFiles, partialFiles, chats };
}

// Keep only the calendar day. An undated record must not sort as the oldest.
function recordDate(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) return;
  const date = new Date(ms);
  if (date.getUTCFullYear() <= 9999) return date.toISOString().slice(0, 10);
}

// Exports use Unix seconds. A timestamp supplied as text needs a zone so
// opening the same list on another machine cannot change the UTC day.
function chatTime(value) {
  let ms;
  if (typeof value === 'number') {
    ms = Math.trunc(value * 1000);
  } else if (typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    const day = value.slice(0, 10);
    if (recordDate(Date.parse(day)) !== day) return;
    ms = Date.parse(value);
  }
  if (ms > 0 && recordDate(ms)) return new Date(ms).toISOString();
}

function earliestFirst(a, b) {
  if (a === b) return 0;
  if (!a || !b) return a ? -1 : 1;
  return a < b ? -1 : 1;
}

function browserHistory(visits) {
  const byId = new Map();
  try {
    for (const visit of visits) {
      // Unlike a sidebar selection, history can contain links from any site.
      if (typeof visit?.url !== 'string' || !/^https:\/\//i.test(visit.url)) continue;
      const link = address(visit.url);
      if (!link?.id) continue;
      if (!byId.has(link.id)) byId.set(link.id, { id: link.id, projects: new Set() });
      const chat = byId.get(link.id);
      if (link.project) chat.projects.add(link.project);
      const time = visit.time_usec;
      if (Number.isSafeInteger(time) && time > 0) {
        const date = recordDate(Math.floor(time / 1000));
        if (date && (!chat.recordDate || date < chat.recordDate)) chat.recordDate = date;
      }
    }
  } finally {
    // RegExp.input can retain the last visited URL even after Undo.
    /^$/.test('');
  }
  if (!byId.size) throw Error('No ChatGPT conversation links found in this history.');
  const chats = Array.from(byId.values(), ({ id, projects, recordDate }) => ({ id, projectIds: [...projects], recordDate }));
  return structuredClone({ chats });
}

function readJson(text, filename) {
  let data;
  // Count object members before and after parsing, including escaped key
  // spellings. JSON.parse alone would silently choose the last ID or scope.
  let keys = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') keys++;
  }
  try {
    data = JSON.parse(text, (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) keys -= Object.keys(value).length;
      return value;
    });
  }
  catch { throw Error('Cannot read this JSON. Choose an intact file.'); }
  if (keys) throw Error('Cannot use JSON with duplicate fields.');
  if (data && Object.hasOwn(data, 'Browser History')) {
    if (Object.keys(data).length !== 1 || !Array.isArray(data['Browser History'])) throw Error('Invalid browser history.');
    return browserHistory(data['Browser History']);
  }
  if (Array.isArray(data)) {
    if (!/^conversations(?:-\d{3,})?\.json$/i.test(filename)) throw Error('Choose a conversation file from an unpacked export.');
    const chats = [];
    let skipped = 0;
    for (const row of data) {
      const id = row?.conversation_id ?? row?.id;
      if (!validChat(id) || ('id' in row && id !== row.id) || ('conversation_id' in row && id !== row.conversation_id)) {
        skipped++;
        continue;
      }
      const createdAt = chatTime(row.create_time);
      const updatedAt = chatTime(row.update_time);
      const chat = { id, title: label(row.title), projectIds: recordProjects(row) };
      if (!createdAt || !updatedAt || createdAt <= updatedAt) {
        if (createdAt) chat.createdAt = createdAt;
        if (updatedAt) chat.updatedAt = updatedAt;
      }
      chats.push(chat);
    }
    if (!chats.length) throw Error('No identifiable conversations. Choose conversations.json from an unpacked export.');
    return { chats, skipped };
  }
  if (data?.kind !== LIST) return archive(data);
  if ((data.profileScopeId !== null && !validScope(data.profileScopeId)) ||
      !Array.isArray(data.chats) || !Array.isArray(data.projects) ||
      data.projects.some(p => !validProject(p?.id) || (p.pageFileNames !== undefined &&
        (!Array.isArray(p.pageFileNames) || p.pageFileNames.some(name => !name || fileName(name) !== name)))) ||
      data.chats.some(c => !validChat(c?.id) || !Array.isArray(c.projectIds) || !c.projectIds.every(validProject) ||
        (c.tentativeProjectIds !== undefined && (!Array.isArray(c.tentativeProjectIds) ||
          !new Set(c.tentativeProjectIds).isSubsetOf(new Set(c.projectIds)))) ||
        (c.pageIds !== undefined && (!Array.isArray(c.pageIds) || !c.pageIds.every(validProject))) ||
        (c.createdAt !== undefined && chatTime(c.createdAt) !== c.createdAt) ||
        (c.updatedAt !== undefined && chatTime(c.updatedAt) !== c.updatedAt) ||
        (c.createdAt && c.updatedAt && c.createdAt > c.updatedAt) ||
        (c.recordDate !== undefined && (typeof c.recordDate !== 'string' ||
          recordDate(Date.parse(c.recordDate)) !== c.recordDate)))) {
    throw Error('Invalid chat list. Choose an intact copy.');
  }
  // A saved list carries links across sessions. It cannot attest that files
  // are still on disk, or re-establish an earlier comparison.
  return {
    profileScopeId: data.profileScopeId,
    projects: data.projects.map(p => ({ id: p.id, title: label(p.title), pageFileNames: p.pageFileNames })),
    chats: data.chats.map(c => ({
      id: c.id, title: label(c.title), projectIds: c.projectIds,
      tentativeProjectIds: c.tentativeProjectIds ?? c.projectIds,
      pageIds: c.pageIds, recordDate: c.recordDate, createdAt: c.createdAt, updatedAt: c.updatedAt
    }))
  };
}

function checkedScope(scope, batch) {
  if (batch.profileScopeId && scope && scope !== batch.profileScopeId) {
    throw Error('That file belongs to a different profile. Use a separate reader.');
  }
  return scope || batch.profileScopeId || null;
}

function combine(local, batches) {
  const chats = new Map(), projects = new Map();
  function project(id) {
    if (!projects.has(id)) projects.set(id, { id, title: id, names: new Set() });
    return projects.get(id);
  }
  let profileScopeId = local?.profileScopeId ?? null;
  const manifest = batches.find(batch => batch.listed);
  const listed = manifest?.listed;
  // Show the last group first even with thousands of existing rows. A
  // comparison should not move the links the user is checking off screen.
  const additions = batches.filter(batch => !batch.listed);
  for (const [group, batch] of [...additions, local, ...batches.filter(batch => batch.listed)].entries()) {
    if (!batch) continue;
    profileScopeId = checkedScope(profileScopeId, batch);
    for (const { id, title, pageFileNames } of batch.projects || []) {
      const item = project(id);
      if (title && item.title === id) item.title = title;
      for (const name of pageFileNames || []) item.names.add(name);
    }
    for (const row of batch.chats) {
      const { id } = row;
      let chat = chats.get(id);
      if (!chat) {
        chat = { id, group, title: '', projects: new Map(), pages: new Set(), local: null, supplied: false };
        chats.set(id, chat);
      }
      if (batch === local) chat.local = row;
      else if (!batch.listed) chat.supplied = true;
      if (row.title && !chat.title) chat.title = row.title;
      if (row.recordDate && (!chat.recordDate || row.recordDate < chat.recordDate)) chat.recordDate = row.recordDate;
      if (row.createdAt && (!chat.createdAt || row.createdAt < chat.createdAt)) chat.createdAt = row.createdAt;
      if (row.updatedAt && (!chat.updatedAt || row.updatedAt > chat.updatedAt)) chat.updatedAt = row.updatedAt;
      const tentative = new Set(row.tentativeProjectIds);
      for (const id of row.projectIds || []) noteProject(chat.projects, project(id).id, tentative.has(id));
      for (const id of row.pageIds || []) chat.pages.add(project(id).id);
    }
  }
  const ordered = [...chats.values()].sort((a, b) =>
    a.group - b.group || earliestFirst(a.recordDate, b.recordDate));
  const entries = ordered.map(chat => {
    // Partial inputs may disagree even if each record is valid alone.
    if (chat.createdAt && chat.updatedAt && chat.createdAt > chat.updatedAt) {
      delete chat.createdAt;
      delete chat.updatedAt;
    }
    const { projectIds, tentativeProjectIds } = projectEvidence(chat.projects);
    const prefix = projectIds.length === 1 && !tentativeProjectIds.length ? '/g/' + projectIds[0] : '';
    const archived = manifest?.listedFiles.get(chat.id);
    const files = new Map();
    for (const file of chat.local?.files || []) {
      files.set(file.fileKey, { ...file, archive: !listed ? null : archived?.get(file.fileKey) || 'absent' });
    }
    for (const [fileKey, archive] of archived || []) {
      if (!files.has(fileKey)) files.set(fileKey, { fileKey, archive, name: '' });
    }
    return {
      id: chat.id, title: chat.title, projectIds, tentativeProjectIds, pageIds: [...chat.pages],
      chatUrl: ORIGIN + prefix + '/c/' + chat.id, recordDate: chat.recordDate,
      createdAt: chat.createdAt, updatedAt: chat.updatedAt,
      supplied: chat.supplied, local: !local ? null : !chat.local ? 'absent'
        : chat.local.snapshot ? 'snapshot' : chat.local.unavailable ? 'unavailable' : chat.local.unverified ? 'unverified' : 'record',
      scopeInferred: !!chat.local?.scopeInferred,
      archive: !listed ? null : !listed.has(chat.id) ? 'absent' : listed.get(chat.id) ? 'snapshot' : 'record',
      files: [...files.values()],
      partialFiles: !!chat.local?.partialFiles || !!manifest?.partialFiles.has(chat.id)
    };
  });
  return {
    kind: LIST, profileScopeId, accountCoverage: 'unknown',
    projects: Array.from(projects.values(), p => ({ id: p.id, title: p.title, pageFileNames: [...p.names] })),
    chats: entries,
    compared: !!listed, localChecked: !!local
  };
}

function relatedProjects(chat) {
  return chat.pageIds.length ? [...new Set([...chat.projectIds, ...chat.pageIds])] : chat.projectIds;
}

function listProjects(list) {
  const projects = new Map(list.projects.map(({ id, pageFileNames }) => [id, {
    id, knownChats: 0, conflicts: 0, withSnapshot: 0, unverified: 0, tentative: 0, fileReferences: 0,
    ...(list.localChecked && { noLocalMatch: 0 }),
    onPage: 0, pageOnly: 0, pageFileNames: pageFileNames.length, partialFileLists: 0,
    ...(list.compared && { archiveGaps: 0, fileGaps: 0 })
  }]));
  for (const chat of list.chats) {
    const ids = relatedProjects(chat);
    const pages = new Set(chat.pageIds);
    const direct = new Set(chat.projectIds);
    const tentative = new Set(chat.tentativeProjectIds);
    const missing = list.compared ? chat.files.filter(file => file.archive !== 'listed').length : 0;
    for (const id of ids) {
      const project = projects.get(id);
      if (!project) continue;
      project.knownChats++;
      if (ids.length > 1) project.conflicts++;
      if (pages.has(id)) project.onPage++;
      if (!direct.has(id)) project.pageOnly++;
      if (chat.local === 'absent') project.noLocalMatch++;
      if (chat.local === 'snapshot') project.withSnapshot++;
      if (chat.local === 'unverified') project.unverified++;
      if (tentative.has(id)) project.tentative++;
      if (chat.partialFiles) project.partialFileLists++;
      project.fileReferences += chat.files.length;
      if (list.compared) {
        if (chat.archive !== 'snapshot') project.archiveGaps++;
        project.fileGaps += missing;
      }
    }
  }
  return [...projects.values()];
}

function projectLists(list) {
  // Keep conflicting IDs on the chat without copying any other Project's metadata.
  const groups = new Map(list.projects.map(project => [project.id, { ...list, projects: [project], chats: [] }]));
  for (const chat of list.chats) {
    for (const id of relatedProjects(chat)) groups.get(id)?.chats.push(chat);
  }
  return groups;
}

function projectList(list, id) {
  const project = projectLists(list).get(id);
  if (!project) throw Error('Project not found in this list.');
  return project;
}

async function readFile(file, expectedProject) {
  const ext = file.name.split('.').at(-1).toLowerCase();
  const html = ext === 'html' || ext === 'htm';
  if (expectedProject && !html) throw Error('Choose an HTML file saved from the selected Project.');
  if (!['json', 'txt', 'md', 'htm', 'html'].includes(ext)) throw Error('Choose a supported file. Unpack ZIP files first.');
  if (file.size > FILE_LIMIT) throw Error('File over 64 MiB. For a larger export, import the ZIP in Transcript Library.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw Error('File unavailable or not UTF-8. Choose a readable copy.'); }
  if (ext === 'json') return readJson(text, file.name);
  return links(html ? { html: text, expectedProject } : { text });
}

function installReader() {
  const get = id => document.getElementById(id);
  const source = get('local').textContent;
  const seed = JSON.parse(source);
  // A supplied list can start a standalone reader. Its saved local matches
  // cannot establish which transcripts are still on this computer.
  const local = seed?.kind === LIST ? null : seed;
  const supplied = seed?.kind === LIST ? [readJson(source)] : [];
  const groups = [];
  const pageSize = 50;
  const currentList = () => combine(local, groups.flat().concat(supplied));
  let list = currentList();
  let names, summaries, titleCounts, visible, start, busy = false;
  const number = n => n.toLocaleString('en-US');
  const count = (n, word) => number(n) + ' ' + word + (n === 1 ? '' : 's');
  const status = {
    snapshot: 'Local transcript', absent: 'No local match', record: 'Local record only',
    unavailable: 'Transcript unavailable', unverified: 'Unverified link'
  };
  const inArchive = { snapshot: 'Listed with transcript', record: 'Listed without transcript', absent: 'Not in archive' };
  const dateLabels = { createdAt: 'Created', updatedAt: 'Updated', recordDate: 'First record' };

  function notify(text, problem = false) {
    get('notice').textContent = text;
    get('notice').classList.toggle('warning', problem);
  }
  function options(id, choices) {
    const el = get(id);
    const old = el.value;
    el.replaceChildren();
    for (const [value, title] of choices) el.append(new Option(title, value));
    if (choices.some(([value]) => value === old)) el.value = old;
    el.hidden = choices.length < 2;
  }
  function add(parent, tag, text, className = '') {
    const child = document.createElement(tag);
    child.textContent = text;
    child.className = className;
    parent.append(child);
    return child;
  }
  function renderRow(chat) {
    const item = document.createElement('li');
    const details = add(item, 'details', '');
    const summary = add(details, 'summary', '');
    const project = chat.projectIds.map(id => names.get(id)).join(', ');
    const pages = chat.pageIds.map(id => names.get(id)).join(', ');
    const name = add(summary, 'span', chat.title || chat.id, 'name');
    name.dir = 'auto';
    if (chat.title && titleCounts.get(visibleTitle(chat.title)) > 1) add(name, 'code', chat.id).dir = 'ltr';
    const fieldName = get('dateField').value;
    if (chat[fieldName]) {
      const time = add(name, 'time', dateLabels[fieldName] + ' · ' + chat[fieldName].slice(0, 10));
      time.dir = 'ltr';
      time.dateTime = chat[fieldName];
      time.title = chat[fieldName] + ' (UTC)';
    }
    if (chat.files.length) add(name, 'small', count(chat.files.length, 'file reference'));
    const location = relatedProjects(chat).length > 1 ? 'Conflicting Projects'
      : chat.tentativeProjectIds.length ? 'Unconfirmed · ' + project : project || (pages ? 'On page · ' + pages : 'Project unknown');
    add(summary, 'span', location, 'project');
    const state = get('filter').value;
    if (state === 'fileGaps') {
      const missing = chat.files.filter(file => file.archive !== 'listed').length;
      add(summary, 'span', count(missing, 'file gap'), 'evidence no');
    } else if (state === 'partialFiles') {
      add(summary, 'span', 'File list uncertain', 'evidence no');
    } else {
      const showLocal = !chat.archive || ['local', 'noLocal', 'unverified', 'new', 'files'].includes(state);
      const level = showLocal ? chat.local : chat.archive;
      const badge = (showLocal ? status : inArchive)[level] || 'Link only';
      add(summary, 'span', badge, 'evidence ' + (level ? (level === 'snapshot' ? 'yes' : 'no') : ''));
    }
    const body = add(details, 'div', '', 'detail');
    add(body, 'strong', chat.title || chat.id).dir = 'auto';
    for (const [key, label] of Object.entries(dateLabels)) {
      if (chat[key]) add(body, 'p', label + ' · ' + chat[key].replace('T', ' ').replace(/Z$/, '') + ' UTC');
    }
    if (project) add(body, 'p', 'Project in link or record — ' + project);
    if (chat.tentativeProjectIds.length) add(body, 'p', 'Unconfirmed Project links — ' +
      chat.tentativeProjectIds.map(id => names.get(id)).join(', '), 'warning');
    if (pages) add(body, 'p', 'Listed on a saved page — ' + pages);
    if (chat.local) add(body, 'p', status[chat.local] + (chat.scopeInferred ? ' (includes a link with inferred profile)' : ''));
    if (chat.local === 'unverified') add(body, 'p', 'A saved run or tab shortcut mentioned this address. It may have been only the intended destination.');
    if (chat.archive) add(body, 'p', inArchive[chat.archive]);
    if (chat.partialFiles) add(body, 'p', 'At least one saved turn may have an incomplete file list.', 'warning');
    if (chat.files.length) {
      const files = add(body, 'ul', '', 'fileNames');
      details.ontoggle = () => {
        if (!details.open) return;
        details.ontoggle = null;
        for (const file of chat.files) {
          const item = add(files, 'li', '');
          add(item, 'bdi', file.name || (file.kind === 'image' ? 'Unnamed image' : 'Unnamed file'));
          const kind = !file.ownership ? 'Manifest only' : file.ownership === 'user-attachment' ? 'Upload' : 'Generated';
          const state = file.archive === 'listed' ? 'listed in manifest' : file.archive === 'absent'
            ? 'not in manifest' : 'archive gap (' + file.archive + ')';
          add(item, 'small', file.archive ? kind + ' · ' + state : kind, file.archive && file.archive !== 'listed' ? 'no' : '');
        }
      };
    }
    const field = add(body, 'input', '');
    field.readOnly = true;
    field.setAttribute('aria-label', 'Chat URL');
    field.value = chat.chatUrl;
    field.addEventListener('focus', () => field.select());
    field.addEventListener('click', () => field.select());
    return item;
  }
  function renderProject() {
    const id = get('project').value;
    const summary = summaries.get(id);
    get('projectDetail').hidden = !summary;
    get('pageNames').replaceChildren();
    get('pageFiles').open = false;
    if (!summary) return;
    get('projectTitle').textContent = names.get(id);
    const stats = [count(summary.knownChats, 'chat')];
    if (local) stats.push(count(summary.withSnapshot, 'local transcript'));
    if (local || list.compared) stats.push(count(summary.fileReferences, 'chat file reference'));
    if (list.compared) {
      stats.push(count(summary.archiveGaps, 'transcript gap'));
      stats.push(count(summary.fileGaps, 'file gap'));
    }
    get('projectStats').textContent = stats.join(' · ');
    const evidence = [];
    if (summary.onPage) evidence.push(number(summary.onPage) + ' on saved pages');
    if (summary.pageOnly) evidence.push(number(summary.pageOnly) + ' linked here by page only');
    if (summary.noLocalMatch) evidence.push(number(summary.noLocalMatch) + ' without a local match');
    if (summary.tentative) evidence.push(count(summary.tentative, 'unconfirmed Project link'));
    if (summary.partialFileLists) evidence.push(count(summary.partialFileLists, 'chat') + ' with possibly incomplete file lists');
    if (summary.conflicts) evidence.push(count(summary.conflicts, 'Project conflict'));
    get('projectEvidence').textContent = evidence.join(' · ');
    get('pageFiles').hidden = !summary.pageFileNames;
    get('pageFileCount').textContent = count(summary.pageFileNames, 'file name') + ' on saved pages';
    for (const name of list.projects.find(p => p.id === id).pageFileNames) add(get('pageNames'), 'li', name).dir = 'auto';
  }
  function page(offset) {
    start = offset;
    const end = Math.min(start + pageSize, visible.length);
    get('chats').replaceChildren(...visible.slice(start, end).map(renderRow));
    get('chats').hidden = visible.length === 0;
    get('noMatch').hidden = visible.length > 0;
    get('noMatch').textContent = list.chats.length ? 'No chats match. Try another search or filter.'
      : 'Only Project links so far. Add chat links from inside a Project.';
    get('range').textContent = visible.length ? number(start + 1) + '–' + number(end) + ' of ' + count(visible.length, 'chat') : '0 chats';
    get('previous').disabled = start === 0;
    get('next').disabled = end >= visible.length;
    get('previous').hidden = get('next').hidden = visible.length <= pageSize;
  }
  function updateMonths() {
    const field = get('dateField').value;
    const months = new Set(list.chats.map(chat => chat[field]?.slice(0, 7)));
    const undated = months.delete(undefined);
    const dates = [['', 'All months'], ...[...months].sort().map(month => [month, month])];
    if (undated && months.size) dates.push(['undated', 'Undated']);
    options('month', dates);
  }
  function filter() {
    const query = get('search').value.trim().toLowerCase();
    const project = get('project').value;
    const state = get('filter').value;
    const month = get('month').value;
    const field = get('dateField').value;
    visible = list.chats.filter(chat => {
      const day = chat[field]?.slice(0, 10);
      if (month && month !== (day?.slice(0, 7) || 'undated')) return false;
      const ids = relatedProjects(chat);
      if (project === 'unknown' ? ids.length : project && !ids.includes(project)) return false;
      if (state === 'missing' && chat.archive === 'snapshot') return false;
      if (state === 'notListed' && chat.archive !== 'absent') return false;
      if (state === 'supplied' && !chat.supplied) return false;
      if (state === 'local' && chat.local !== 'snapshot') return false;
      if (state === 'noLocal' && chat.local === 'snapshot') return false;
      if (state === 'unverified' && chat.local !== 'unverified') return false;
      if (state === 'new' && chat.local !== 'absent') return false;
      if (state === 'page' && !(project ? chat.pageIds.includes(project) : chat.pageIds.length)) return false;
      if (state === 'conflicts' && ids.length < 2) return false;
      if (state === 'tentative' && !(project ? chat.tentativeProjectIds.includes(project) : chat.tentativeProjectIds.length)) return false;
      if (state === 'files' && !chat.files.length) return false;
      if (state === 'partialFiles' && !chat.partialFiles) return false;
      if (state === 'fileGaps' && !chat.files.some(file => file.archive !== 'listed')) return false;
      return !query || day?.includes(query) || chat.title.toLowerCase().includes(query) || chat.chatUrl.toLowerCase().includes(query) ||
        chat.files.some(file => file.name.toLowerCase().includes(query)) ||
        ids.some(id => names.get(id).toLowerCase().includes(query) || id.toLowerCase().includes(query));
    });
    if (field === 'createdAt' || field === 'updatedAt') {
      visible.sort((a, b) => earliestFirst(a[field], b[field]));
    }
    page(0);
  }
  // Compare the names as they appear with spaces collapsed in a single row.
  const visibleTitle = title => title.replace(/ +/g, ' ');
  function countTitles(rows) {
    const counts = new Map();
    for (const row of rows) {
      const title = visibleTitle(row.title);
      counts.set(title, (counts.get(title) || 0) + 1);
    }
    return counts;
  }
  function render(selected) {
    const reserved = ['All Projects', 'Project unknown', 'Conflicting Projects'];
    const projects = countTitles(list.projects);
    names = new Map(list.projects.map(({ id, title }) => {
      const visible = visibleTitle(title);
      return [id, projects.get(visible) > 1 || reserved.includes(visible) ? title + ' (' + id + ')' : title];
    }));
    if (new Set(Array.from(names.values(), visibleTitle)).size !== names.size) {
      for (const { id, title } of list.projects) names.set(id, title + ' (' + id + ')');
    }
    titleCounts = countTitles(list.chats);
    const any = list.chats.length > 0 || names.size > 0;
    if (!any) get('search').value = '';
    get('scope').textContent = list.profileScopeId ? 'Local profile — ' + list.profileScopeId : 'Use links from one account.';
    get('results').hidden = get('save').hidden = !any;
    get('undo').hidden = !groups.length;
    get('total').textContent = number(list.chats.length);
    get('projectCount').textContent = number(names.size);
    const projectChats = list.chats.filter(c => c.projectIds.length === 1 && !c.tentativeProjectIds.length && relatedProjects(c).length === 1).length;
    const covered = list.compared ? list.chats.filter(c => c.archive === 'snapshot').length
      : local ? local.withSnapshot : projectChats;
    get('covered').textContent = number(covered);
    get('missing').textContent = number(list.chats.length - covered);
    get('coveredLabel').textContent = list.compared ? 'Transcript in manifest' : local ? 'With local transcript' : 'Project identified';
    get('missingLabel').textContent = list.compared ? 'No transcript in manifest' : local ? 'Without local transcript' : 'Project uncertain';
    get('limits').textContent = list.compared
      ? 'Comparing the latest manifest. Archive files have not been checked. Account coverage is unknown.'
      : 'Account coverage is unknown. Older and archived chats may be missing.';
    const fields = Object.entries(dateLabels).filter(([key]) => list.chats.some(chat => chat[key]));
    options('dateField', fields);
    updateMonths();
    if (fields.length) get('limits').textContent += ' Dates use UTC. A chat may predate its first record.';
    const issues = [];
    if (local?.unverified) issues.push(count(local.unverified, 'unverified local link'));
    if (local?.unavailable) issues.push(count(local.unavailable, 'chat') + ' with unavailable snapshots');
    if (local?.unreadable) issues.push(count(local.unreadable, 'unmatched run'));
    if (local?.unassigned) issues.push(count(local.unassigned, 'imported record') + ' without IDs');
    if (local?.unreadableProjectRecords) issues.push(count(local.unreadableProjectRecords, 'imported record') + ' unavailable for Project matching');
    if (local?.incompleteImports) issues.push(count(local.incompleteImports, 'incomplete import'));
    const conflicts = list.chats.filter(chat => relatedProjects(chat).length > 1).length;
    if (conflicts) issues.push(count(conflicts, 'chat') + ' with conflicting Project links');
    get('issues').hidden = !issues.length;
    get('issues').textContent = issues.length ? issues.join('. ') + '.' : '';
    summaries = new Map(listProjects(list).map(p => [p.id, p]));
    const projectsWithCounts = Array.from(names, ([id, title]) => [id, title + ' · ' + number(summaries.get(id).knownChats)]);
    options('project', [['', 'All Projects'], ...projectsWithCounts, ...(names.size ? [['unknown', 'Project unknown']] : [])]);
    const choices = [['', 'All chats']];
    if (list.compared) choices.push(['missing', 'Archive gaps'], ['notListed', 'Not in archive']);
    if (local) choices.push(['local', 'Local transcripts'], ['noLocal', 'No local transcript'], ['new', 'No local match']);
    if (local?.unverified) choices.push(['unverified', 'Unverified links']);
    if (list.chats.some(c => c.pageIds.length)) choices.push(['page', 'On Project pages']);
    if (conflicts) choices.push(['conflicts', 'Project conflicts']);
    if (list.chats.some(c => c.tentativeProjectIds.length)) choices.push(['tentative', 'Unconfirmed Project links']);
    if (list.chats.some(c => c.partialFiles)) choices.push(['partialFiles', 'Possibly incomplete file lists']);
    if (list.chats.some(c => c.files.length)) {
      choices.push(['files', 'Chat files']);
      if (list.compared) choices.push(['fileGaps', 'File gaps']);
    }
    if (list.chats.some(c => c.supplied)) choices.push(['supplied', 'Links and files']);
    options('filter', choices);
    if (selected) {
      get('project').value = selected;
      get('filter').value = get('month').value = get('search').value = '';
    }
    renderProject();
    filter();
  }

  async function ingest(inputs, read) {
    if (busy) return notify('Another group is loading. Add this one again when it finishes.', true);
    busy = true;
    for (const id of ['choose', 'undo', 'save', 'addPage', 'saveProject']) get(id).disabled = true;
    const before = list;
    const errors = new Set();
    const accepted = [];
    let scope = list.profileScopeId, skipped = 0, compared = false;
    try {
      notify('Reading locally…');
      for (const input of inputs) {
        try {
          const batch = await read(input);
          scope = checkedScope(scope, batch);
          accepted.push(batch);
          if (batch.listed) compared = true;
          skipped += batch.skipped || 0;
        } catch (e) { errors.add(e.message); }
      }
      const messages = [];
      if (accepted.length) {
        groups.unshift(accepted.reverse());
        list = currentList();
        const pages = new Set(accepted.map(b => b.page).filter(Boolean));
        render(pages.size === 1 ? pages.values().next().value : null);
        const newChats = list.chats.length - before.chats.length;
        const newProjects = list.projects.length - before.projects.length;
        if (compared) messages.push('Archive comparison updated.');
        if (newChats) messages.push(count(newChats, 'new chat') + ' added.');
        if (newProjects) messages.push(count(newProjects, 'new Project') + ' identified.');
        if (pages.size) messages.push('Read ' + count(accepted.filter(b => b.page).length, 'Project page') + '.');
        if (!messages.length) messages.push('No new chats or Projects.');
      }
      if (skipped) messages.push(number(skipped) + ' skipped.');
      notify([...messages, ...errors].join(' '), !!errors.size || !!skipped);
    } finally {
      busy = false;
      for (const id of ['choose', 'undo', 'save', 'addPage', 'saveProject']) get(id).disabled = false;
    }
  }
  function transfer(data) {
    if (!data) return;
    if (data.files.length) return ingest([...data.files], readFile);
    const content = { html: data.getData('text/html'), text: data.getData('text/plain'), uris: data.getData('text/uri-list') };
    return ingest([content], links);
  }
  document.addEventListener('paste', e => {
    if (e.target === get('search')) return;
    e.preventDefault();
    transfer(e.clipboardData);
  });
  document.addEventListener('dragover', e => { e.preventDefault(); get('drop').classList.add('active'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) get('drop').classList.remove('active'); });
  document.addEventListener('drop', e => {
    e.preventDefault();
    get('drop').classList.remove('active');
    transfer(e.dataTransfer);
  });
  get('choose').onclick = () => get('files').click();
  get('files').onchange = e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) ingest(files, readFile);
  };
  get('addPage').onclick = () => {
    const id = get('project').value;
    const picker = get('projectFiles');
    picker.onchange = () => {
      const files = [...picker.files];
      picker.value = '';
      if (files.length) ingest(files, file => readFile(file, id));
    };
    picker.click();
  };
  get('undo').onclick = () => {
    groups.shift();
    list = currentList();
    render();
    notify('Last addition removed.');
  };
  function save(project) {
    const data = project ? projectList(list, project) : list;
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = project ? 'chatgpt-project.json' : 'chatgpt-inventory.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (blob.size > FILE_LIMIT) notify('Download requested. This private JSON exceeds 64 MiB and cannot reopen in this reader.', true);
    else notify('Download requested for ' + (project ? 'this Project' : 'the whole list') + '. Keep the JSON file private.');
  }
  get('save').onclick = () => save();
  get('saveProject').onclick = () => save(get('project').value);
  get('project').onchange = () => { renderProject(); filter(); };
  get('dateField').onchange = () => { get('month').value = ''; updateMonths(); filter(); };
  get('search').oninput = get('filter').onchange = get('month').onchange = filter;
  function move(offset) {
    page(offset);
    get('chats').querySelector('summary')?.focus();
  }
  get('previous').onclick = () => move(start - pageSize);
  get('next').onclick = () => move(start + pageSize);
  render();
}

if (typeof module !== 'undefined') module.exports = {
  label, address, links, readJson, readFile, combine, recordDate, validProject, recordProjects, validArchiveProject, fileName,
  noteProject, projectEvidence, projectPage, listProjects, projectList, projectLists
};
else window.addEventListener('DOMContentLoaded', installReader);
