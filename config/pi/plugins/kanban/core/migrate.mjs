#!/usr/bin/env node
// Moves the old board (relay.org and its archive) to the kanban (kanban.org and its archive), once.
//   migrate.mjs --org <Org dir> [--map <map.json>] [--out <dir>]   writes the result under <dir> (or only prints it)
//   migrate.mjs --org <Org dir> [--map <map.json>] --apply --backup <dir> --state-from <dir> --state-to <dir>
// --apply works in place, under the old board.mjs's lock: it copies projects.org and the old extension's state into
// <backup>, writes kanban.org, its archive, and projects.org, copies the state into <state-to>, and last moves
// relay.org and its archive into <backup>, after which the old board.mjs stops with an error.
// map.json gives a card, by its old id, another `project`, `state`, `scheduled` (YYYY-MM-DD), or `title` than the rules
// in card() below; it is meant for what the user said outright, such as a card set aside, and for the name of a card
// the old `ask --on` renamed to its question (which stays in ASK).
import { copyFile, cp, mkdir, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TODO_LINE, logOf, lock, orgDate, orgStamp, parseOrg, projectIn, rollover, save, stateLines } from './kanban.mjs';

const RANK = ['NEXT', 'WAIT', 'TODO', 'HOLD', 'DONE', 'CXLD'];
// Properties the kanban no longer keeps as they were.
const DROP = new Set(['CARD', 'STATUS', 'CREATED', 'DUE', 'FINISHED', 'DECISION', 'RESULT', 'RECOMMEND', 'UNVERIFIED']);
const inner = ts => ts?.replace(/^[[<]|[\]>]$/g, '') ?? '';
const prop = (k, v) => `${`:${k}:`.padEnd(10)} ${v}`;

// The project a card goes under by default: pi-domo for the cards tagged pd or about Domo itself, else Others.
const projectOf = c => c.tags.includes('pd') || /^(pi-)?domo/i.test(c.title) ? 'pi-domo' : 'Others';

// A card's lines other than its heading, planning, and drawers, as they were; its child headings whole.
function rest(lines, c) {
  const out = [];
  let drawer = false, child = false;
  lines.slice(c.start + 1, c.end).forEach((l, j) => {
    if (child || /^\*+\s/.test(l)) { child = true; out.push(l); return; }
    if (drawer) { if (/^\s*:END:\s*$/i.test(l)) drawer = false; return; }
    if (/^\s*:(PROPERTIES|LOGBOOK):\s*$/i.test(l)) { drawer = true; return; }
    if (j === 0 && c.planning) return;
    out.push(l);
  });
  while (out.length && !out.at(-1).trim()) out.pop();
  return out;
}

// An old question card's LOGBOOK: its answer's note gets the question, recommendation, and what was decided, and the
// time it was asked becomes the line that turned it NEXT.
function questionLog(c) {
  const p = c.props, log = logOf(c).flatMap(e => stateLines(e.to, e.from, e.ts, e.from === 'NEXT' && e.to === 'DONE'
    ? [`问：${c.title}`, `建议：${p.RECOMMEND ?? ''}`, `没验证：${p.UNVERIFIED ?? ''}`, `定了：${p.DECISION ?? ''}`, ...e.note] : e.note));
  return p.CREATED ? [...log, ...stateLines('NEXT', '', inner(p.CREATED))] : log;
}

/**
 * One old card as a kanban card: `{ keyword, project, lines }`, its level-`level` lines, given the old section it was
 * in (or `from`, the archive's ARCHIVE_OLPATH) and what map.json says of it.
 */
