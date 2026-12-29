#!/usr/bin/env node
// Prints, from kanban.org and its archive, a table by day of the questions asked (a card turning NEXT) and decided
// (a card leaving NEXT with what was decided), with that day's median time from one to the other, then the overall
// median and the longest few: `stats.mjs [--file <kanban.org>]`.
import { readFile, realpath } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { FILE, archivePath, lock, logOf, orgDate, parseOrg } from './kanban.mjs';

const { values } = parseArgs({ options: { file: { type: 'string', default: FILE } } });
// The real file and its archive, read together under kanban.mjs's lock so that an archiving run is not caught halfway.
const file = await realpath(values.file), release = await lock(file);
let org, archive;
try {
  org = await readFile(file, 'utf8');
  archive = await readFile(archivePath(file, org), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
} finally {
  await release();
}
// One per card, kanban.org's copy first, then the archive's latest: a card can be in both after a run that died between
// its two writes, and archived more than once when changed since.
const seen = new Set();
const cards = [...parseOrg(org).cards, ...parseOrg(archive, 0).cards.reverse()].filter(c => c.props.ID && !seen.has(c.props.ID) && seen.add(c.props.ID));
const asked = [], decided = [];
for (const c of cards) {
  // The LOGBOOK is newest first: each turn to NEXT, and the decision that ended it, if any.
  const log = logOf(c).reverse();
  log.forEach((e, i) => {
    if (e.to !== 'NEXT') return;
    asked.push(e.ts);
    const end = log.slice(i + 1).find(x => x.from === 'NEXT');
    if (end?.note.some(n => n.startsWith('定了：'))) decided.push({ c, at: end.ts, m: (orgDate(end.ts) - orgDate(e.ts)) / 60000 });
  });
}
const span = m => (m = Math.round(m), `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`);
const median = ms => { const s = [...ms].sort((a, b) => a - b), i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
const days = {};
for (const ts of asked) (days[ts.slice(0, 10)] ??= { asked: 0, took: [] }).asked++;
for (const { at, m } of decided) (days[at.slice(0, 10)] ??= { asked: 0, took: [] }).took.push(m);
console.log('day         asked  decided  median');
for (const day of Object.keys(days).sort()) {
  const { asked: n, took } = days[day];
  console.log(`${day}  ${String(n).padStart(5)}  ${String(took.length).padStart(7)}  ${took.length ? span(median(took)).padStart(6) : '     -'}`);
}
if (decided.length) {
  console.log(`median ${span(median(decided.map(d => d.m)))} over ${decided.length}; longest:`);
  for (const { c, m } of decided.sort((a, b) => b.m - a.m).slice(0, 3)) console.log(`  ${span(m).padStart(6)}  ${c.props.ID}  ${c.title}`);
}
