#!/usr/bin/env node
// Keeps the user's kanban, the Org file ~/Documents/Org/kanban.org (archived to archive/kanban.org_archive): the work
// handed to the assistant and the questions it waits on the user for. The user edits it in Emacs too, so every write
// rereads the file, changes only its card, and leaves the rest as it is. Without a command it renders the board as an
// HTML fragment and prints the path of the file it wrote.
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const FILE = join(homedir(), 'Documents/Org/kanban.org');
export const PROJECTS = join(homedir(), 'Documents/Org/projects.org');
export const TODO_LINE = '#+TODO: HOLD(h!) TODO(t!) WAIT(w!) NEXT(n!) | DONE(d!) CXLD(c!)';
// The card states, as the file's #+TODO line defines them: HOLD set aside, TODO queued, WAIT with the assistant, NEXT
// waiting on the user, DONE and CXLD closed.
export const KEYWORDS = ['HOLD', 'TODO', 'WAIT', 'NEXT', 'DONE', 'CXLD'];
const OPEN = ['HOLD', 'TODO', 'WAIT', ''];
// The order of cards within a project.
const RANK = { NEXT: 0, WAIT: 1, TODO: 2, '': 2, HOLD: 3, DONE: 4, CXLD: 4 };
const PLANNING = /^\s*(CLOSED|SCHEDULED|DEADLINE):/;
// Latest archive days embedded in the picture, keeping it well under visualize's 5 MB.
const HISTORY_DAYS = 30;
// Every question has the same three answers.
export const ANSWERS = ['同意建议', '不同意', '再讲讲'];

/**
 * Parses an Org file: `{ keywords, cards }`, the `#+KEY:` values before the first heading and, per heading below
 * level `top` (1 in kanban.org, whose level-1 headings are its projects; 0 in the archive), `{ level, keyword, title,
 * tags, closed, scheduled, props, log, body, section, start, end }`: `closed` and `scheduled` the insides of those
 * timestamps, `log` the LOGBOOK's lines, `section` the level-1 heading above it, and `start`–`end` its subtree's
 * lines. A card's body is its text before any deeper heading.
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
      cur = level > top ? { level, keyword, title, tags: (h[3] ?? '').split(':').filter(Boolean), closed: '', scheduled: '', props: {}, log: [], body: '', section, start: i, end: null } : null;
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
      } else cur.log.push(line);
      return;
    }
    // Org reads a property drawer only right after the heading or its planning line.
    const d = /^\s*:(PROPERTIES|LOGBOOK):\s*$/i.exec(line);
    if (d && (d[1].toUpperCase() === 'LOGBOOK' || i === cur.start + 1 || (i === cur.start + 2 && cur.planning))) drawer = d[1].toUpperCase();
    else if (i === cur.start + 1 && PLANNING.test(line)) {
      cur.planning = true;
      cur.closed = /CLOSED:\s*\[([^\]]+)\]/.exec(line)?.[1] ?? '';
      cur.scheduled = /SCHEDULED:\s*<([^>]+)>/.exec(line)?.[1] ?? '';
    }
    else cur.body = (cur.body + '\n' + line).trim();
  });
  for (const c of cards) if (c.end === null) c.end = lines.length;
  return { keywords, cards };
}

/** A project heading's name and id: `[[id:<id>][<name>]]`, or just its text. */
export const projectOf = title => {
  const m = /^\[\[id:([^\]]+)\]\[([^\]]+)\]\]$/.exec(title);
  return m ? { id: m[1], name: m[2] } : { id: '', name: title };
};

/** A card's state changes, newest first: `{ to, from, ts, note }`, `note` the lines of its note. */
export function logOf(card) {
  const out = [];
  for (const line of card.log) {
    const m = /^\s*- State "(\w+)"\s+from(?:\s+"(\w*)")?\s+\[([^\]]+)\]/.exec(line);
    if (m) out.push({ to: m[1], from: m[2] ?? '', ts: m[3], note: [] });
    else if (out.length && /^\s{2,}\S/.test(line)) out.at(-1).note.push(line.trim());
  }
  return out;
}

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** An Org timestamp's inside, `2026-12-28 Mon 17:40`, or without the time. */
export const orgStamp = (d, time = true) => `${ymd(d)} ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]}${time ? ` ${pad(d.getHours())}:${pad(d.getMinutes())}` : ''}`;
/** The Date of an Org timestamp, with or without its brackets. */
export function orgDate(ts) {
  const [, y, m, d, h = 0, min = 0] = /(\d{4})-(\d{2})-(\d{2})(?:\s+[^\s\d\]>]+)?(?:\s+(\d{1,2}):(\d{2}))?/.exec(ts);
  return new Date(y, m - 1, d, h, min);
}

