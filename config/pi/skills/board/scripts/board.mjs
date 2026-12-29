#!/usr/bin/env node
// Renders the user's Relay Org file (~/Documents/Org/relay.org, archived to archive/relay.org_archive) as an HTML
// fragment and prints the path of the file it wrote; `ask`, `answer`, `list`, and `rollover` keep the file.
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const FILE = join(homedir(), 'Documents/Org/relay.org');

// Tabs in order, each with what it shows. Only decision cards carry a TODO keyword: NEXT while they wait on the user,
// so they reach the user's agenda, DONE with :DECISION: once answered, CXLD when withdrawn; the rest are plain headings
// under the sections Doing, Queued, Later, and Done.
export const TABS = [
  ['等你', 'light-dark(#dc2626,#f87171)', c => c.keyword === 'NEXT'],
  ['在做', 'light-dark(#2563eb,#60a5fa)', c => !c.keyword && c.section === 'Doing'],
  ['排队', 'light-dark(#6b7280,#9ca3af)', c => !c.keyword && c.section === 'Queued'],
  ['等我', 'light-dark(#d97706,#fbbf24)', c => !c.keyword && c.section === 'Later'],
  ['今天做完', 'light-dark(#059669,#34d399)', c => !c.keyword && c.section === 'Done'],
  ['已定', 'light-dark(#6b7280,#9ca3af)', c => c.keyword === 'DONE' && 'DECISION' in c.props],
];
export const SECTIONS = ['Ask', 'Doing', 'Queued', 'Later', 'Done'];
const KEYWORDS = ['NEXT', 'TODO', 'HOLD', 'DONE', 'CXLD'];
const PLANNING = /^\s*(CLOSED|SCHEDULED|DEADLINE):/;
const HISTORY_COLOR = 'light-dark(#7c3aed,#a78bfa)';
// Latest archive days embedded in the picture, keeping it well under visualize's 5 MB.
const HISTORY_DAYS = 30;
// Every decision card has the same three answers.
export const ANSWERS = ['同意建议', '不同意', '再讲讲'];

/**
 * Parses an Org file: `{ keywords, cards }`, the `#+KEY:` values before the first heading and, per heading below
 * level `top` (1 in relay.org, whose level-1 headings are its sections; 0 in the archive), `{ level, keyword, title,
 * tags, closed, props, body, section, start, end }`: `closed` the CLOSED timestamp's inside, `section` the level-1
 * heading above it, and `start`–`end` its subtree's lines. A card's body is its text before any deeper heading.
 */
export function parseOrg(text, top = 1) {
  const keywords = {}, cards = [], lines = text.split('\n');
  let cur = null, section = '', drawer = null, preamble = true;
  lines.forEach((line, i) => {
    const h = /^(\*+)\s+(.*?)(?:\s+(:(?:[^\s:]+:)+))?\s*$/.exec(line);
    if (h) {
      const level = h[1].length, k = /^([A-Z]+)(?:\s+(.*))?$/.exec(h[2]);
      const [keyword, title] = k && KEYWORDS.includes(k[1]) ? [k[1], k[2] ?? ''] : ['', h[2]];
      for (const c of cards) if (c.end === null && c.level >= level) c.end = i;
      if (level === 1) section = title;
      cur = level > top ? { level, keyword, title, tags: (h[3] ?? '').split(':').filter(Boolean), closed: '', props: {}, body: '', section, start: i, end: null } : null;
      if (cur && cards.some(c => c.end === null && c.level < level && c.level > top)) cur = null;
      if (cur) cards.push(cur);
      drawer = null;
      preamble = false;
      return;
    }
    if (preamble) {
      const kw = /^#\+(\w+):\s*(.*?)\s*$/.exec(line);
      if (kw) keywords[kw[1].toUpperCase()] = kw[2];
    }
    if (!cur) return;
    if (drawer) {
      if (/^\s*:END:\s*$/i.test(line)) drawer = null;
      else if (drawer === 'PROPERTIES') {
        const p = /^\s*:([^\s:]+):\s*(.*?)\s*$/.exec(line);
        if (p) cur.props[p[1].toUpperCase()] = p[2];
      }
      return;
    }
    // Org reads a property drawer only right after the heading or its planning line.
    const d = /^\s*:(PROPERTIES|LOGBOOK):\s*$/i.exec(line);
    if (d && (d[1].toUpperCase() === 'LOGBOOK' || i === cur.start + 1 || (i === cur.start + 2 && cur.planning))) drawer = d[1].toUpperCase();
    else if (i === cur.start + 1 && PLANNING.test(line)) {
      cur.planning = true;
      cur.closed = /CLOSED:\s*\[([^\]]+)\]/.exec(line)?.[1] ?? '';
    }
    else cur.body = (cur.body + '\n' + line).trim();
  });
  for (const c of cards) if (c.end === null) c.end = lines.length;
  return { keywords, cards };
}

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** An Org timestamp's inside, `2026-12-28 Mon 17:40`, or without the time. */
export const orgStamp = (d, time = true) => `${ymd(d)} ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]}${time ? ` ${pad(d.getHours())}:${pad(d.getMinutes())}` : ''}`;
/** The Date of an Org timestamp, with or without its brackets. */
export function orgDate(ts) {
  const [, y, m, d, h = 0, min = 0] = /(\d{4})-(\d{2})-(\d{2})(?:\s+[^\s\d\]]+)?(?:\s+(\d{1,2}):(\d{2}))?/.exec(ts);
  return new Date(y, m - 1, d, h, min);
}

// One line of Org text: whitespace collapsed, and a body line kept from reading as a heading.
const one = v => v.replace(/\s+/g, ' ').trim();
const prop = (k, v) => `${`:${k}:`.padEnd(12)} ${one(v)}`;
/** The lines of a new heading at `level`. */
export function cardLines({ level = 2, keyword = '', title, tags = [], closed = '', props = {}, body = '' }) {
  return [
    `${'*'.repeat(level)} ${keyword ? keyword + ' ' : ''}${one(title)}${tags.length ? ` :${tags.join(':')}:` : ''}`,
    ...(closed ? [`CLOSED: [${closed}]`] : []),
    ':PROPERTIES:', ...Object.entries(props).filter(([, v]) => v).map(([k, v]) => prop(k, v)), ':END:',
    ...(body ? [one(body).replace(/^\*/, ' *')] : []),
  ];
}