function card(lines, c, from, map = {}) {
  const p = c.props, asked = from === 'Ask';
  // A question keeps its state (NEXT while pending); a card with a helper is WAIT until done; Later with a date is TODO
  // on that day, without one HOLD.
  let keyword = asked ? c.keyword : from === 'Done' ? 'DONE' : p.AGENT || p.RESULT ? 'WAIT'
    : { Doing: 'WAIT', Queued: 'TODO' }[from] ?? (p.DUE ? 'TODO' : 'HOLD');
  // A date the user set stays; else Later's DUE becomes the day.
  let scheduled = c.scheduled || (from === 'Later' && p.DUE ? orgStamp(orgDate(p.DUE), false) : '');
  if (map.state) keyword = map.state;
  if (map.scheduled) scheduled = orgStamp(orgDate(map.scheduled), false);
  const closed = keyword === 'DONE' || keyword === 'CXLD' ? c.closed || inner(p.FINISHED) : '';
  // DEADLINE, which the old board never wrote, stays as the user set it.
  const deadline = c.planning ? /DEADLINE:\s*(<[^>]+>)/.exec(lines[c.start + 1])?.[1] ?? '' : '';
  // The old board's project tags (pd, roam) go, as agreed for the kanban; others stay.
  const tags = c.tags.filter(t => !['pd', 'roam'].includes(t));
  const props = [['ID', p.CARD], ['PROGRESS', p.STATUS], ['AGENT', p.AGENT], ['RETURNED', p.RESULT],
    ...(keyword === 'NEXT' ? [['ASK', c.title], ['RECOMMEND', p.RECOMMEND], ['UNVERIFIED', p.UNVERIFIED]] : []),
    ...Object.entries(p).filter(([k]) => !DROP.has(k) && !['ID', 'AGENT'].includes(k) && !k.startsWith('ARCHIVE_')),
    ...Object.entries(p).filter(([k]) => k.startsWith('ARCHIVE_') && k !== 'ARCHIVE_TODO'),
    ...(p.ARCHIVE_OLPATH ? [['ARCHIVE_TODO', keyword]] : [])].filter(([, v]) => v);
  const log = asked ? questionLog(c) : c.log;
  const planning = [closed && `CLOSED: [${closed}]`, deadline && `DEADLINE: ${deadline}`, scheduled && `SCHEDULED: <${scheduled}>`].filter(Boolean).join(' ');
  return {
    keyword, project: map.project ?? projectOf(c), scheduled,
    lines: [`${'*'.repeat(c.level)} ${keyword} ${map.title ?? c.title}${tags.length ? ` :${tags.join(':')}:` : ''}`, ...(planning ? [planning] : []), ':PROPERTIES:', ...props.map(([k, v]) => prop(k, v)), ':END:',
      ...(log.length ? [':LOGBOOK:', ...log, ':END:'] : []), ...rest(lines, c)],
  };
}

/**
 * The kanban from the old board: `{ org, archive, projects, rows }`, kanban.org, its archive, projects.org (with an
 * :ID: on each project used), and a row per card, `[old id, old place, new state, project, where, title]`. The old
 * question cards already answered go straight to the archive; the cards closed before today follow, as every
 * kanban.mjs run does.
 */
export function migrate({ relay, archive, projects, map = {}, file }, now = new Date()) {
  const lines = relay.split('\n'), { keywords, cards } = parseOrg(relay), rows = [], sections = new Map(), filed = [];
  const top = cards.filter(c => c.level === 2);
  for (const c of top.filter(c => c.section !== 'Unseen')) {
    const m = map[c.props.CARD] ?? {}, k = card(lines, c, c.section, m);
    const away = c.section === 'Ask' && (k.keyword === 'DONE' || k.keyword === 'CXLD');
    rows.push([c.props.CARD ?? '', c.section + (c.keyword ? ' ' + c.keyword : ''), k.keyword + (k.scheduled ? ' ' + k.scheduled.slice(5, 10) : ''), k.project, away ? 'archive' : 'kanban', c.title]);
    if (away) {
      const own = k.lines.map(l => /^\*+\s/.test(l) ? l.slice(1) : l), at = own.indexOf(':END:');
      own.splice(at, 0, ...[['ARCHIVE_TIME', orgStamp(now)], ['ARCHIVE_FILE', '~/Documents/Org/relay.org'], ['ARCHIVE_OLPATH', 'Ask'], ['ARCHIVE_CATEGORY', 'relay'], ['ARCHIVE_TODO', k.keyword]].map(([a, b]) => prop(a, b)));
      filed.push(own.join('\n') + '\n');
      continue;
    }
    if (!sections.has(k.project)) sections.set(k.project, []);
    sections.get(k.project).push(k);
  }
  const names = [...sections.keys()].filter(n => n !== 'Others').sort((a, b) => a === 'pi-domo' ? -1 : b === 'pi-domo' ? 1 : 0);
  const body = [];
  for (const name of [...names, 'Others']) {
    let title = name;
    if (name !== 'Others') {
      const found = projectIn(projects, name);
      if (!found) throw new Error(`No project named ${name} in \`projects.org\`. Give that card another project in \`map.json\`.`);
      ({ projects } = found);
      title = `[[id:${found.id}][${name}]]`;
    }
    body.push(`* ${title}`, ...(sections.get(name) ?? []).sort((a, b) => RANK.indexOf(a.keyword) - RANK.indexOf(b.keyword)).flatMap(k => k.lines));
  }
  const unseen = top.filter(c => c.section === 'Unseen');
  body.push('* Unseen', ...unseen.flatMap(c => lines.slice(c.start, c.end)));
  rows.push(...unseen.map(c => ['', 'Unseen', '', '', 'kanban', c.title]));
  const head = ['#+title: Kanban', TODO_LINE, '#+STARTUP: logdrawer', '#+ARCHIVE: archive/%s_archive::', `#+UPDATED: ${keywords.UPDATED ?? ''}`,
    ...(keywords.HANDLED_NOTES ? [`#+HANDLED_NOTES: ${keywords.HANDLED_NOTES}`] : []), ''];
  const rolled = rollover([...head, ...body, ''].join('\n').replace(/\n+$/, '\n'), now);
  const oldLines = archive.split('\n'), kept = parseOrg(archive, 0).cards.filter(c => c.level === 1)
    .map(c => card(oldLines, c, c.props.ARCHIVE_OLPATH).lines.join('\n') + '\n');
  for (const r of rows) if (r[4] === 'kanban' && rolled.entries.some(e => e.id === r[0])) r[4] = 'archive';
  const out = `#    -*- mode: org -*-\n\n\nArchived entries from file ${file}\n\n\n` + [...kept, ...filed, ...rolled.entries.map(e => e.text)].join('\n');
  return { org: rolled.org, archive: out, projects, rows, counts: { relay: top.length, archive: kept.length + filed.length + rolled.entries.length, old: kept.length } };
}