// One line of Org text: whitespace collapsed, and a body line kept from reading as a heading.
const one = v => v.replace(/\s+/g, ' ').trim();
// A property line, aligned as Org writes them.
const prop = (k, v) => `${`:${k}:`.padEnd(10)} ${one(v)}`;
/** The lines of a new heading at `level`. */
export function cardLines({ level = 2, keyword = '', title, closed = '', scheduled = '', props = {}, log = [], body = '' }) {
  const planning = [closed && `CLOSED: [${closed}]`, scheduled && `SCHEDULED: <${scheduled}>`].filter(Boolean).join(' ');
  return [
    `${'*'.repeat(level)} ${keyword ? keyword + ' ' : ''}${one(title)}`,
    ...(planning ? [planning] : []),
    ':PROPERTIES:', ...Object.entries(props).filter(([, v]) => v).map(([k, v]) => prop(k, v)), ':END:',
    ...(log.length ? [':LOGBOOK:', ...log, ':END:'] : []),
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
// The line after that drawer (or after the heading and its planning line when it has none).
const afterDrawer = own => drawerAt(own) < 0 ? (PLANNING.test(own[1] ?? '') ? 2 : 1) : own.findIndex((l, j) => j > drawerAt(own) && /^\s*:END:\s*$/i.test(l)) + 1;
// Sets a property in that drawer, replacing its value or adding it (and the drawer when it has none).
function setProp(own, key, value) {
  const at = drawerAt(own);
  if (at < 0) return own.splice(PLANNING.test(own[1] ?? '') ? 2 : 1, 0, ':PROPERTIES:', prop(key, value), ':END:');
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
// Sets or clears one entry of the heading's planning line (CLOSED, DEADLINE, SCHEDULED, in Org's order), adding the
// line or dropping it when it ends empty.
function setPlanning(own, key, value) {
  const has = PLANNING.test(own[1] ?? ''), parts = {};
  if (has) for (const m of own[1].matchAll(/(CLOSED|DEADLINE|SCHEDULED):\s*([[<][^\]>]*[\]>])/g)) parts[m[1]] = m[2];
  if (value) parts[key] = value; else delete parts[key];
  const line = ['CLOSED', 'DEADLINE', 'SCHEDULED'].filter(k => parts[k]).map(k => `${k}: ${parts[k]}`).join(' ');
  if (has) line ? own[1] = line : own.splice(1, 1);
  else if (line) own.splice(1, 0, line);
}
/**
 * A state change's LOGBOOK lines, as Org writes them, with its note's lines indented under it; a note line that would
 * close or open a drawer gets Org's comma escape.
 */
export const stateLines = (to, from, ts, note = []) => [`- State ${`"${to}"`.padEnd(12)} from ${from ? `"${from}"`.padEnd(12) : ' '.repeat(12)} [${ts}]${note.length ? ' \\\\' : ''}`,
  ...note.flatMap(n => n.split('\n')).map(l => l.trim()).filter(Boolean).map(l => '  ' + l.replace(/^(?=:[\w-]+:\s*$)/, ','))];
// Puts a state change first in the heading's LOGBOOK.
function logState(own, to, from, ts, note = []) {
  const entry = stateLines(to, from, ts, note), at = afterDrawer(own);
  if (/^\s*:LOGBOOK:\s*$/i.test(own[at] ?? '')) own.splice(at + 1, 0, ...entry);
  else own.splice(at, 0, ':LOGBOOK:', ...entry, ':END:');
}
// Moves the card whose lines are `own` from state `from` to `to`: the keyword, the LOGBOOK, and CLOSED (set when it
// closes, dropped when it opens again).
function changeState(own, from, to, ts, note = []) {
  if (from === to && !note.length) return;
  own[0] = own[0].replace(/^(\*+)\s+(?:(?:HOLD|TODO|WAIT|NEXT|DONE|CXLD)\s+)?/, `$1 ${to} `);
  logState(own, to, from, ts, note);
  setPlanning(own, 'CLOSED', to === 'DONE' || to === 'CXLD' ? `[${ts}]` : '');
}

// The level-1 headings: each with its line range and its project's name and id.
function sections(lines) {
  const out = [];
  lines.forEach((l, i) => {
    const h = /^\*\s+(.*?)(?:\s+:(?:[^\s:]+:)+)?\s*$/.exec(l);
    if (!h) return;
    if (out.length) out.at(-1).end = i;
    out.push({ title: h[1], ...projectOf(h[1]), start: i, end: lines.length });
  });
  return out;
}
// Where a card in state `state` goes in a section: before the first card of a later state, else after the last card.
function slot(lines, sec, state) {
  for (let i = sec.start + 1; i < sec.end; i++) {
    const h = /^\*\*\s+(?:(HOLD|TODO|WAIT|NEXT|DONE|CXLD)\s+)?/.exec(lines[i]);
    if (h && RANK[h[1] ?? ''] > RANK[state]) return i;
  }
  let end = sec.end;
  while (end > sec.start + 1 && !lines[end - 1].trim()) end--;
  return end;
}
// The section named `name` (a project's name, Others, or Unseen), added before Others and Unseen (or at the end for
// those two) when missing.
function section(lines, name, title = name) {
  let found = sections(lines).find(s => s.name === name);
  if (found) return found;
  const tail = sections(lines).find(s => s.title === (name === 'Unseen' ? '\0' : name === 'Others' ? 'Unseen' : 'Others'))
    ?? sections(lines).find(s => s.title === 'Unseen');
  const at = tail ? tail.start : lines.at(-1) === '' ? lines.length - 1 : lines.length;
  lines.splice(at, 0, `* ${title}`);
  return sections(lines).find(s => s.name === name);
}
// Puts a card's lines into its section, in its state's place.
const place = (lines, name, own, state) => lines.splice(slot(lines, section(lines, name), state), 0, ...own);

/**
 * Finds the project named `name` in projects.org: `{ id, projects }`, its `:ID:` (an uppercase UUID, added to its
 * heading when missing, as org-node writes them) and the new projects.org text, or undefined when no heading has that
 * name. Its title stays as it is.
 */
export function projectIn(projects, name) {
  const lines = projects.split('\n');
  const i = lines.findIndex(l => {
    const h = /^\*+\s+(?:(?:NEXT|TODO|HOLD|DONE|CXLD)\s+)?(.*?)(?:\s+:(?:[^\s:]+:)+)?\s*$/.exec(l);
    return h && h[1] === name;
  });
  if (i < 0) return undefined;
  let end = i + 1;
  while (end < lines.length && !/^\*+\s/.test(lines[end])) end++;
  const own = lines.slice(i, end), id = parseOrg(own.join('\n'), 0).cards[0]?.props.ID;
  if (id) return { id, projects };
  const fresh = randomUUID().toUpperCase();
  setProp(own, 'ID', fresh);
  lines.splice(i, end - i, ...own);
  return { id: fresh, projects: lines.join('\n') };
}

/**
 * The section a new card goes in: `{ name, title, projects? }`. Others when no project is given; a project the kanban
 * already has; or one from projects.org, given a heading here that links to it (and projects.org a new :ID: when it
 * had none).
 */
function projectFor(lines, project, projects) {
  if (!project || project === 'Others') return { name: 'Others', title: 'Others' };
  if (sections(lines).some(s => s.name === project)) return { name: project, title: project };
  const found = projectIn(projects ?? '', project);
  if (!found) throw new Error(`No project named ${project} in \`projects.org\`. Use \`--project Others\` or a project heading's exact text.`);
  return { name: project, title: `[[id:${found.id}][${project}]]`, projects: found.projects === projects ? undefined : found.projects };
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

/** The next card id of the day: C, the date, a number. */
export function nextId(text, now) {
  const prefix = `C${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-`;
  const taken = [...text.matchAll(new RegExp(prefix + '(\\d+)', 'g'))].map(m => Number(m[1]));
  return prefix + (Math.max(0, ...taken) + 1);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// A day as SCHEDULED holds it, active so it reaches the agenda on that day.
const day = d => {
  if (!DATE.test(d) || ymd(orgDate(d)) !== d) throw new Error('`--scheduled` takes a date as `YYYY-MM-DD`.');
  return `<${orgStamp(orgDate(d), false)}>`;
};
const titleCheck = title => {
  if (!title?.trim()) throw new Error('`--title` is required for `card add`.');
  // Org would read a leading keyword as the card's state.
  if (KEYWORDS.includes(title.trim().split(/\s/)[0])) throw new Error(`\`--title\` cannot start with ${KEYWORDS.slice(0, -1).map(k => `\`${k}\``).join(', ')}, or \`${KEYWORDS.at(-1)}\`.`);
  // Nor end in what it would read as tags.
  if (/(?:^|\s):(?:[^\s:]+:)+$/.test(title.trim())) throw new Error('`--title` cannot end in `:word:`, which Org reads as tags.');
};
const QUEUES = ['WAIT', 'TODO', 'HOLD'];
const cardsOf = org => parseOrg(org).cards.filter(c => c.section !== 'Unseen');
const byId = (org, id) => cardsOf(org).find(c => c.props.ID === id);

/**
 * Adds a card in state WAIT, TODO, or HOLD and returns `{ org, id, projects? }`: the new file, the card's id, and
 * projects.org when the project heading there got an :ID:.
 */
export function addCard(org, archive, state, { title, project, progress = '', note = '', agent = '', scheduled = '' }, now = new Date(), projects = '') {
  if (!QUEUES.includes(state)) throw new Error('`card add` takes `WAIT`, `TODO`, or `HOLD`.');
  titleCheck(title);
  const lines = org.split('\n'), where = projectFor(lines, project, projects), id = nextId(org + archive, now);
  const own = cardLines({ keyword: state, title, scheduled: scheduled && day(scheduled).slice(1, -1), props: { ID: id, PROGRESS: progress, AGENT: agent }, body: note });
  logState(own, state, '', orgStamp(now));
  section(lines, where.name, where.title);
  place(lines, where.name, own, state);
  touch(lines, now);
  return { org: lines.join('\n'), id, projects: where.projects };
}

/**
 * Changes open card `id`: its progress, note (the body text before any deeper heading), scheduled day (`none` clears
 * it), state (WAIT, TODO, HOLD; `done` and `cancel` close it), helper, and project. Any change ends a result's wait.
 */
export function setCard(org, id, { title, progress, note, scheduled, state, agent, project, done = false, cancel = false }, now = new Date(), projects = '') {
  const card = byId(org, id);
  if (!card || ['DONE', 'CXLD'].includes(card.keyword)) throw new Error(`No open card: ${id}. Use \`card list\` for the open cards.`);
  if (state !== undefined && !QUEUES.includes(state)) throw new Error('`--state` takes `WAIT`, `TODO`, or `HOLD`.');
  if (card.keyword === 'NEXT' && (state !== undefined || done || cancel)) throw new Error(`${id} has a pending question. Use \`answer\` or \`withdraw\` first.`);
  if (title !== undefined) {
    if (!title.trim()) throw new Error('`--title` cannot be empty.');
    titleCheck(title);
  }
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start), ts = orgStamp(now);
  // A new title keeps the state, a priority set in Emacs ([#A]), and the tags; a question's ASK stays as it is.
  const priority = /^\[#[A-Z0-9]+\]/.exec(card.title)?.[0];
  if (title !== undefined) own[0] = `${'*'.repeat(card.level)} ${card.keyword ? card.keyword + ' ' : ''}${priority ? priority + ' ' : ''}${one(title)}${card.tags.length ? ` :${card.tags.join(':')}:` : ''}`;
  delProp(own, 'RETURNED');
  if (progress !== undefined) setProp(own, 'PROGRESS', progress);
  if (agent !== undefined) setProp(own, 'AGENT', agent);
  if (scheduled !== undefined) setPlanning(own, 'SCHEDULED', scheduled === 'none' ? '' : day(scheduled));
  const to = done ? 'DONE' : cancel ? 'CXLD' : state ?? card.keyword;
  if (to !== card.keyword) changeState(own, card.keyword, to, ts);
  if (note !== undefined) {
    let from = afterDrawer(own);
    while (/^\s*:LOGBOOK:\s*$/i.test(own[from] ?? '')) from = own.findIndex((l, j) => j > from && /^\s*:END:\s*$/i.test(l)) + 1;
    let stop = from;
    while (stop < own.length && !/^\*+\s/.test(own[stop])) stop++;
    own.splice(from, stop - from, ...(note.trim() ? [one(note).replace(/^\*/, ' *')] : []));
  }
  const where = project === undefined ? { name: projectOf(card.section).name } : projectFor(lines, project, projects);
  if (where.title) section(lines, where.name, where.title);
  if (to === card.keyword && project === undefined) lines.splice(card.start, 0, ...own);
  else place(lines, where.name, own, to);
  touch(lines, now);
  return { org: lines.join('\n'), projects: where.projects };
}

// A question's version, so that an answer to an older version of it does not count.
export const versionOf = card => createHash('sha256').update([card.props.ASK, card.props.RECOMMEND, card.props.UNVERIFIED].join('\n')).digest('hex').slice(0, 8);
const ASKED = ['ASK', 'RECOMMEND', 'UNVERIFIED'];
// The state a question came from: the one before its card turned NEXT, else TODO.
const before = card => logOf(card).find(e => e.to === 'NEXT')?.from || 'TODO';

/**
 * Asks the user about open card `on` (it turns NEXT, with what to decide, the recommendation, and what is not verified)
 * or about a new card (`title`, `project`). Returns `{ org, id, similar, projects? }`, `similar` the questions with a
 * like text already decided (in the file or the archive) or pending, as text lines.
 */
export function ask(org, archive, { on, title, project, ask: question, recommend, unverified, note = '', agent = '' }, now = new Date(), projects = '') {
  const missing = [...(on ? [] : [['--title', title]]), ['--ask', question], ['--recommend', recommend], ['--unverified', unverified]].filter(([, v]) => !v?.trim()).map(([k]) => `\`${k}\``);
  if (missing.length) throw new Error(`${missing.length > 1 ? `${missing.slice(0, -1).join(', ')}${missing.length > 2 ? ',' : ''} and ${missing.at(-1)} are` : `${missing[0]} is`} required for \`ask\`.${missing.includes('`--unverified`') ? ' Use `无` when nothing is unverified.' : ''}`);
  const seen = [...parseOrg(org).cards, ...archivedCards(archive, org)].flatMap(c => [
    ...(c.keyword === 'NEXT' && similar(c.props.ASK ?? '', question) ? [`等你 ${c.props.ID ?? ''} | ${c.props.ASK}`] : []),
    ...logOf(c).filter(e => e.from === 'NEXT' && e.note.some(n => n.startsWith('问：') && similar(n.slice(2), question)))
      .map(e => `${e.ts.slice(0, 10)} 已定 | ${e.note.find(n => n.startsWith('问：')).slice(2)} | ${(e.note.find(n => n.startsWith('定了：')) ?? '').slice(3)}`),
  ]);
  let base = org, id = on, extra;
  if (!on) ({ org: base, id, projects: extra } = addCard(org, archive, 'TODO', { title, project, note, agent }, now, projects));
  const card = byId(base, id);
  if (!card || !QUEUES.includes(card.keyword || 'TODO')) throw new Error(`No open card: ${id}. Use \`card list\` for the open cards.`);
  const lines = base.split('\n'), own = lines.splice(card.start, card.end - card.start);
  delProp(own, 'RETURNED');
  for (const [key, value] of [['ASK', question], ['RECOMMEND', recommend], ['UNVERIFIED', unverified]]) setProp(own, key, value);
  changeState(own, card.keyword || 'TODO', 'NEXT', orgStamp(now));
  place(lines, projectOf(card.section).name, own, 'NEXT');
  touch(lines, now);
  return { org: lines.join('\n'), id, similar: seen, projects: extra };
}

/**
 * Takes the user's answer to the question on card `id`: the question, recommendation, what was not verified, and what
 * was decided go into the LOGBOOK with their words; the question's properties go; the card returns to where it was (or
 * `to`). With `ver`, an answer to an older version of the question is refused.
 */
export function answer(org, id, { option, text = '', ver, to }, now = new Date()) {
  const card = byId(org, id);
  if (card?.keyword !== 'NEXT') throw new Error(`No pending question on ${id}. Use \`list\` for the pending questions.`);
  if (!option && !text.trim()) throw new Error('`--option` or `--text` is required for `answer`.');
  if (option && !ANSWERS.includes(option)) throw new Error(`\`--option\` takes ${ANSWERS.slice(0, -1).map(a => `\`${a}\``).join(', ')}, or \`${ANSWERS.at(-1)}\`.`);
  if (ver && ver !== versionOf(card)) throw new Error(`The question on ${id} changed after the picture went out. Send the board again.`);
  if (to !== undefined && ![...QUEUES, 'DONE'].includes(to)) throw new Error('`--to` takes `WAIT`, `TODO`, `HOLD`, or `DONE`.');
  const p = card.props, decided = [option === '同意建议' ? `同意建议：${p.RECOMMEND}` : option, one(text)].filter(Boolean).join('；');
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start);
  for (const key of ASKED) delProp(own, key);
  const next = to ?? before(card);
  changeState(own, 'NEXT', next, orgStamp(now), [`问：${p.ASK ?? ''}`, `建议：${p.RECOMMEND ?? ''}`, `没验证：${p.UNVERIFIED ?? ''}`, `定了：${decided}`, `原话「${text.trim() || option}」`]);
  place(lines, projectOf(card.section).name, own, next);
  touch(lines, now);
  return lines.join('\n');
}

