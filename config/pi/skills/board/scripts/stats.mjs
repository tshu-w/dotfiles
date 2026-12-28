#!/usr/bin/env node
// Prints, from relay.org and its archive, a table by day of the decision cards asked (by :CREATED:) and decided (by
// CLOSED) with the median time from one to the other, then the overall median and the longest few:
// `stats.mjs [--file <relay.org>]`.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { FILE, archivePath, orgDate, parseOrg } from './board.mjs';

const { values } = parseArgs({ options: { file: { type: 'string', default: FILE } } });
const org = await readFile(values.file, 'utf8');
const archive = await readFile(archivePath(values.file, org), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
const cards = [...parseOrg(org).cards, ...parseOrg(archive, 0).cards].filter(c => c.props.CARD?.startsWith('P') && c.props.CREATED);
const decided = cards.filter(c => c.keyword === 'DONE' && c.closed).map(c => ({ c, m: (orgDate(c.closed) - orgDate(c.props.CREATED)) / 60000 }));
const span = m => (m = Math.round(m), `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`);
const median = ms => { const s = [...ms].sort((a, b) => a - b), i = s.length >> 1; return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
const days = {};
for (const c of cards) (days[c.props.CREATED.slice(1, 11)] ??= { asked: 0, took: [] }).asked++;
for (const { c, m } of decided) (days[c.closed.slice(0, 10)] ??= { asked: 0, took: [] }).took.push(m);
console.log('day         asked  decided  median');
for (const day of Object.keys(days).sort()) {
  const { asked, took } = days[day];
  console.log(`${day}  ${String(asked).padStart(5)}  ${String(took.length).padStart(7)}  ${took.length ? span(median(took)).padStart(6) : '     -'}`);
}
if (decided.length) {
  console.log(`median ${span(median(decided.map(d => d.m)))} over ${decided.length}; longest:`);
  for (const { c, m } of decided.sort((a, b) => b.m - a.m).slice(0, 3)) console.log(`  ${span(m).padStart(6)}  ${c.props.CARD}  ${c.title}`);
}