/** Sets (or adds, after the other keywords) a `#+KEY:` line. */
function setKeyword(lines, key, value) {
  const first = lines.findIndex(l => /^\*+\s/.test(l)), head = first < 0 ? lines.length : first;
  const re = new RegExp(`^#\\+${key}:`, 'i'), i = lines.slice(0, head).findIndex(l => re.test(l));
  if (i >= 0) lines[i] = `#+${key}: ${value}`;
  else lines.splice(lines.slice(0, head).findLastIndex(l => /^#\+/.test(l)) + 1, 0, `#+${key}: ${value}`);
}
const touch = (lines, now) => setKeyword(lines, 'UPDATED', `${ymd(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}`);

// Where the property drawer of the heading whose lines are `own` starts, as Org reads it (right after the heading or
// its planning line), or -1.
function drawerAt(own) {
  const i = PLANNING.test(own[1] ?? '') ? 2 : 1;
  return /^\s*:PROPERTIES:\s*$/i.test(own[i] ?? '') ? i : -1;
}
// Inserts properties into that drawer, adding the drawer when it has none.
function addProps(own, entries) {
  const at = drawerAt(own);
  if (at < 0) own.splice(PLANNING.test(own[1] ?? '') ? 2 : 1, 0, ':PROPERTIES:', ...entries, ':END:');
  else own.splice(own.findIndex((l, j) => j > at && /^\s*:END:\s*$/i.test(l)), 0, ...entries);
}
// Puts CLOSED first on the heading's planning line, adding the line when it has none.
function close(own, ts) {
  if (PLANNING.test(own[1] ?? '')) own[1] = `CLOSED: [${ts}] ${own[1].trim()}`;
  else own.splice(1, 0, `CLOSED: [${ts}]`);
}

// The line after a section's last line, for a new card; an error names a missing section.
function sectionEnd(lines, name) {
  const start = lines.findIndex(l => new RegExp(`^\\*\\s+${name}\\s*$`).test(l));
  if (start < 0) throw new Error(`relay.org has no "* ${name}" heading`);
  let end = start + 1;
  while (end < lines.length && !/^\*\s/.test(lines[end])) end++;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  return end;
}

const norm = t => t.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
const pairs = t => new Set(Array.from({ length: Math.max(t.length - 1, 0) }, (_, i) => t.slice(i, i + 2)));
/** Whether two titles look like the same matter: one contains the other, or they share half their character pairs. */
export function similar(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const px = pairs(x), py = pairs(y);
  let shared = 0;
  for (const g of px) if (py.has(g)) shared++;
  return 2 * shared / (px.size + py.size) >= 0.5;
}

/** The next card id of the day: the letter (P a decision card, C any other), the date, a number. */
export function nextId(text, letter, now) {
  const prefix = `${letter}${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-`;
  const taken = [...text.matchAll(new RegExp(prefix + '(\\d+)', 'g'))].map(m => Number(m[1]));
  return prefix + (Math.max(0, ...taken) + 1);
}

/**
 * Adds a NEXT card under Ask and returns `{ org, id, similar }`: the new file, the card's id (P, the date, a number),
 * and the cards with a like title already decided (in relay.org or the archive) or pending, as text lines.
 */
export function ask(org, archive, { title, recommend, unverified, note = '', tag = [], on }, now = new Date()) {
  if (on) return askOn(org, archive, on, { title, recommend, unverified }, now);
  const missing = Object.entries({ title, recommend, unverified }).filter(([, v]) => !v?.trim()).map(([k]) => '--' + k);
  if (missing.length) throw new Error(`ask needs --title, --recommend, and --unverified (write 无 when nothing is unverified); missing ${missing.join(', ')}`);
  if (tag.some(t => !/^[\p{L}\p{N}_@#%]+$/u.test(t))) throw new Error('a --tag is letters, digits, _, @, #, or % only');
  const id = nextId(org + archive, 'P', now);
  const seen = [...parseOrg(org).cards, ...parseOrg(archive, 0).cards]
    .filter(c => (c.keyword === 'NEXT' || 'DECISION' in c.props) && similar(c.title, title))
    .map(c => c.keyword === 'NEXT' ? `等你 ${c.props.CARD ?? ''} | ${c.title}` : `${c.closed.slice(0, 10)} 已定 | ${c.title} | ${c.props.DECISION}`);
  const lines = org.split('\n');
  lines.splice(sectionEnd(lines, 'Ask'), 0, ...cardLines({
    keyword: 'NEXT', title, tags: tag, body: note,
    props: { CARD: id, CREATED: `[${orgStamp(now)}]`, UNVERIFIED: unverified, RECOMMEND: recommend },
  }));
  touch(lines, now);
  return { org: lines.join('\n'), id, similar: seen };
}

/**
 * Turns plain card `id` into the question itself, a NEXT card under Ask, so a matter keeps one card: its id, helper,
 * tags, and note stay; its result timer, due date, and finish time go.
 */
function askOn(org, archive, id, { title, recommend, unverified }, now) {
  if (!recommend?.trim()) throw new Error('`--recommend` is required for `ask`.');
  if (!unverified?.trim()) throw new Error('`--unverified` is required for `ask`; use 无 when nothing is unverified.');
  const card = parseOrg(org).cards.find(c => !c.keyword && PLAIN.includes(c.section) && c.props.CARD === id);
  if (!card) throw new Error(`No open card ${id} under Doing, Queued, or Later. Use \`card list\` for the open cards.`);
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start);
  own[0] = own[0].replace(/^\*\* /, '** NEXT ');
  if (title?.trim()) own[0] = own[0].replace(/^(\*\* NEXT )(.*?)((?:\s+:(?:[^\s:]+:)+)?)$/, (_, head, _old, tags) => head + one(title) + tags);
  for (const key of ['RESULT', 'DUE', 'FINISHED']) delProp(own, key);
  for (const [key, value] of [['CREATED', `[${orgStamp(now)}]`], ['UNVERIFIED', unverified], ['RECOMMEND', recommend]]) setProp(own, key, value);
  lines.splice(sectionEnd(lines, 'Ask'), 0, ...own);
  touch(lines, now);
  return { org: lines.join('\n'), id, similar: [] };
}

/** Turns NEXT card `id` into DONE: what was decided, CLOSED, and the user's words in the state change's note. */
export function answer(org, id, { option, text = '' }, now = new Date()) {
  const card = parseOrg(org).cards.find(c => c.keyword === 'NEXT' && c.props.CARD === id);
  if (!card) throw new Error(`no pending card ${id}; see board.mjs list`);
  if (!option && !text.trim()) throw new Error(`answer needs --option (one of ${ANSWERS.join(', ')}) or --text`);
  if (option && !ANSWERS.includes(option)) throw new Error(`--option must be one of ${ANSWERS.join(', ')}`);
  const decided = [option === '同意建议' ? `同意建议：${card.props.RECOMMEND}` : option, text.trim()].filter(Boolean).join('；');
  const ts = orgStamp(now), lines = org.split('\n'), own = lines.slice(card.start, card.end);
  own[0] = own[0].replace(/^(\*+) NEXT\b/, '$1 DONE');
  close(own, ts);
  addProps(own, [prop('DECISION', decided)]);
  // The state change goes first into the LOGBOOK after the properties, as Org writes it.
  const at = drawerAt(own), end = own.findIndex((l, j) => j > at && /^\s*:END:\s*$/i.test(l));
  // The user's words keep their lines, indented under the entry as an Org note is; a line that would close or open a
  // drawer gets Org's comma escape.
  const words = `原话「${text.trim() || option}」`.split('\n').map(l => l.trim()).filter(Boolean).map(l => '  ' + l.replace(/^(?=:[\w-]+:\s*$)/, ','));
  const note = [`- State ${'"DONE"'.padEnd(12)} from ${'"NEXT"'.padEnd(12)} [${ts}] \\\\`, ...words];
  if (/^\s*:LOGBOOK:\s*$/i.test(own[end + 1] ?? '')) own.splice(end + 2, 0, ...note);
  else own.splice(end + 1, 0, ':LOGBOOK:', ...note, ':END:');
  lines.splice(card.start, card.end - card.start, ...own);
  touch(lines, now);
  return lines.join('\n');
}

/** The pending decision cards, one line each: id, what to decide, the recommendation. */
export const listPending = org => parseOrg(org).cards.filter(c => c.keyword === 'NEXT')
  .map(c => `${c.props.CARD ?? '(no id)'}  ${c.title}  建议：${c.props.RECOMMEND ?? c.props.STATUS ?? ''}`).join('\n');

export const PLAIN = ['Doing', 'Queued', 'Later'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const due = d => {
  if (!DATE.test(d) || ymd(orgDate(d)) !== d) throw new Error('--due is a date, YYYY-MM-DD');
  // Inactive, so it stays out of the agenda.
  return `[${orgStamp(orgDate(d), false)}]`;
};

/** Adds a plain card under Doing, Queued, or Later and returns `{ org, id }`. */
export function addCard(org, archive, section, { title, status = '', note = '', tag = [], due: when = '', agent = '' }, now = new Date()) {
  if (!PLAIN.includes(section)) throw new Error(`card add takes one of ${PLAIN.join(', ')}`);
  if (!title?.trim()) throw new Error('card add needs --title');
  // Org would read a leading keyword as the card's TODO state.
  if (KEYWORDS.includes(title.trim().split(/\s/)[0])) throw new Error(`a --title cannot start with ${KEYWORDS.join(', ')}`);
  if (tag.some(t => !/^[\p{L}\p{N}_@#%]+$/u.test(t))) throw new Error('a --tag is letters, digits, _, @, #, or % only');
  const id = nextId(org + archive, 'C', now), lines = org.split('\n');
  lines.splice(sectionEnd(lines, section), 0, ...cardLines({ title, tags: tag, body: note, props: { CARD: id, AGENT: agent, STATUS: status, DUE: when && due(when) } }));
  touch(lines, now);
  return { org: lines.join('\n'), id };
}

// Sets a property in the drawer of the heading whose lines are `own`, replacing its value or adding it.
function setProp(own, key, value) {
  const at = drawerAt(own);
  if (at < 0) return addProps(own, [prop(key, value)]);
  const end = own.findIndex((l, j) => j > at && /^\s*:END:\s*$/i.test(l));
  const i = own.findIndex((l, j) => j > at && j < end && new RegExp(`^\\s*:${key}:`, 'i').test(l));
  if (i >= 0) own[i] = prop(key, value); else own.splice(end, 0, prop(key, value));
}

// Takes a property out of that drawer, if there.
function delProp(own, key) {
  const at = drawerAt(own);
  if (at < 0) return;
  const end = own.findIndex((l, j) => j > at && /^\s*:END:\s*$/i.test(l));
  const i = own.findIndex((l, j) => j > at && j < end && new RegExp(`^\\s*:${key}:`, 'i').test(l));
  if (i >= 0) own.splice(i, 1);
}

/**
 * Changes plain card `id`: its status, its note (the body text before any deeper heading), its due date, and its
 * section (`to`, or Done with `done`, which also stamps :FINISHED:), and its helper. Any change ends a result's wait.
 */
export function setCard(org, id, { status, note, due: when, to, done = false, agent }, now = new Date()) {
  const card = parseOrg(org).cards.find(c => !c.keyword && c.props.CARD === id);
  if (!card) throw new Error(`no card ${id}; see board.mjs card list`);
  if (to !== undefined && !PLAIN.includes(to)) throw new Error(`--to takes one of ${PLAIN.join(', ')}`);
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start);
  delProp(own, 'RESULT');
  if (status !== undefined) setProp(own, 'STATUS', status);
  if (agent !== undefined) setProp(own, 'AGENT', agent);
  if (when !== undefined) setProp(own, 'DUE', due(when));
  if (done) setProp(own, 'FINISHED', `[${orgStamp(now)}]`);
  if (note !== undefined) {
    let from = drawerAt(own) < 0 ? (PLANNING.test(own[1] ?? '') ? 2 : 1) : own.findIndex((l, j) => j > drawerAt(own) && /^\s*:END:\s*$/i.test(l)) + 1;
    while (/^\s*:LOGBOOK:\s*$/i.test(own[from] ?? '')) from = own.findIndex((l, j) => j > from && /^\s*:END:\s*$/i.test(l)) + 1;
    let stop = from;
    while (stop < own.length && !/^\*+\s/.test(own[stop])) stop++;
    own.splice(from, stop - from, ...(note.trim() ? [one(note).replace(/^\*/, ' *')] : []));
  }
  lines.splice(done || to ? sectionEnd(lines, done ? 'Done' : to) : card.start, 0, ...own);
  touch(lines, now);
  return lines.join('\n');
}

/** Turns NEXT card `id` into CXLD: a question withdrawn. */
export function withdraw(org, id, now = new Date()) {
  const card = parseOrg(org).cards.find(c => c.keyword === 'NEXT' && c.props.CARD === id);
  if (!card) throw new Error(`no pending card ${id}; see board.mjs list`);
  const lines = org.split('\n'), own = lines.slice(card.start, card.end);
  own[0] = own[0].replace(/^(\*+) NEXT\b/, '$1 CXLD');
  close(own, orgStamp(now));
  lines.splice(card.start, card.end - card.start, ...own);
  touch(lines, now);
  return lines.join('\n');
}

// The helper's open card: a plain card under Doing, Queued, or Later, or a question still waiting (NEXT); one naming the
// helper exactly first, else by a shortened form of its id (the card's or the event's), when that picks one card.
const helperCard = (cards, id, name) => {
  const open = cards.filter(c => c.props.AGENT && (c.keyword === 'NEXT' || (!c.keyword && PLAIN.includes(c.section))));
  const exact = open.find(c => c.props.AGENT === id || (name && c.props.AGENT === name));
  if (exact) return exact;
  // A card naming a shortened form of this id: the longest such, as the most specific.
  const shorter = open.filter(c => c.props.AGENT.length >= 6 && id.startsWith(c.props.AGENT)).sort((a, b) => b.props.AGENT.length - a.props.AGENT.length);
  if (shorter.length && shorter[0].props.AGENT.length !== shorter[1]?.props.AGENT.length) return shorter[0];
  const longer = id.length >= 6 ? open.filter(c => c.props.AGENT.startsWith(id)) : [];
  return longer.length === 1 ? longer[0] : undefined;
};

/**
 * What a helper's events do to its card, if it has one: `sent` (work handed to it) moves the card to Doing, or Queued
 * when the input waits for a slot; `result` (it handed back) moves it to Later and starts the result's timer; `ack`
 * ends that timer. A question (NEXT) stays as it is.
 */
export function agentEvent(org, kind, id, name = '', { queued = false } = {}, now = new Date()) {
  const card = helperCard(parseOrg(org).cards, id, name);
  if (!card || card.keyword) return org;
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start);
  if (kind === 'ack') delProp(own, 'RESULT');
  else if (kind === 'result') setProp(own, 'RESULT', `[${orgStamp(now)}]`);
  else delProp(own, 'RESULT');
  const to = kind === 'result' ? 'Later' : kind === 'sent' ? (queued ? 'Queued' : 'Doing') : null;
  lines.splice(to && to !== card.section ? sectionEnd(lines, to) : card.start, 0, ...own);
  touch(lines, now);
  return lines.join('\n');
}

/** The id of the helper's open card, or '' when it has none. */
export const agentCard = (org, id, name = '') => helperCard(parseOrg(org).cards, id, name)?.props.CARD ?? '';

/** The helpers, given as `<id>` or `<id>:<name>`, that have no open card, as given. */
export const missingCards = (org, helpers) => {
  const { cards } = parseOrg(org);
  return helpers.filter(h => { const [id, name = ''] = h.split(':'); return !helperCard(cards, id, name); });
};

/** Ends the result's wait on card `id` (`card ack`: nothing more to do about it). */
export function ackCard(org, id, now = new Date()) {
  const card = parseOrg(org).cards.find(c => !c.keyword && c.props.CARD === id);
  if (!card) throw new Error(`no card ${id}; see board.mjs card list`);
  const lines = org.split('\n'), own = lines.slice(card.start, card.end);
  delProp(own, 'RESULT');
  lines.splice(card.start, card.end - card.start, ...own);
  touch(lines, now);
  return lines.join('\n');
}

// Messages to the user that may have gone unseen live under their own section, added when missing.
function unseenEnd(lines) {
  if (!lines.some(l => /^\*\s+Unseen\s*$/.test(l))) lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, '* Unseen');
  return sectionEnd(lines, 'Unseen');
}

/**
 * A message's gist for the 没看到 list: its first sentence (up to 。！？!?, a period before a space, or the line's end),
 * and the second too when the first is under 4 characters (好。), past any directive (`:codex-annotation{…}`) and list
 * marker it starts with, at most 40 characters.
 */
export function gist(text) {
  const line = one(text.replace(/^(?:\s*:{1,3}[\w-]+(?:\[[^\]\n]*\])?(?:\{[^}\n]*\})?)+/, '').split('\n').find(l => l.trim()) ?? '')
    .replace(/^(?:[-*+•·]|\d+[.)])\s+/, '');
  const sentence = from => /^.*?(?:[。！？!?]|\.(?=\s)|$)/u.exec(line.slice(from))[0];
  let first = sentence(0);
  if (Array.from(first).length < 4) first += sentence(first.length);
  const chars = Array.from(first.trim());
  return chars.length > 40 ? chars.slice(0, 40).join('') + '…' : chars.join('');
}

/** Lists a message to the user as possibly unseen: its id (the message_user call), its first line, when it was sent. */
export function addUnseen(org, msg, text, now = new Date()) {
  if (!msg?.trim() || !text?.trim()) throw new Error('`--msg` and `--text` are required for `unseen add`.');
  if (parseOrg(org).cards.some(c => c.section === 'Unseen' && c.props.MSG === msg)) return org;
  const lines = org.split('\n'), first = Array.from(one(text.split('\n').find(l => l.trim()) ?? text));
  // A first word Org would read as a TODO state gets a word joiner before it, invisible and not a space.
  const title = (first.length > 40 ? first.slice(0, 40).join('') + '…' : first.join('')).replace(new RegExp(`^(?=(?:${KEYWORDS.join('|')})(?:\\s|$))`), '\u2060');
  lines.splice(unseenEnd(lines), 0, ...cardLines({ title, props: { MSG: msg, SENT: `[${orgStamp(now)}]` } }));
  touch(lines, now);
  return lines.join('\n');
}

/** Takes messages the user has now seen off the Unseen list. */
export function markSeen(org, msgs, now = new Date()) {
  const lines = org.split('\n');
  for (const c of parseOrg(org).cards.filter(c => c.section === 'Unseen' && msgs.includes(c.props.MSG)).reverse()) lines.splice(c.start, c.end - c.start);
  touch(lines, now);
  return lines.join('\n');
}

/** Appends handled card-note ids to `#+HANDLED_NOTES:`, keeping the latest 50. */
export function markHandled(org, ids, now = new Date()) {
  const lines = org.split('\n'), had = (parseOrg(org).keywords.HANDLED_NOTES ?? '').split(/\s+/).filter(Boolean);
  const all = [...had, ...ids];
  setKeyword(lines, 'HANDLED_NOTES', all.filter((i, n) => all.lastIndexOf(i) === n).slice(-50).join(' '));
  touch(lines, now);
  return lines.join('\n');
}

/** The plain cards, one line each: id, section, title, status. */
export const listCards = org => parseOrg(org).cards.filter(c => !c.keyword && c.section !== 'Unseen')
  .map(c => `${c.props.CARD ?? '(no id)'}  ${c.section}  ${c.title}  ${c.props.STATUS ?? ''}`).join('\n');

/**
 * Archives, as `org-archive-subtree` does, the cards finished before today: answered or withdrawn decision cards (by
 * CLOSED) and the cards under Done (by :FINISHED:). Returns `{ org, archived }`, the new relay.org and the text to
 * append to the archive, and `entries`, the same per card with its id. A finished card without its time gets now, so it
 * goes the next day.
 */
export function rollover(org, now = new Date()) {
  const { cards } = parseOrg(org), lines = org.split('\n'), today = ymd(now), out = [];
  for (const card of [...cards].reverse()) {
    const done = card.keyword === 'DONE' || card.keyword === 'CXLD', finished = !card.keyword && card.section === 'Done';
    if (!done && !finished) continue;
    const when = done ? card.closed : card.props.FINISHED?.replace(/^[[<]|[\]>]$/g, '') ?? '';
    if (!when) {
      const own = lines.slice(card.start, card.end);
      if (done) close(own, orgStamp(now)); else addProps(own, [prop('FINISHED', `[${orgStamp(now)}]`)]);
      lines.splice(card.start, card.end - card.start, ...own);
      continue;
    }
    if (when.slice(0, 10) >= today) continue;
    const own = lines.splice(card.start, card.end - card.start).map(l => /^\*+\s/.test(l) ? l.slice(card.level - 1) : l);
    addProps(own, [prop('ARCHIVE_TIME', orgStamp(now)), prop('ARCHIVE_FILE', '~/Documents/Org/relay.org'), prop('ARCHIVE_OLPATH', card.section),
      prop('ARCHIVE_CATEGORY', 'relay'), ...(card.keyword ? [prop('ARCHIVE_TODO', card.keyword)] : [])]);
    out.unshift({ id: card.props.CARD, text: own.join('\n').replace(/\n*$/, '\n') });
  }
  return { org: lines.join('\n'), archived: out.map(e => e.text).join('\n'), entries: out };
}

/** Where relay.org archives to: its `#+ARCHIVE:` location, else Org's default beside it. */
export const archivePath = (file, org) => join(dirname(file), (parseOrg(org).keywords.ARCHIVE ?? '%s_archive::').split('::')[0].replace('%s', basename(file)));

/**
 * The 发送 follow-up as it shows in the conversation: a line per note, the mark of the answer picked (✓ ✗ ?, else ·),
 * the card's title cut to 24 characters, and the words written on one line.
 */
export function replyPrompt(notes) {
  return notes.map(function (n) {
    if (n.seen) return '· 看到了：' + n.card;
    var mark = { '同意建议': '✓', '不同意': '✗', '再讲讲': '?' }[n.choice] || '·', title = Array.from(n.card);
    var text = n.text.replace(/\s*\n\s*/g, ' ');
    return mark + ' ' + (title.length > 24 ? title.slice(0, 24).join('') + '…' : n.card) + (text ? '：' + text : '');
  }).join('\n');
}

export const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// JSON inside <script>: escaping `<` keeps `</script>` and `<!--` in cells from ending or confusing it.
const scriptJson = v => JSON.stringify(v).replace(/</g, "\\u003c");

// A plain card: [title, status or decision (and when to check again), '', '', '', result line, late], the result line
// counting the minutes since the helper handed back.
function plainRow(c, now = new Date()) {
  const sub = [c.props.DECISION ?? c.props.STATUS, c.section === 'Later' && c.props.DUE && `${c.props.DUE.slice(6, 11)} 再查`].filter(Boolean).join(' · ');
  if (!c.props.RESULT) return [c.title, sub];
  const m = Math.max(0, Math.floor((now - orgDate(c.props.RESULT)) / 60000));
  return [c.title, sub, '', '', '', `${ago(m)}前交回`, m > RESULT_LATE];
}
// When a message went out: its time today, else its day too.
const sentAt = (ts, now) => !ts ? '' : ts.slice(1, 11) === ymd(now) ? ts.slice(16, 21) : `${ts.slice(6, 11)} ${ts.slice(16, 21)}`;

export function defaultTab(data) {
  return data['等你']?.length ? '等你' : '在做';
}

// How long ago, in minutes, said as 25 分钟 or 1 小时 5 分钟.
const ago = m => m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
// A handed-back result goes red when it has waited this long for the assistant.
const RESULT_LATE = 30;

export function renderBoard(org, archive = '', now = new Date()) {
  const { keywords, cards } = parseOrg(org);
  const handled = (keywords.HANDLED_NOTES ?? '').split(/\s+/).filter(Boolean), updated = keywords.UPDATED ?? '';
  const data = {}, colors = {};
  for (const [tab, color, shows] of TABS) {
    // A decision card: [what to decide, '', id, recommendation, not verified]; the other cards: [title, status or
    // decision]. Bodies (internal notes) stay out.
    data[tab] = cards.filter(shows).map(c => c.keyword === 'NEXT' && c.props.CARD
      ? [c.title, '', c.props.CARD, c.props.RECOMMEND ?? '', c.props.UNVERIFIED ?? '']
      : plainRow(c, now));
    colors[tab] = color;
  }
  // Messages to the user that may have gone unseen: [message id, when sent, first line].
  const unseen = cards.filter(c => c.section === 'Unseen' && c.props.MSG).map(c => [c.props.MSG, sentAt(c.props.SENT ?? '', now), gist(c.title)]);
  // 历史: the archived Done cards by the day they finished, newest first, labelled by the old board's day when kept.
  const days = {}, labels = {};
  for (const c of parseOrg(archive, 0).cards) {
    if (c.keyword || c.props.ARCHIVE_OLPATH !== 'Done' || !c.props.FINISHED) continue;
    const day = c.props.FINISHED.slice(1, 11);
    (days[day] ??= []).push([c.title, c.props.STATUS ?? '']);
    labels[day] ??= c.props.BOARD_DAY ?? day;
  }
  const history = Object.keys(days).sort().reverse().slice(0, HISTORY_DAYS);
  if (history.length) {
    data['历史'] = history.map(day => [labels[day], days[day]]);
    colors['历史'] = HISTORY_COLOR;
  }
  const shown = updated.replace(/^\d{4}-/, '');
  return `<style>
  :root{color-scheme:light dark}
  .bd{font:14px -apple-system,system-ui,sans-serif;color:var(--foreground,light-dark(#1f2937,#e5e7eb));padding:14px;max-width:640px}
  .bd .mut{color:var(--muted-foreground,light-dark(#6b7280,#9ca3af))}
  .bd .card{padding:9px 11px;margin-bottom:6px;border-radius:8px;background:var(--card,light-dark(#f9fafb,#1f2937));border:1px solid var(--border,light-dark(#e5e7eb,#374151));border-left-width:3px}
  .bd .sub{margin-top:2px;font-size:13px;color:var(--muted-foreground,light-dark(#4b5563,#9ca3af))}
  .bd button{padding:5px 11px;border-radius:999px;cursor:pointer;font-size:13px;background:transparent;border:1px solid currentColor}
  .bd button.on{color:var(--background,light-dark(#fff,#111827)) !important}
  .bd summary{cursor:pointer;padding:6px 2px;font-weight:600}
  .bd summary span{font-weight:400;font-size:13px}
  .bd .it{margin:0 0 3px 6px;padding:3px 8px;border-left:3px solid;font-size:13px}
  .bd .it summary{padding:0;font-weight:400;list-style:none}
  .bd .it summary::-webkit-details-marker{display:none}
  .bd .it>:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .bd .it[open]>summary{white-space:normal}
  .bd .card{cursor:pointer}
  .bd .note{margin-top:8px;display:flex;gap:6px;align-items:flex-end;cursor:auto}
  .bd .note .tw{flex:1;min-width:0;overflow:hidden}
  /* 16px keeps iOS from zooming in on focus; the scale shows it at the cards' 13px. */
  .bd .note textarea{display:block;width:123.077%;transform:scale(.8125);transform-origin:0 0;box-sizing:border-box;padding:6px 10px;border-radius:10px;font:16px/1.35 -apple-system,system-ui,sans-serif;color:inherit;background:var(--background,light-dark(#fff,#111827));border:1px solid var(--border,light-dark(#e5e7eb,#374151));resize:none;overflow:hidden}
  .bd .note .go{flex:none;width:22px;height:22px;margin-bottom:3px;padding:0;border:none;border-radius:0;display:flex;align-items:center;justify-content:center;background:none;color:var(--foreground,light-dark(#1f2937,#e5e7eb))}
  .bd .note .go:disabled{color:var(--muted-foreground,light-dark(#6b7280,#9ca3af));opacity:.5;cursor:default}
  .bd .rec,.bd .unv{margin-top:3px}
  .bd .unv{color:light-dark(#b45309,#fbbf24)}
  .bd .unv.none{margin-top:1px;font-size:11px;color:var(--muted-foreground,light-dark(#6b7280,#9ca3af))}
  .bd .head{display:flex;align-items:flex-start;gap:4px}
  .bd .head>:first-child{flex:1;min-width:0}
  .bd .opts{display:flex;flex:none;margin:-6px -8px -4px 0}
  .bd .opts button{width:32px;height:30px;padding:0;display:flex;align-items:center;justify-content:center;border:none;border-radius:8px;background:none;color:var(--muted-foreground,light-dark(#9ca3af,#6b7280))}
  .bd .opts button.picked{color:var(--foreground,light-dark(#1f2937,#e5e7eb));background:var(--border,light-dark(#e5e7eb,#374151))}
  .bd .legend{margin-top:6px;font-size:10px;opacity:.7;justify-content:flex-end;gap:8px}
  .bd .legend span{display:inline-flex;align-items:center;gap:1px}
  .bd .legend svg{width:10px;height:10px}
  .bd .live{margin-top:2px;font-size:12px;color:var(--muted-foreground,light-dark(#6b7280,#9ca3af))}
  .bd .live.late{color:light-dark(#dc2626,#f87171)}
  .bd .unseen{display:flex;align-items:center;gap:6px;margin-bottom:4px;padding:2px 0 2px 10px;font-size:13px}
  .bd .unseen .txt{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .bd .unseen button{flex:none;width:30px;height:28px;padding:0;border:none;background:none;display:flex;align-items:center;justify-content:center;color:var(--muted-foreground,light-dark(#9ca3af,#6b7280))}
  /* A folded card: its title in two lines at most, its status and recommendation in one; what is not verified shows whole. */
  .bd .fold .tt{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  .bd .fold .sub,.bd .fold .rec{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style>
<div class="bd" id="board-root">
  <div style="display:flex;gap:6px;align-items:center;margin-bottom:12px">
    <div id="tabs" style="display:flex;gap:6px;flex-wrap:wrap;flex:1;min-width:0"></div>
    <span class="mut" style="font-size:11px;white-space:nowrap">${escapeHtml(shown)}</span>
  </div>
  <div id="list"></div>
  <div id="send" style="display:none;justify-content:flex-end;align-items:center;gap:8px;margin-top:2px"><span class="mut" style="font-size:12px"></span><button style="font-size:13px;color:var(--foreground,light-dark(#1f2937,#e5e7eb))"></button></div>
  <div id="legend" class="legend mut" style="display:none"></div>
  <div id="note-err" class="mut" style="font-size:12px;margin-top:8px" hidden>批注存不住</div>
  <script>
  (function(){
    var data=${scriptJson(data)};
    var colors=${scriptJson(colors)};
    // Card notes live in this visual's saved state, which the App hands the assistant before the user's next message (and
    // again after a resume or compaction, so each note has an id). Restored when the visual reopens, less the ids the
    // assistant has handled (已收批注 in the board), which it saves away; otherwise saved only on edits.
    var handled=${scriptJson(handled)};
    var batch=Date.now().toString(36)+Math.random().toString(36).slice(2,6),seq=0,notes={};
    var saved=window.openai&&window.openai.widgetState&&window.openai.widgetState.modelContent,done=false;
    (saved&&saved.board_notes||[]).forEach(function(n){if(handled.indexOf(n.id)<0)notes[n.seen?'seen\\n'+n.seen:n.ref||n.tab+'\\n'+n.card]=n;else done=true;});
    // A save the host refuses (no persistence, over 16 KiB) is undone and shown as 批注存不住.
    function save(undo){
      var all=Object.keys(notes).map(function(key){return notes[key];});
      Promise.resolve().then(function(){return window.openai.setWidgetState({modelContent:all.length?{board_notes:all}:null});})
        .then(function(){document.getElementById('note-err').hidden=true;},function(){if(undo)undo();document.getElementById('note-err').hidden=false;});
    }
    if(done)save();
    // 发送 hands the unsent notes to the assistant at once as a follow-up, and only that tap sends; hosts without
    // follow-ups never show it. The saved state stays as the fallback, its notes marked sent once they went out, so a
    // copy arriving with a later message is known for one.
    var replyPrompt=${replyPrompt};
    var sendBar=document.getElementById('send'),sendMsg=sendBar.querySelector('span'),sendBtn=sendBar.querySelector('button');
    var canSend=!!(window.openai&&typeof window.openai.sendFollowUpMessage==='function');
    function unsent(){return Object.keys(notes).map(function(key){return notes[key];}).filter(function(n){return !n.sent;});}
    function bar(){
      var n=unsent().length;
      sendBar.style.display=canSend&&(n||sendMsg.textContent)?'flex':'none';
      sendBtn.hidden=!n;sendBtn.textContent='发送 '+n+' 条';
    }
    sendBtn.onclick=function(e){
      e.stopPropagation();
      // The host sends only within the tap's user activation, silently otherwise; without one, nothing is marked sent.
      if(!(navigator.userActivation&&navigator.userActivation.isActive)){sendMsg.textContent='没发出去，再点一次';return bar();}
      // An open note box counts as confirmed, as Enter would.
      var open=list.querySelector('.note');if(open)open.commit();
      var batch=unsent();
      if(!batch.length)return bar();
      window.openai.sendFollowUpMessage({prompt:replyPrompt(batch),title:'提交看板回复',context:{board_notes:batch}});
      batch.forEach(function(n){n.sent=true;});
      save();sendMsg.textContent='已发送 '+batch.length+' 条';bar();
    };
    // The three answers of a decision card, drawn as marks: ✓ agree, ✗ disagree, ? tell me more.
    var ANSWERS=${scriptJson(ANSWERS)};
    var PATHS={'同意建议':'M3 8.5 6.5 12 13 4.5','不同意':'M4 4l8 8M12 4l-8 8','再讲讲':'M5.5 6a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5V11M8 13.5v.01'};
    function icon(a){return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="'+PATHS[a]+'"/></svg>';}
    var legend=document.getElementById('legend');
    legend.innerHTML=ANSWERS.map(function(a){return '<span>'+icon(a)+a+'</span>';}).join('');
    // Messages that may have gone unseen, under their own tab (none while there are none), each with a ✓ that says it was
    // seen; that goes out as a note like the others.
    var unseen=${scriptJson(unseen)},UNSEEN='没看到',UNSEEN_COLOR='light-dark(#6b7280,#9ca3af)';
    function openUnseen(){return unseen.filter(function(u){return !notes['seen\\n'+u[0]];});}
    function seenRows(){
      openUnseen().forEach(function(u){
        var row=document.createElement('div'),t=document.createElement('span'),b=document.createElement('button');
        row.className='unseen';
        t.className='txt';t.textContent=u[2];row.appendChild(t);
        var w=document.createElement('span');w.className='mut';w.textContent=u[1];row.appendChild(w);
        b.innerHTML=icon('同意建议');b.title='看到了';b.setAttribute('aria-label','看到了');row.appendChild(b);
        b.onclick=function(e){
          e.stopPropagation();
          var key='seen\\n'+u[0];
          notes[key]={id:batch+'-'+(++seq),tab:UNSEEN,card:u[2],text:'',seen:u[0]};
          sendMsg.textContent='';draw();bar();save(function(){delete notes[key];draw();bar();});
        };
        list.appendChild(row);
      });
    }
    var tabs=document.getElementById('tabs'),list=document.getElementById('list'),cur=${scriptJson(defaultTab(data))};
    function draw(){
      tabs.innerHTML='';
      Object.keys(data).forEach(function(k){
        var b=document.createElement('button');
        b.textContent=k==='历史'?k:k+' '+data[k].length;
        b.style.color=colors[k];
        if(k===cur){b.className='on';b.style.background=colors[k];b.style.borderColor=colors[k];}
        b.onclick=function(){cur=k;draw();};
        tabs.appendChild(b);
      });
      var n=openUnseen().length;
      if(n){
        var u=document.createElement('button');u.textContent=UNSEEN+' '+n;u.style.color=UNSEEN_COLOR;
        if(cur===UNSEEN){u.className='on';u.style.background=UNSEEN_COLOR;u.style.borderColor=UNSEEN_COLOR;}
        u.onclick=function(){cur=UNSEEN;draw();};
        tabs.appendChild(u);
      }else if(cur===UNSEEN){cur=${scriptJson(defaultTab(data))};return draw();}
      list.innerHTML='';
      if(cur===UNSEEN){legend.style.display='none';return seenRows();}
      // A small faint legend of the marks at the bottom right, under 发送, while decision cards show.
      legend.style.display=cur!=='历史'&&data[cur].some(function(r){return r[2];})?'flex':'none';
      if(cur!=='历史'){
        data[cur].forEach(function(r){list.appendChild(card(r,cur));});return;
      }
      // One collapsed line per day, then one per item that opens to its status; days past the first 7 wait behind 更多.
      var dets=data[cur].map(function(d,i){
        var det=document.createElement('details');det.hidden=i>=7;
        var s=document.createElement('summary');s.textContent=d[0]+' ';
        var n=document.createElement('span');n.className='mut';n.textContent=d[1].length+' 件';
        s.appendChild(n);det.appendChild(s);
        d[1].forEach(function(r){
          var it=document.createElement(r[1]?'details':'div');it.className='it';it.style.borderLeftColor=colors['今天做完'];
          var t=document.createElement(r[1]?'summary':'div');t.textContent=r[0];it.appendChild(t);
          if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];it.appendChild(s);}
          det.appendChild(it);
        });
        list.appendChild(det);
        return det;
      });
      if(dets.length>7){
        var more=document.createElement('button');more.textContent='更多 '+(dets.length-7)+' 天';more.className='mut';more.style.marginTop='6px';
        more.onclick=function(){dets.forEach(function(det){det.hidden=false;});more.remove();};
        list.appendChild(more);
      }
    }
    // Keeps a card's note: its text and, on a decision card (r[2] its id), the option picked; a new id per change, none
    // when both are empty. A refused save restores the note before.
    function put(key,r,k,patch,mark){
      var prev=notes[key],n={id:batch+'-'+(++seq),tab:k,card:r[0],text:prev?prev.text:''};
      if(r[2]){n.ref=r[2];n.choice=prev&&prev.choice||'';}
      for(var f in patch)n[f]=patch[f];
      if(n.text||n.choice)notes[key]=n;else delete notes[key];
      sendMsg.textContent='';mark();bar();save(function(){if(prev)notes[key]=prev;else delete notes[key];mark();bar();});
    }
    function card(r,k){
      var key=r[2]||k+'\\n'+r[0];
      // Folded until tapped open, which shows it whole.
      var d=document.createElement('div');d.className='card fold';d.style.borderLeftColor=colors[k];
      var t=document.createElement('div');t.className='tt';t.style.fontWeight='600';t.textContent=r[0];
      var opts=[];
      if(r[2]){
        // The answers sit as three light marks at the right of the title, named on hover or long press; the content
        // leads below: what is not verified (a faint 无, else in the warning tone), then the recommendation.
        var h=document.createElement('div');h.className='head';h.appendChild(t);d.appendChild(h);
        var o=document.createElement('div');o.className='opts';h.appendChild(o);
        opts=ANSWERS.map(function(a){
          var b=document.createElement('button');b.innerHTML=icon(a);b.title=a;b.setAttribute('aria-label',a);b.dataset.label=a;o.appendChild(b);
          // A tap picks the answer; tapping the picked one again keeps it, so a double tap cannot clear the pick.
          b.onclick=function(e){e.stopPropagation();if(!notes[key]||notes[key].choice!==a)put(key,r,k,{choice:a},mark);};
          return b;
        });
        var u=document.createElement('div');u.className=r[4]==='无'?'unv none':'unv';u.textContent='还没验证：'+r[4];d.appendChild(u);
        var c=document.createElement('div');c.className='rec';c.textContent='建议：'+r[3];d.appendChild(c);
      }else d.appendChild(t);
      if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];d.appendChild(s);}
      if(r[5]){var lv=document.createElement('div');lv.className=r[6]?'live late':'live';lv.textContent=r[5];d.appendChild(lv);}
      var line=document.createElement('div');line.className='sub';d.appendChild(line);
      function mark(){
        line.textContent=notes[key]&&notes[key].text?'✎ '+notes[key].text:'';line.hidden=!line.textContent;
        opts.forEach(function(b){b.className=notes[key]&&notes[key].choice===b.dataset.label?'picked':'';});
      }
      mark();
      // A tap unfolds the card and opens its note box (one at a time), focused with any note selected, except in 已定, where
      // a tap is mostly for reading the card in full; another tap closes and folds it.
      d.onclick=function(){
        var mine=!!list.querySelector('.note')&&list.querySelector('.note').parentNode===d;
        close();
        if(!mine){
          d.classList.remove('fold');d.appendChild(editor(r,k,key,mark));
          if(k!=='已定'){var ta=d.querySelector('textarea');ta.focus();ta.setSelectionRange(0,ta.value.length);}
        }
      };
      return d;
    }
    // Closing a box without Enter or its ✓ drops what was typed in it.
    function close(){
      var f=list.querySelector('.note');if(!f)return;
      var d=f.parentNode;f.remove();d.classList.add('fold');
    }
    document.getElementById('board-root').addEventListener('click',function(e){if(!e.target.closest('.card'))close();});
    // Enter (Shift+Enter for a new line) or ✓ keeps the text as the card's note; ✓ fades when there is no change to keep.
    function editor(r,k,key,mark){
      var f=document.createElement('div');f.className='note';
      f.onclick=function(e){e.stopPropagation();};
      var ta=document.createElement('textarea');ta.rows=1;ta.maxLength=1000;ta.enterKeyHint='done';
      var was=notes[key]?notes[key].text:'';ta.value=was;
      var ok=document.createElement('button');ok.className='go';ok.disabled=true;ok.setAttribute('aria-label','确认');
      ok.innerHTML='<svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 8 6 11.5 12.5 4"/></svg>';
      function commit(){
        var text=ta.value.trim();
        if(text!==was)put(key,r,k,{text:text},mark);
        close();
      }
      ok.onclick=commit;f.commit=commit;
      var shift=false;
      ta.onkeydown=function(e){
        shift=e.key==='Enter'&&e.shiftKey;
        if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();commit();}
      };
      // Some phone keyboards report their Enter only as the line break it inserts.
      ta.addEventListener('beforeinput',function(e){
        if((e.inputType==='insertLineBreak'||e.inputType==='insertParagraph')&&!shift&&!e.isComposing){e.preventDefault();commit();}
        shift=false;
      });
      // One line high, growing with what is typed.
      var w=document.createElement('div');w.className='tw';w.appendChild(ta);
      function grow(){ta.style.height='auto';ta.style.height=ta.scrollHeight+2+'px';w.style.height=ta.offsetHeight*.8125+'px';}
      ta.oninput=function(){grow();ok.disabled=ta.value.trim()===was;};requestAnimationFrame(grow);
      // Once the keyboard is up, bring the box back into view.
      ta.onfocus=function(){setTimeout(function(){f.scrollIntoView({block:'nearest'});},300);};
      f.appendChild(w);f.appendChild(ok);
      return f;
    }
    draw();bar();
  })();
  </script>
</div>
`;
}

// Writes a file (through a link, the file it points to) whole or not at all: to a new private sibling first, given the file's mode (a new one gets 0644, as
// the other Org files) once written, then renamed over it; the sibling goes if anything fails.
async function save(file, text) {
  file = await realpath(file).catch(e => { if (e.code === 'ENOENT') return file; throw e; });
  const mode = ((await stat(file).catch(() => null))?.mode ?? 0o644) & 0o777, temp = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await chmod(temp, mode);
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}

// One board.mjs at a time per file, from reading it to writing it back: a lock directory in the temporary directory
// holding its owner's pid. A lock whose owner has died is taken over; a run removes only its own. Accepted: two runs
// finding the same dead lock at once can both take it; closing that needs an OS file lock, which Node lacks natively.
export async function lock(file) {
  const dir = join(tmpdir(), `board-${createHash('sha256').update(file).digest('hex').slice(0, 16)}.lock`), own = join(dir, 'pid');
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  for (let tries = 0; ; tries++) {
    try {
      await mkdir(dir);
      await writeFile(own, String(process.pid));
      return async () => { if (await readFile(own, 'utf8').catch(() => '') === String(process.pid)) await rm(dir, { recursive: true, force: true }); };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(await readFile(own, 'utf8').catch(() => ''));
      // No pid yet is a run between its two steps, unless that has lasted 30 seconds.
      const old = Date.now() - ((await stat(dir).catch(() => null))?.mtimeMs ?? Date.now()) > 30000;
      if (pid ? !alive(pid) : old) { await rm(dir, { recursive: true, force: true }); continue; }
      if (tries >= 200) throw new Error(`${file} is in use by another board.mjs (pid ${pid || '?'}); try again`);
      await new Promise(done => setTimeout(done, 50));
    }
  }
}

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: 'string', default: FILE },
      out: { type: 'string' },
      title: { type: 'string' }, recommend: { type: 'string' }, unverified: { type: 'string' }, status: { type: 'string' },
      note: { type: 'string' }, tag: { type: 'string', multiple: true }, due: { type: 'string' }, to: { type: 'string' },
      option: { type: 'string' }, text: { type: 'string' }, agent: { type: 'string' }, on: { type: 'string' },
      queued: { type: 'boolean' }, msg: { type: 'string' },
    },
  });
  // How many words each command takes after its name, as [least, most].
  const SHAPES = { '': [0, 0], ask: [0, 0], answer: [1, 1], withdraw: [1, 1], list: [0, 0], rollover: [0, 0], handled: [1, Infinity], seen: [1, Infinity],
    'card add': [1, 1], 'card set': [1, 1], 'card done': [1, 1], 'card ack': [1, 1], 'card list': [0, 0],
    'agent sent': [1, 2], 'agent result': [1, 2], 'agent ack': [1, 2], 'agent missing': [1, Infinity], 'unseen add': [0, 0] };
  const grouped = ['card', 'agent', 'unseen'].includes(command), name = grouped ? `${command} ${args[0] ?? ''}` : command ?? '';
  const [least, most] = SHAPES[name] ?? [1, 0], count = args.length - (grouped ? 1 : 0);
  if (count < least || count > most || (command === 'ask' && values.option)) {
    throw new Error('usage: board.mjs [--out <file>]\n'
      + '  | ask --title … --recommend … --unverified … [--note …] [--tag …] | ask --on <card id> --recommend … --unverified … [--title …]\n'
      + '  | answer <id> [--option 同意建议|不同意|再讲讲] [--text …] | withdraw <id> | list\n'
      + '  | card add Doing|Queued|Later --title … [--status …] [--note …] [--tag …] [--due YYYY-MM-DD] [--agent <id or name>]\n'
      + '  | card set <card id> [--status …] [--note …] [--due …] [--to Doing|Queued|Later] [--agent <id or name>] | card done <card id> [--status …] | card ack <card id> | card list\n'
      + '  | seen <message id>… | handled <note id>… | rollover\n'
      + '  | (used by board-hooks) agent sent|result|ack <agent id> [<name>] [--queued] | agent missing <agent id>[:<name>]… | unseen add --msg <message id> --text …\n'
      + 'ask only for what the user can answer now and work cannot go on without; what waits on another result goes under Doing.');
  }
  // The real file, so that a link to it shares its lock and archive.
  values.file = await realpath(values.file);
  const release = await lock(values.file);
  try {
    await act(values, command, args);
  } finally {
    await release();
  }
}