/** Takes the question off card `id`: it returns to where it was, the question noted in the LOGBOOK. */
export function withdraw(org, id, now = new Date()) {
  const card = byId(org, id);
  if (card?.keyword !== 'NEXT') throw new Error(`No pending question on ${id}. Use \`list\` for the pending questions.`);
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start), next = before(card);
  for (const key of ASKED) delProp(own, key);
  changeState(own, 'NEXT', next, orgStamp(now), [`撤回：${card.props.ASK ?? ''}`]);
  place(lines, projectOf(card.section).name, own, next);
  touch(lines, now);
  return lines.join('\n');
}

/** The pending questions, one line each: id, what to decide, the recommendation. */
export const listPending = org => cardsOf(org).filter(c => c.keyword === 'NEXT')
  .map(c => `${c.props.ID ?? '(no id)'}  ${c.props.ASK ?? c.title}  建议：${c.props.RECOMMEND ?? ''}`).join('\n');

/** The open cards that are not questions, one line each: id, state, project, title, progress. */
export const listCards = org => cardsOf(org).filter(c => OPEN.includes(c.keyword))
  .map(c => `${c.props.ID ?? '(no id)'}  ${c.keyword || 'TODO'}  ${projectOf(c.section).name}  ${c.title}  ${c.props.PROGRESS ?? ''}`).join('\n');