async function main() {
  const { values } = parseArgs({ options: {
    org: { type: 'string' }, map: { type: 'string' }, out: { type: 'string' }, apply: { type: 'boolean' },
    backup: { type: 'string' }, 'state-from': { type: 'string' }, 'state-to': { type: 'string' }, now: { type: 'string' },
  } });
  if (!values.org || (values.apply && (!values.backup || !values['state-from'] || !values['state-to']))) {
    throw new Error('usage: migrate.mjs --org <Org dir> [--map <map.json>] [--out <dir> | --apply --backup <dir> --state-from <dir> --state-to <dir>]');
  }
  const relayFile = await realpath(join(values.org, 'relay.org')), relayArchive = join(values.org, 'archive/relay.org_archive');
  const projectsFile = join(values.org, 'projects.org'), root = values.apply ? values.org : values.out;
  const map = values.map ? JSON.parse(await readFile(values.map, 'utf8')) : {}, now = values.now ? new Date(values.now) : new Date();
  const release = values.apply ? await lock(relayFile, 'board') : async () => {};
  try {
    const [relay, archive, projects] = await Promise.all([relayFile, relayArchive, projectsFile].map(f => readFile(f, 'utf8')));
    const unknown = Object.keys(map).filter(id => !new RegExp(`^:CARD:\\s+${id}\\s*$`, 'm').test(relay));
    if (unknown.length) throw new Error(`\`map.json\` names cards not in \`relay.org\`: ${unknown.join(', ')}`);
    const kanbanFile = root ? join(root, 'kanban.org') : join(values.org, 'kanban.org');
    const result = migrate({ relay, archive, projects, map, file: kanbanFile }, now);
    for (const r of result.rows) console.log(r.join(' | '));
    const { relay: n, archive: a, old } = result.counts, open = parseOrg(result.org).cards.length;
    console.log(`relay.org ${n} headings -> kanban.org ${open} + archive ${a - old}; old archive ${old} -> ${old}`);
    if (projects !== result.projects) console.log('projects.org: :ID: added to ' + result.rows.map(r => r[3]).filter((p, i, all) => p && p !== 'Others' && all.indexOf(p) === i).join(', '));
    if (!root) return;
    const archiveFile = join(root, 'archive/kanban.org_archive');
    for (const f of [kanbanFile, archiveFile]) if (existsSync(f)) throw new Error(`${f} already exists; nothing was written.`);
    if (values.apply) {
      if (existsSync(values.backup) || existsSync(values['state-to'])) throw new Error(`${existsSync(values.backup) ? values.backup : values['state-to']} already exists; nothing was written.`);
      await mkdir(values.backup, { recursive: true });
      await copyFile(projectsFile, join(values.backup, 'projects.org'));
      await cp(values['state-from'], join(values.backup, 'state'), { recursive: true });
    }
    await save(archiveFile, result.archive);
    if (projects !== result.projects) await save(join(root, 'projects.org'), result.projects);
    await save(kanbanFile, result.org);
    if (!values.apply) return;
    await mkdir(values['state-to'], { recursive: true });
    for (const f of await readdir(values['state-from'])) if (f.endsWith('.json')) await copyFile(join(values['state-from'], f), join(values['state-to'], f));
    await rename(relayArchive, join(values.backup, 'relay.org_archive'));
    await rename(relayFile, join(values.backup, 'relay.org'));
    console.log(`moved relay.org and its archive to ${values.backup}`);
  } finally {
    await release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === await realpath(process.argv[1])) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