async function act(values, command, args) {
  const [verb, id] = args;
  const read = await readFile(values.file, 'utf8'), archiveFile = archivePath(values.file, read);
  const kept = await readFile(archiveFile, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  // Every command archives first what finished before today, so no one has to remember to; nothing to do writes nothing.
  // The archive is written first: a failure leaves the cards in relay.org rather than nowhere.
  // A card already in the archive (an earlier run that died between the two writes) is not added again.
  const rolled = rollover(read), count = rolled.entries.length, have = new Set(parseOrg(kept, 0).cards.map(c => c.props.CARD).filter(Boolean));
  const fresh = rolled.entries.filter(e => !e.id || !have.has(e.id)).map(e => e.text).join('\n');
  const archive = fresh ? (kept ? kept.replace(/\n*$/, '\n\n') : `#    -*- mode: org -*-\n\n\nArchived entries from file ${values.file}\n\n\n`) + fresh : kept;
  if (fresh) await save(archiveFile, archive);
  if (rolled.org !== read) await save(values.file, rolled.org);
  if (count && command !== 'rollover') console.error(`${count} archived`);
  const org = rolled.org;
  const write = text => save(values.file, text);
  const tag = values.tag ?? [];
  if (command === 'list') return console.log(listPending(org));
  if (command === 'ask') {
    const added = ask(org, archive, { ...values, tag });
    await write(added.org);
    console.log(added.id);
    if (added.similar.length) console.log(`Like-titled cards, decided or pending; do not ask again what is decided:\n${added.similar.map(l => '  ' + l).join('\n')}`);
    return;
  }
  if (command === 'answer') {
    await write(answer(org, args[0], { option: values.option, text: values.text }));
    return console.log(`${args[0]} is DONE`);
  }
  if (command === 'withdraw') {
    await write(withdraw(org, args[0]));
    return console.log(`${args[0]} is CXLD`);
  }
  if (command === 'card') {
    if (verb === 'list') return console.log(listCards(org));
    if (verb === 'add') {
      const added = addCard(org, archive, id, { ...values, tag });
      await write(added.org);
      return console.log(added.id);
    }
    if (verb === 'ack') {
      await write(ackCard(org, id));
      return console.log(`${id} changed`);
    }
    await write(setCard(org, id, { status: values.status, note: values.note, due: values.due, to: values.to, agent: values.agent, done: verb === 'done' }));
    return console.log(verb === 'done' ? `${id} is in Done` : `${id} changed`);
  }
  if (command === 'agent') {
    if (verb === 'missing') return console.log(missingCards(org, args.slice(1)).join('\n'));
    // Prints the card it found, if any: a helper without one keeps its event until it has one.
    const next = agentEvent(org, verb, id, args[2] ?? '', { queued: values.queued });
    if (next !== org) await write(next);
    return console.log(agentCard(org, id, args[2] ?? ''));
  }
  if (command === 'unseen') {
    await write(addUnseen(org, values.msg, values.text));
    return;
  }
  if (command === 'seen') {
    await write(markSeen(org, args));
    return console.log(`${args.length} marked seen`);
  }
  if (command === 'handled') {
    await write(markHandled(org, args));
    return console.log(`${args.length} marked handled`);
  }
  if (command === 'rollover') return console.log(`${count} archived to ${archiveFile}`);
  const html = renderBoard(org, archive);

  const out = values.out ? resolve(values.out) : join(await mkdtemp(join(tmpdir(), 'board-')), 'board.html');
  await writeFile(out, html);
  console.log(out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  // After the move to the kanban plugin, relay.org is gone: say so rather than start a new one.
  main().catch(e => {
    console.error(e.code === 'ENOENT' && existsSync(join(dirname(FILE), 'kanban.org')) ? '`relay.org` has moved to `kanban.org`; the kanban plugin takes over once the session restarts.' : e.message);
    process.exit(1);
  });
}