/** Gives each card the user added without an id one. */
export function fillIds(org, archive, now = new Date()) {
  const missing = cardsOf(org).filter(c => c.level === 2 && !c.props.ID);
  if (!missing.length) return org;
  const lines = org.split('\n');
  let known = org + archive;
  for (const c of missing.reverse()) {
    const own = lines.slice(c.start, c.end), id = nextId(known, now);
    known += ` ${id}`;
    setProp(own, 'ID', id);
    lines.splice(c.start, c.end - c.start, ...own);
  }
  return lines.join('\n');
}

// The helper's open card: an open card or a question naming the helper in :AGENT: exactly (its id before its name),
// else by the longest shortened form of its id, else by a longer form of it when that is one helper. A card it works
// on comes before a question on it, whichever way each names it.
const helperCard = (cards, id, name) => {
  const open = cards.filter(c => c.props.AGENT && c.section !== 'Unseen' && [...OPEN, 'NEXT'].includes(c.keyword));
  // Shortened forms of one id of the same length are the same text, so the longest names one helper.
  const shorter = open.filter(c => c.props.AGENT.length >= 6 && id.startsWith(c.props.AGENT)).sort((a, b) => b.props.AGENT.length - a.props.AGENT.length);
  const longer = id.length >= 6 ? open.filter(c => c.props.AGENT.startsWith(id)) : [];
  const found = [
    ...open.filter(c => c.props.AGENT === id), ...(name ? open.filter(c => c.props.AGENT === name) : []),
    ...shorter.filter(c => c.props.AGENT === shorter[0].props.AGENT), ...(new Set(longer.map(c => c.props.AGENT)).size === 1 ? longer : []),
  ];
  return found.find(c => c.keyword !== 'NEXT') ?? found[0];
};

/**
 * What a helper's events do to its card, if it has one: `sent` (work handed to it) makes it WAIT, or TODO while the
 * input waits for a slot, and ends a result's wait; `result` (it handed back) stamps :RETURNED:; `ack` takes that off.
 * A question stays as it is.
 */
export function agentEvent(org, kind, id, name = '', { queued = false } = {}, now = new Date()) {
  const card = helperCard(parseOrg(org).cards, id, name);
  if (!card || card.keyword === 'NEXT') return org;
  const lines = org.split('\n'), own = lines.splice(card.start, card.end - card.start);
  if (kind === 'result') setProp(own, 'RETURNED', `[${orgStamp(now)}]`); else delProp(own, 'RETURNED');
  const to = kind === 'sent' ? (queued ? 'TODO' : 'WAIT') : card.keyword;
  if (to !== card.keyword) {
    changeState(own, card.keyword || 'TODO', to, orgStamp(now));
    place(lines, projectOf(card.section).name, own, to);
  } else lines.splice(card.start, 0, ...own);
  touch(lines, now);
  return lines.join('\n');
}

/** The id of the helper's open card, or '' when it has none. */
export const agentCard = (org, id, name = '') => helperCard(parseOrg(org).cards, id, name)?.props.ID ?? '';

/** The helpers, given as `<id>` or `<id>:<name>`, that have no open card, as given. */
export const missingCards = (org, helpers) => {
  const { cards } = parseOrg(org);
  return helpers.filter(h => { const [id, name = ''] = h.split(':'); return !helperCard(cards, id, name); });
};

/** Ends the result's wait on card `id` (`card ack`: nothing more to do about it). */
export function ackCard(org, id, now = new Date()) {
  const card = byId(org, id);
  if (!card) throw new Error(`No card: ${id}. Use \`card list\` for the cards.`);
  const lines = org.split('\n'), own = lines.slice(card.start, card.end);
  delProp(own, 'RETURNED');
  lines.splice(card.start, card.end - card.start, ...own);
  touch(lines, now);
  return lines.join('\n');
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

/** Whether a message asks the user something: a full-width ？, a ? ending a word, or 吗 or 要不要 anywhere in it. */
export const asks = text => /？|\?(?=\s|$)|吗|要不要/.test(text);
// A message's sentences, line by line, past any directive and list marker each line starts with; an ASCII ? or ! ends one
// only before a space or the line's end, as in asks(), so a link's query does not.
const sentencesOf = text => text.replace(/^(?:\s*:{1,3}[\w-]+(?:\[[^\]\n]*\])?(?:\{[^}\n]*\})?)+/, '').split('\n')
  .map(l => one(l).replace(/^(?:[-*+•·]|\d+[.)])\s+/, '')).filter(Boolean)
  .flatMap(l => l.match(/.*?(?:[。！？]+|[!?](?=\s|$)|\.(?=\s)|$)/gu).map(s => s.trim()).filter(Boolean));
// A text of at most n characters, … the last when cut.
const cut = (text, n) => { const chars = Array.from(text); return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : text; };
/**
 * What the 没看到 list keeps of a message that asks something: `{ title, text }`, its first question sentence (at most
 * 40 characters) and that sentence with the one before it (at most 200); its gist when no one sentence asks.
 */
export function unseenOf(text) {
  const all = sentencesOf(text), at = all.findIndex(asks);
  if (at < 0) return { title: gist(text), text: '' };
  // The question first, then what room is left for the sentence before it, cut from its start.
  const question = cut(all[at], 200), room = 200 - Array.from(question).length, before = at ? Array.from(all[at - 1]) : [];
  const lead = !before.length || room < 2 ? '' : before.length < room ? before.join('') : '…' + before.slice(before.length - room + 1).join('');
  return { title: cut(all[at], 40), text: (lead ? lead + ' ' + question : question).replace(/([。！？])\s+/gu, '$1') };
}

// Whether a message asks what a question card already asks (or names it): the card is there for it.
const onCard = (cards, text) => cards.some(c => c.keyword === 'NEXT' && c.section !== 'Unseen'
  && ((c.props.ID && text.includes(c.props.ID)) || similar(unseenOf(text).title, c.props.ASK || c.title)));

/**
 * Lists a message to the user as possibly unseen, when it asks something no question card already asks: its id (the
 * message_user call), its question (see `unseenOf`), when it was sent.
 */
export function addUnseen(org, msg, text, now = new Date()) {
  if (!msg?.trim() || !text?.trim()) throw new Error('`--msg` and `--text` are required for `unseen add`.');
  const { cards } = parseOrg(org);
  if (!asks(text) || cards.some(c => c.section === 'Unseen' && c.props.MSG === msg) || onCard(cards, text)) return org;
  const lines = org.split('\n'), kept = unseenOf(text);
  // A first word Org would read as a state gets a word joiner before it, invisible and not a space.
  const title = kept.title.replace(new RegExp(`^(?=(?:${KEYWORDS.join('|')})(?:\\s|$))`), '\u2060');
  place(lines, 'Unseen', cardLines({ title, props: { MSG: msg, SENT: `[${orgStamp(now)}]`, TEXT: kept.text } }), '');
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

const UNSEEN_HOURS = 24;
/** Takes off the Unseen list the messages sent more than 24 hours ago: by then the user has moved on. */
export function dropStale(org, now = new Date()) {
  const stale = parseOrg(org).cards.filter(c => c.section === 'Unseen' && c.props.SENT && now - orgDate(c.props.SENT) > UNSEEN_HOURS * 3600000);
  return stale.length ? markSeen(org, stale.map(c => c.props.MSG), now) : org;
}

/** Appends handled card-note ids to `#+HANDLED_NOTES:`, keeping the latest 50. */
export function markHandled(org, ids, now = new Date()) {
  const lines = org.split('\n'), had = (parseOrg(org).keywords.HANDLED_NOTES ?? '').split(/\s+/).filter(Boolean);
  const all = [...had, ...ids];
  setKeyword(lines, 'HANDLED_NOTES', all.filter((i, n) => all.lastIndexOf(i) === n).slice(-50).join(' '));
  touch(lines, now);
  return lines.join('\n');
}

/**
 * Archives, as `org-archive-subtree` does, the cards closed (DONE, CXLD) before today. Returns `{ org, archived,
 * entries }`: the new kanban.org, the text to append to the archive, and the same per card with its id. A closed card
 * without CLOSED gets now, so it goes the next day.
 */
export function rollover(org, now = new Date()) {
  const lines = org.split('\n'), today = ymd(now), out = [];
  for (const card of [...cardsOf(org)].reverse()) {
    if (card.keyword !== 'DONE' && card.keyword !== 'CXLD') continue;
    if (!card.closed) {
      const own = lines.slice(card.start, card.end);
      setPlanning(own, 'CLOSED', `[${orgStamp(now)}]`);
      lines.splice(card.start, card.end - card.start, ...own);
      continue;
    }
    if (card.closed.slice(0, 10) >= today) continue;
    const own = lines.splice(card.start, card.end - card.start).map(l => /^\*+\s/.test(l) ? l.slice(card.level - 1) : l);
    for (const [k, v] of [['ARCHIVE_TIME', orgStamp(now)], ['ARCHIVE_FILE', '~/Documents/Org/kanban.org'], ['ARCHIVE_OLPATH', card.section], ['ARCHIVE_CATEGORY', 'kanban'], ['ARCHIVE_TODO', card.keyword]]) setProp(own, k, v);
    out.unshift({ id: card.props.ID, text: own.join('\n').replace(/\n*$/, '\n') });
  }
  return { org: lines.join('\n'), archived: out.map(e => e.text).join('\n'), entries: out };
}

/**
 * The cards of kanban.org's archive, each by its latest copy, less those kanban.org (`org`) has again: a card archived
 * more than once keeps its newest, and one in both (a run stopped between its two writes) counts where it is open.
 */
export function archivedCards(archive, org = '') {
  const open = new Set(parseOrg(org).cards.map(c => c.props.ID).filter(Boolean));
  return [...new Map(parseOrg(archive, 0).cards.filter(c => c.level === 1).map(c => [c.props.ID ?? c, c])).values()].filter(c => !open.has(c.props.ID));
}

/** Where kanban.org archives to: its `#+ARCHIVE:` location, else Org's default beside it. */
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

const RED = 'light-dark(#dc2626,#f87171)', BLUE = 'light-dark(#2563eb,#60a5fa)', GRAY = 'light-dark(#6b7280,#9ca3af)', GREEN = 'light-dark(#059669,#34d399)';
// Whether a card waits for a day still to come.
const ahead = (c, today) => !!c.scheduled && c.scheduled.slice(0, 10) > today;
/**
 * The four tabs, always in this order, each with its color and its cards in order, given today's date: 等你 the
 * questions; 在做 the cards a helper handed back (oldest first, waiting on the assistant), then WAIT; 排队 TODO, those
 * whose day came first, then those without a day, then those with a day ahead (soonest first); 做完 what closed today.
 * HOLD goes under 排队's folded 以后再说.
 */
export function tabsOf(open, today) {
  const back = open.filter(c => [...OPEN, 'NEXT'].includes(c.keyword) && c.keyword !== 'NEXT' && c.props.RETURNED)
    .sort((a, b) => orgDate(a.props.RETURNED) - orgDate(b.props.RETURNED));
  const queued = open.filter(c => ['TODO', ''].includes(c.keyword) && !c.props.RETURNED);
  const rank = c => !c.scheduled ? 1 : ahead(c, today) ? 2 : 0;
  return {
    tabs: [
      ['等你', RED, open.filter(c => c.keyword === 'NEXT')],
      ['在做', BLUE, [...back, ...open.filter(c => c.keyword === 'WAIT' && !c.props.RETURNED)]],
      ['排队', GRAY, queued.map((c, i) => [c, i]).sort(([a, i], [b, j]) => rank(a) - rank(b) || (rank(a) === 2 ? a.scheduled.localeCompare(b.scheduled) : 0) || i - j).map(([c]) => c)],
      ['做完', GREEN, open.filter(c => c.keyword === 'DONE')],
    ],
    hold: open.filter(c => c.keyword === 'HOLD' && !c.props.RETURNED),
  };
}
// The decision a card's LOGBOOK holds last, if any.
const decisionOf = c => logOf(c).flatMap(e => e.note).find(n => n.startsWith('定了：'))?.slice(3) ?? '';

/**
 * A card as the picture shows it: a question, [what to decide, '', id, recommendation, not verified, '', false,
 * project, version]; any other card, [title, (its day and) progress, '', '', '', result line, late, project, '', id,
 * decision], the result line counting the minutes since the helper handed back, the decision the last one its LOGBOOK
 * holds. Bodies (internal notes) stay out.
 */
// A section's name as the picture marks a card with it: none for Others.
const label = section => section === 'Others' ? '' : projectOf(section).name;

function rowOf(c, now) {
  const project = label(c.section), today = ymd(now);
  if (c.keyword === 'NEXT' && c.props.ID) return [c.props.ASK || c.title, '', c.props.ID, c.props.RECOMMEND ?? '', c.props.UNVERIFIED ?? '', '', false, project, versionOf(c)];
  const when = c.scheduled && (ahead(c, today) ? `${c.scheduled.slice(5, 10)} 再看` : `${c.scheduled.slice(5, 10)} 到日子了`);
  const sub = [c.keyword !== 'DONE' && when, c.props.PROGRESS].filter(Boolean).join(' · ');
  const m = c.props.RETURNED && Math.max(0, Math.floor((now - orgDate(c.props.RETURNED)) / 60000));
  return [c.title, sub, '', '', '', c.props.RETURNED ? `${ago(m)}前交回` : '', m > RESULT_LATE, project, '', c.props.ID ?? '', decisionOf(c)];
}
// When a message went out: its time today, else its day too.
const sentAt = (ts, now) => !ts ? '' : ts.slice(1, 11) === ymd(now) ? ts.slice(16, 21) : `${ts.slice(6, 11)} ${ts.slice(16, 21)}`;

// 等你 when there is a question or a message that may have gone unseen, else 在做.
export function defaultTab(data, unseen = 0) {
  return data['等你']?.length || unseen ? '等你' : '在做';
}

// How long ago, in minutes, said as 25 分钟 or 1 小时 5 分钟.
const ago = m => m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
// A handed-back result goes red when it has waited this long for the assistant.
const RESULT_LATE = 30;

export function renderBoard(org, archive = '', now = new Date(), { preview = false } = {}) {
  const { keywords, cards } = parseOrg(org);
  const handled = (keywords.HANDLED_NOTES ?? '').split(/\s+/).filter(Boolean), updated = keywords.UPDATED ?? '';
  const data = {}, colors = {}, today = ymd(now), open = cards.filter(c => c.section !== 'Unseen');
  const { tabs, hold: held } = tabsOf(open, today);
  for (const [tab, color, shown] of tabs) {
    data[tab] = shown.map(c => rowOf(c, now));
    colors[tab] = color;
  }
  const hold = held.map(c => rowOf(c, now));
  // Messages to the user that may have gone unseen: [message id, when sent, first line].
  const unseen = cards.filter(c => c.section === 'Unseen' && c.props.MSG && !onCard(cards, c.title)).map(c => [c.props.MSG, sentAt(c.props.SENT ?? '', now), c.props.TEXT || gist(c.title)]);
  // 历史: the archived DONE cards by the day they closed, newest first, labelled by the old board's day when kept:
  // [title, progress, decision].
  const days = {}, labels = {};
  for (const c of archivedCards(archive, org)) {
    // The old board's question cards, each answered on its own, stay out.
    if (c.keyword !== 'DONE' || !c.closed || c.props.ARCHIVE_OLPATH === 'Ask') continue;
    const day = c.closed.slice(0, 10);
    (days[day] ??= []).push([c.title, c.props.PROGRESS ?? '', decisionOf(c)]);
    labels[day] ??= c.props.BOARD_DAY ?? day;
  }
  const history = Object.keys(days).sort().reverse().slice(0, HISTORY_DAYS).map(day => [labels[day], days[day]]);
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
  /* A preview (from a copy) takes no picks, notes, or 发送. */
  .bd.pv .opts,.bd.pv .unseen button{display:none}
  .bd .grp{margin:12px 0 4px 2px;font-size:12px}
  .bd .dec{margin-top:3px;font-size:13px}
  .bd .fold .dec{display:none}
  .bd .hold>summary{font-weight:400;font-size:13px;padding:8px 2px 4px}
  .bd .pj{display:inline-block;margin-right:6px;padding:0 5px;border-radius:4px;font-size:11px;line-height:16px;font-weight:400;vertical-align:1px;background:light-dark(#f3f4f6,#374151);color:var(--muted-foreground,light-dark(#6b7280,#9ca3af))}
  .bd .opts{display:flex;flex:none;margin:-6px -8px -4px 0}
  .bd .opts button{width:32px;height:30px;padding:0;display:flex;align-items:center;justify-content:center;border:none;border-radius:8px;background:none;color:var(--muted-foreground,light-dark(#9ca3af,#6b7280))}
  .bd .opts button.picked{color:var(--foreground,light-dark(#1f2937,#e5e7eb));background:var(--border,light-dark(#e5e7eb,#374151))}
  .bd .legend{margin:-2px 0 4px;font-size:10px;opacity:.7;justify-content:flex-end;gap:8px}
  .bd .legend span{display:inline-flex;align-items:center;gap:1px}
  .bd .legend svg{width:10px;height:10px}
  .bd .live{margin-top:2px;font-size:12px;color:var(--muted-foreground,light-dark(#6b7280,#9ca3af))}
  .bd .live.late{color:light-dark(#dc2626,#f87171)}
  .bd .unseen{display:flex;align-items:flex-start;gap:6px;margin-bottom:4px;padding:2px 0 2px 10px;font-size:13px}
  /* Two lines, the rest behind a tap. */
  .bd .unseen .txt{flex:1;min-width:0;padding-top:5px;cursor:pointer;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  .bd .unseen .txt.open{display:block}
  .bd .unseen>.mut{padding-top:5px}
  .bd .unseen button{flex:none;width:30px;height:28px;padding:0;border:none;background:none;display:flex;align-items:center;justify-content:center;color:var(--muted-foreground,light-dark(#9ca3af,#6b7280))}
  /* A folded card: its title in two lines at most, its status and recommendation in one; what is not verified shows whole. */
  .bd .fold .tt{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  .bd .fold .sub,.bd .fold .rec{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style>
<div class="bd${preview ? ' pv' : ''}" id="board-root">${preview ? '\n  <div class="mut" style="font-size:12px;margin-bottom:8px">预览，点了不算</div>' : ''}
  <div style="display:flex;gap:6px;align-items:center;margin-bottom:12px">
    <div id="tabs" style="display:flex;gap:6px;flex-wrap:wrap;flex:1;min-width:0"></div>
    <span class="mut" style="font-size:11px;white-space:nowrap">${escapeHtml(shown)}</span>
  </div>
  <div id="list"></div>
  <div id="send" style="display:none;justify-content:flex-end;align-items:center;gap:8px;margin-top:2px"><span class="mut" style="font-size:12px"></span><button style="font-size:13px;font-weight:600;color:#fff;background:light-dark(#2563eb,#3b82f6);border-color:transparent"></button></div>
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
    // A note on a question counts only for the version it was written on, and only while the question is pending.
    var vers={};Object.keys(data).forEach(function(k){data[k].forEach(function(r){if(r[2])vers[r[2]]=r[8];});});
    (saved&&saved.board_notes||[]).forEach(function(n){if(n.ref&&(!(n.ref in vers)||vers[n.ref]!==n.ver))done=true;else if(handled.indexOf(n.id)<0)notes[n.seen?'seen\\n'+n.seen:n.ref||n.tab+'\\n'+(n.cardId||n.card)]=n;else done=true;});
    // A save the host refuses (no persistence, over 16 KiB) is undone and shown as 批注存不住.
    var PREVIEW=${preview};
    function save(undo){
      if(PREVIEW)return;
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
    var canSend=!PREVIEW&&!!(window.openai&&typeof window.openai.sendFollowUpMessage==='function');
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
    var unseen=${scriptJson(unseen)},UNSEEN='没看到';
    function openUnseen(){return unseen.filter(function(u){return !notes['seen\\n'+u[0]];});}
    function seenRows(){
      openUnseen().forEach(function(u){
        var row=document.createElement('div'),t=document.createElement('span'),b=document.createElement('button');
        row.className='unseen';
        t.className='txt';t.textContent=u[2];t.onclick=function(e){e.stopPropagation();t.classList.toggle('open');};row.appendChild(t);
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
    var hold=${scriptJson(hold)},history=${scriptJson(history)},holdOpen=false,openDays={};
    var tabs=document.getElementById('tabs'),list=document.getElementById('list'),cur=${scriptJson(defaultTab(data, unseen.length))};
    function draw(){
      // The four tabs always, each with its count: questions, cards with a helper, queued (less 以后再说), done today.
      tabs.innerHTML='';
      Object.keys(data).forEach(function(k){
        var b=document.createElement('button');
        b.textContent=k+' '+data[k].length;
        b.style.color=colors[k];
        if(k===cur){b.className='on';b.style.background=colors[k];b.style.borderColor=colors[k];}
        b.onclick=function(){cur=k;draw();};
        tabs.appendChild(b);
      });
      list.innerHTML='';
      if(cur!=='做完')data[cur].forEach(function(r){list.appendChild(card(r,cur));});
      // A small faint legend of the marks, right under the question cards, while they show.
      var asks=data[cur].some(function(r){return r[2];});
      legend.style.display=asks?'flex':'none';if(asks)list.appendChild(legend);
      // Under 等你, the messages that may have gone unseen.
      if(cur==='等你'&&openUnseen().length){
        var g=document.createElement('div');g.className='grp mut';g.textContent=UNSEEN+' · 点 ✓ 表示看过了';list.appendChild(g);seenRows();
      }
      // Under 排队, 以后再说 (HOLD), folded until tapped.
      if(cur==='排队'&&hold.length){
        var det=document.createElement('details');det.className='hold';det.open=holdOpen;
        var sm=document.createElement('summary');sm.className='mut';sm.textContent='以后再说 '+hold.length;det.appendChild(sm);
        det.ontoggle=function(){holdOpen=det.open;};
        hold.forEach(function(r){det.appendChild(card(r,'以后再说'));});
        list.appendChild(det);
      }
      // 做完: one folded line per day, today first (its cards whole), then the days before, each item opening to its
      // progress and decision; days past the first 7 wait behind 更多.
      if(cur!=='做完')return;
      var days=(data['做完'].length?[['今天',data['做完']]]:[]).concat(history);
      var dets=days.map(function(d,i){
        var det=document.createElement('details');det.hidden=i>=7;det.open=!!openDays[d[0]];
        det.ontoggle=function(){openDays[d[0]]=det.open;};
        var s=document.createElement('summary');s.textContent=d[0].replace(/^\\d{4}-/,'')+' ';
        var n=document.createElement('span');n.className='mut';n.textContent=d[1].length+' 件';
        s.appendChild(n);det.appendChild(s);
        if(d[0]==='今天')d[1].forEach(function(r){det.appendChild(card(r,'做完'));});
        else d[1].forEach(function(r){
          var more=r[1]||r[2];
          var it=document.createElement(more?'details':'div');it.className='it';it.style.borderLeftColor=colors['做完'];
          var t=document.createElement(more?'summary':'div');t.textContent=r[0];it.appendChild(t);
          if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];it.appendChild(s);}
          if(r[2]){var dc=document.createElement('div');dc.className='sub';dc.textContent='定了：'+r[2];it.appendChild(dc);}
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
      if(r[2]){n.ref=r[2];n.ver=r[8];n.choice=prev&&prev.ver===r[8]&&prev.choice||'';}
      else if(r[9])n.cardId=r[9];
      for(var f in patch)n[f]=patch[f];
      if(n.text||n.choice)notes[key]=n;else delete notes[key];
      sendMsg.textContent='';mark();bar();save(function(){if(prev)notes[key]=prev;else delete notes[key];mark();bar();});
    }
    function card(r,k){
      var key=r[2]||k+'\\n'+(r[9]||r[0]);
      // Folded until tapped open, which shows it whole.
      var d=document.createElement('div');d.className='card fold';d.style.borderLeftColor=colors[k];
      var t=document.createElement('div');t.className='tt';t.style.fontWeight='600';t.textContent=r[0];
      var opts=[];
      var h=document.createElement('div');h.className='head';h.appendChild(t);d.appendChild(h);
      if(r[2]){
        // The answers sit as three light marks at the right of the title, named on hover or long press; the content
        // leads below: what is not verified (a faint 无, else in the warning tone), then the recommendation.
        var o=document.createElement('div');o.className='opts';h.appendChild(o);
        opts=ANSWERS.map(function(a){
          var b=document.createElement('button');b.innerHTML=icon(a);b.title=a;b.setAttribute('aria-label',a);b.dataset.label=a;o.appendChild(b);
          // A tap picks the answer; tapping the picked one again keeps it, so a double tap cannot clear the pick.
          b.onclick=function(e){e.stopPropagation();if(!notes[key]||notes[key].choice!==a)put(key,r,k,{choice:a},mark);};
          return b;
        });
        var u=document.createElement('div');u.className=r[4]==='无'?'unv none':'unv';u.textContent='还没验证：'+r[4];d.appendChild(u);
        var c=document.createElement('div');c.className='rec';c.textContent='建议：'+r[3];d.appendChild(c);
      }
      if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];d.appendChild(s);}
      // The card's project, if any, as a small grey tag at the start of its progress line (on a question, of its
      // recommendation).
      if(r[7]){
        var pj=document.createElement('span');pj.className='pj';pj.textContent=r[7];
        var at=r[2]?c:s;if(!at){at=document.createElement('div');at.className='sub';d.insertBefore(at,h.nextSibling);}at.insertBefore(pj,at.firstChild);
      }
      if(r[10]){var dc=document.createElement('div');dc.className='dec';dc.textContent='定了：'+r[10];d.appendChild(dc);}
      if(r[5]){var lv=document.createElement('div');lv.className=r[6]?'live late':'live';lv.textContent=r[5];d.appendChild(lv);}
      var line=document.createElement('div');line.className='sub';d.appendChild(line);
      function mark(){
        line.textContent=notes[key]&&notes[key].text?'✎ '+notes[key].text:'';line.hidden=!line.textContent;
        opts.forEach(function(b){b.className=notes[key]&&notes[key].choice===b.dataset.label?'picked':'';});
      }
      mark();
      // A tap unfolds the card and opens its note box (one at a time), focused with any note selected, except in 做完, where
      // a tap is mostly for reading the card in full; another tap closes and folds it. A preview only unfolds.
      d.onclick=function(){
        var mine=!!list.querySelector('.note')&&list.querySelector('.note').parentNode===d;
        close();
        if(PREVIEW){d.classList.toggle('fold');return;}
        if(!mine){
          d.classList.remove('fold');d.appendChild(editor(r,k,key,mark));
          if(k!=='做完'){var ta=d.querySelector('textarea');ta.focus();ta.setSelectionRange(0,ta.value.length);}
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
// the other Org files) once written, then renamed over it (`before` run just before that); the sibling goes if anything fails.
export async function save(file, text, before) {
  file = await realpath(file).catch(e => { if (e.code === 'ENOENT') return file; throw e; });
  const mode = ((await stat(file).catch(() => null))?.mode ?? 0o644) & 0o777, temp = `${file}.${process.pid}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await chmod(temp, mode);
    if (before) await before();
    await rename(temp, file);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}

// One kanban.mjs at a time per file, from reading it to writing it back: a lock directory in the temporary directory
// holding its owner's pid, named by `prefix` (the old board.mjs used `board`). A lock whose owner has died is taken
// over; a run removes only its own. Accepted: two runs finding the same dead lock at once can both take it; closing
// that needs an OS file lock, which Node lacks natively.
export async function lock(file, prefix = 'kanban') {
  const dir = join(tmpdir(), `${prefix}-${createHash('sha256').update(file).digest('hex').slice(0, 16)}.lock`), own = join(dir, 'pid');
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
      if (tries >= 200) throw new Error(`${file} is in use by another \`kanban.mjs\`. Try again.`);
      await new Promise(done => setTimeout(done, 50));
    }
  }
}

async function main() {
  const { values, positionals: [command, ...args], tokens } = parseArgs({
    allowPositionals: true, tokens: true,
    options: {
      file: { type: 'string', default: FILE }, projects: { type: 'string', default: PROJECTS }, out: { type: 'string' },
      title: { type: 'string' }, project: { type: 'string' }, progress: { type: 'string' }, note: { type: 'string' },
      agent: { type: 'string' }, scheduled: { type: 'string' }, state: { type: 'string' },
      on: { type: 'string' }, ask: { type: 'string' }, recommend: { type: 'string' }, unverified: { type: 'string' },
      option: { type: 'string' }, text: { type: 'string' }, ver: { type: 'string' }, to: { type: 'string' },
      queued: { type: 'boolean' }, msg: { type: 'string' }, preview: { type: 'boolean' },
    },
  });
  // The options each command takes, besides --file and --projects.
  const OPTIONS = { '': ['out', 'preview'], ask: ['on', 'title', 'project', 'ask', 'recommend', 'unverified', 'note', 'agent'], answer: ['option', 'text', 'ver', 'to'],
    'card add': ['title', 'project', 'progress', 'note', 'agent', 'scheduled'], 'card set': ['title', 'progress', 'note', 'state', 'scheduled', 'agent', 'project'],
    'card done': ['progress'], 'agent sent': ['queued'], 'unseen add': ['msg', 'text'] };
  // How many words each command takes after its name, as [least, most].
  const SHAPES = { '': [0, 0], ask: [0, 0], answer: [1, 1], withdraw: [1, 1], list: [0, 0], rollover: [0, 0], handled: [1, Infinity], seen: [1, Infinity],
    'card add': [1, 1], 'card set': [1, 1], 'card done': [1, 1], 'card cancel': [1, 1], 'card ack': [1, 1], 'card list': [0, 0],
    'agent sent': [1, 2], 'agent result': [1, 2], 'agent ack': [1, 2], 'agent missing': [1, Infinity], 'unseen add': [0, 0] };
  const grouped = ['card', 'agent', 'unseen'].includes(command), name = grouped ? `${command} ${args[0] ?? ''}` : command ?? '';
  const [least, most] = SHAPES[name] ?? [1, 0], count = args.length - (grouped ? 1 : 0);
  if (count < least || count > most) {
    throw new Error('usage: kanban.mjs [--out <file>] [--preview]\n'
      + '  | card add WAIT|TODO|HOLD --title … [--project …] [--progress …] [--note …] [--agent <agent id>] [--scheduled YYYY-MM-DD]\n'
      + '  | card set <card id> [--title …] [--progress …] [--note …] [--state WAIT|TODO|HOLD] [--scheduled YYYY-MM-DD|none] [--agent …] [--project …]\n'
      + '  | card done <card id> [--progress …] | card cancel <card id> | card ack <card id> | card list\n'
      + '  | ask --on <card id> --ask … --recommend … --unverified … | ask --title … [--project …] --ask … --recommend … --unverified …\n'
      + '  | answer <card id> [--option 同意建议|不同意|再讲讲] [--text …] [--ver …] [--to WAIT|TODO|HOLD|DONE] | withdraw <card id> | list\n'
      + '  | seen <message id>… | handled <note id>… | rollover\n'
      + '  | (used by the kanban extension) agent sent|result|ack <agent id> [<name>] [--queued] | agent missing <agent id>[:<name>]… | unseen add --msg <message id> --text …\n'
      + 'Use `ask` only for what the user can answer now and work cannot go on without; what waits on another result stays `WAIT` or `TODO`.');
  }
  // An option of another command is refused rather than passed over; `ask --on` keeps the card's own title, project,
  // note, and helper.
  if (name === 'ask' && values.on !== undefined) OPTIONS.ask = ['on', 'ask', 'recommend', 'unverified'];
  if (name === 'ask' && values.on?.trim() === '') throw new Error('`--on` takes a card id.');
  const takes = OPTIONS[name] ?? [], wrong = tokens.find(t => t.kind === 'option' && !['file', 'projects', ...takes].includes(t.name));
  if (wrong) {
    const list = takes.map(o => `\`--${o}\``), all = list.length > 2 ? `${list.slice(0, -1).join(', ')}, and ${list.at(-1)}` : list.join(' and ');
    throw new Error(`\`${name === 'ask' && values.on !== undefined ? 'ask --on' : name || 'kanban.mjs'}\` takes no \`--${wrong.name}\`.${all ? ` It takes ${all}.` : ''}`);
  }
  // The real file, so that a link to it shares its lock and archive.
  values.file = await realpath(values.file);
  const release = await lock(values.file);
  try {
    for (let tries = 0; ; tries++) {
      try {
        return await act(values, command, args);
      } catch (e) {
        if (e.code !== 'CHANGED' || tries >= 2) throw e;
      }
    }
  } finally {
    await release();
  }
}

async function act(values, command, args) {
  const [verb, id] = args;
  const read = await readFile(values.file, 'utf8'), archiveFile = archivePath(values.file, read);
  const kept = await readFile(archiveFile, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  // Each write goes over only the text this run read, so a save from Emacs in between is not lost: the run starts over.
  let base = read;
  const unchanged = (file, text) => async () => {
    if (await readFile(file, 'utf8').catch(() => '') !== text) throw Object.assign(new Error(`${file} changed while this ran`), { code: 'CHANGED' });
  };
  const put = async text => {
    await save(values.file, text, unchanged(values.file, base));
    base = text;
  };
  // Cards the user added in Emacs get their ids first, written before anything else, so every archived card has one
  // and a run that starts over gives them the same.
  const withIds = fillIds(read, kept);
  if (withIds !== read) await put(withIds);
  // Every command archives first what closed before today, so no one has to remember to; nothing to do writes nothing.
  // The archive is written first: a failure leaves the cards in kanban.org rather than nowhere. A card whose latest
  // archived copy is as it is now (an earlier run that stopped between the two writes) is not added again; one changed
  // since gets a newer copy.
  const same = text => text.replace(/^:ARCHIVE_TIME:.*\n/m, '').replace(/\n+$/, '');
  const keptLines = kept.split('\n'), rolled = rollover(withIds), count = rolled.entries.length, latest = new Map();
  for (const c of parseOrg(kept, 0).cards) if (c.level === 1 && c.props.ID) latest.set(c.props.ID, same(keptLines.slice(c.start, c.end).join('\n')));
  const fresh = rolled.entries.filter(e => latest.get(e.id) !== same(e.text)).map(e => e.text).join('\n');
  const archive = fresh ? (kept ? kept.replace(/\n*$/, '\n\n') : `#    -*- mode: org -*-\n\n\nArchived entries from file ${values.file}\n\n\n`) + fresh : kept;
  if (fresh) await save(archiveFile, archive);
  // Messages unseen for a day go.
  const org = dropStale(rolled.org);
  if (org !== base) await put(org);
  if (count && command !== 'rollover') console.error(`${count} archived`);
  const write = async ({ org: text, projects }) => {
    if (projects !== undefined) { await save(values.projects, projects, unchanged(values.projects, projectsRead)); console.error(`added an \`:ID:\` to ${values.project} in \`projects.org\``); }
    await put(text);
  };
  let projectsRead = '';
  const projects = async () => (projectsRead = await readFile(values.projects, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; }));
  if (command === 'list') return console.log(listPending(org));
  if (command === 'ask') {
    const added = ask(org, archive, values, new Date(), values.on ? '' : await projects());
    await write(added);
    console.log(added.id);
    if (added.similar.length) console.log(`Similar questions, decided or pending; do not ask again what is decided:\n${added.similar.map(l => '  ' + l).join('\n')}`);
    return;
  }
  if (command === 'answer') {
    await write({ org: answer(org, args[0], { option: values.option, text: values.text, ver: values.ver, to: values.to }) });
    return console.log(`${args[0]} answered`);
  }
  if (command === 'withdraw') {
    await write({ org: withdraw(org, args[0]) });
    return console.log(`${args[0]} withdrawn`);
  }
  if (command === 'card') {
    if (verb === 'list') return console.log(listCards(org));
    if (verb === 'add') {
      const added = addCard(org, archive, id, values, new Date(), values.project ? await projects() : '');
      await write(added);
      return console.log(added.id);
    }
    if (verb === 'ack') {
      await write({ org: ackCard(org, id) });
      return console.log(`${id} changed`);
    }
    const { title, progress, note, state, scheduled, agent, project } = values;
    await write(setCard(org, id, { title, progress, note, state, scheduled, agent, project, done: verb === 'done', cancel: verb === 'cancel' }, new Date(), project ? await projects() : ''));
    return console.log(`${id} ${verb === 'done' ? 'is DONE' : verb === 'cancel' ? 'is CXLD' : 'changed'}`);
  }
  if (command === 'agent') {
    if (verb === 'missing') return console.log(missingCards(org, args.slice(1)).join('\n'));
    // Prints the card it found, if any: a helper without one keeps its event until it has one.
    const next = agentEvent(org, verb, id, args[2] ?? '', { queued: values.queued });
    if (next !== org) await write({ org: next });
    return console.log(agentCard(org, id, args[2] ?? ''));
  }
  if (command === 'unseen') return write({ org: addUnseen(org, values.msg, values.text) });
  if (command === 'seen') {
    await write({ org: markSeen(org, args) });
    return console.log(`${args.length} marked seen`);
  }
  if (command === 'handled') {
    await write({ org: markHandled(org, args) });
    return console.log(`${args.length} marked handled`);
  }
  if (command === 'rollover') return console.log(`${count} archived to ${archiveFile}`);
  const html = renderBoard(org, archive, new Date(), { preview: values.preview });
  const out = values.out ? resolve(values.out) : join(await mkdtemp(join(tmpdir(), 'kanban-')), 'kanban.html');
  await writeFile(out, html);
  console.log(out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
