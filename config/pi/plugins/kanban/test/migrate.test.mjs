import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { logOf, parseOrg, renderBoard } from '../core/kanban.mjs';
import { migrate } from '../core/migrate.mjs';

const RELAY = `#+title: Relay
#+ARCHIVE: archive/%s_archive::
#+UPDATED: 2026-12-29 19:49
#+HANDLED_NOTES: n1 n2

* Ask
** NEXT 推不推 :pd:
:PROPERTIES:
:CARD:       C261229-9
:CREATED:    [2026-12-29 Tue 10:00]
:UNVERIFIED: 没跑
:RECOMMEND:  推
:AGENT:      abc
:END:
内部
** DONE 定了吗
CLOSED: [2026-12-29 Tue 13:42]
:PROPERTIES:
:CARD:       P261229-1
:CREATED:    [2026-12-29 Tue 11:00]
:UNVERIFIED: 无
:RECOMMEND:  定
:DECISION:   同意建议：定；快
:END:
:LOGBOOK:
- State "DONE"       from "NEXT"       [2026-12-29 Tue 13:42] \\\\
  原话「快」
:END:
** CXLD 不要了
CLOSED: [2026-12-29 Tue 09:00]
:PROPERTIES:
:CARD:       P261229-2
:END:
*** 子项
:PROPERTIES:
:X:          y
:END:
* Doing
** 在跑
:PROPERTIES:
:CARD:       C261229-1
:STATUS:     跑着
:AGENT:      d1
:FOO:        bar
:END:
第一行
第二行
* Queued
** 排着 :pd:keep:
DEADLINE: <2027-01-10 Sun>
:PROPERTIES:
:CARD:       C261229-2
:END:
** 派了在等
:PROPERTIES:
:CARD:       C261229-7
:AGENT:      q1
:END:
* Later
** 到日子再看
:PROPERTIES:
:CARD:       C261229-3
:DUE:        [2026-12-31 Thu]
:END:
** 交回了
:PROPERTIES:
:CARD:       C261229-4
:AGENT:      d2
:RESULT:     [2026-12-29 Tue 19:00]
:END:
** 先放着
SCHEDULED: <2027-02-01 Mon +1w>
:PROPERTIES:
:CARD:       C261229-5
:END:
* Done
** Domo 今天做完
:PROPERTIES:
:CARD:       C261229-6
:STATUS:     好了
:FINISHED:   [2026-12-29 Tue 18:00]
:END:
** 昨天做完
:PROPERTIES:
:CARD:       C261228-1
:FINISHED:   [2026-12-28 Mon 18:00]
:END:
* Unseen
** 一句话
:PROPERTIES:
:MSG:        toolu_1
:SENT:       [2026-12-29 Tue 16:49]
:END:
`;

const ARCHIVE = `#    -*- mode: org -*-


Archived entries from file /x/relay.org


* 旧卡
:PROPERTIES:
:STATUS:     删了
:FINISHED:   [2026-12-24 Thu]
:ARCHIVE_OLPATH: Done
:ARCHIVE_CATEGORY: relay
:BOARD_DAY:  2026-12-24（含 12-23）
:END:
eeed2922

* DONE 旧问题
CLOSED: [2026-12-27 Sun 10:00]
:PROPERTIES:
:CARD:       P261227-1
:RECOMMEND:  好
:DECISION:   不同意
:ARCHIVE_OLPATH: Ask
:ARCHIVE_TODO: DONE
:END:
`;

const PROJECTS = `* Career
** TODO pi-domo
路线
** TODO Personal Site
`;

const NOW = new Date(2026, 11, 29, 20, 30);
const byId = (org, top = 1) => Object.fromEntries(parseOrg(org, top).cards.filter(c => c.props.ID).map(c => [c.props.ID, c]));

test('maps the old sections to states, the old properties to the new, and each card to its project', () => {
  const { org, archive, projects, rows, counts } = migrate({ relay: RELAY, archive: ARCHIVE, projects: PROJECTS, file: '/x/kanban.org', map: { 'C261229-5': { project: 'Personal Site' } } }, NOW);
  const uuid = /:ID: {7}([0-9A-F-]{36})/.exec(projects)[1];
  assert.match(projects, new RegExp(`^\\*\\* TODO pi-domo\\n:PROPERTIES:\\n:ID: {7}${uuid}\\n:END:\\n路线\\n`, 'm'));
  assert.match(projects, /\*\* TODO Personal Site\n:PROPERTIES:\n:ID: {7}[0-9A-F-]{36}\n:END:\n$/);
  assert.match(org, /^#\+title: Kanban\n#\+TODO: HOLD\(h!\) TODO\(t!\) WAIT\(w!\) NEXT\(n!\) \| DONE\(d!\) CXLD\(c!\)\n#\+STARTUP: logdrawer\n#\+ARCHIVE: archive\/%s_archive::\n#\+UPDATED: 2026-12-29 19:49\n#\+HANDLED_NOTES: n1 n2\n\n/);
  assert.deepEqual(parseOrg(org).cards.map(c => [c.section.replace(/^\[\[id:[^\]]+\]\[(.*)\]\]$/, '$1'), c.keyword, c.title]), [
    ['pi-domo', 'NEXT', '推不推'], ['pi-domo', 'TODO', '排着'], ['pi-domo', 'DONE', 'Domo 今天做完'], ['Personal Site', 'HOLD', '先放着'],
    ['Others', 'WAIT', '在跑'], ['Others', 'WAIT', '派了在等'], ['Others', 'WAIT', '交回了'], ['Others', 'TODO', '到日子再看'], ['Unseen', '', '一句话'],
  ]);
  const c = byId(org);
  assert.deepEqual(c['C261229-9'].props, { ID: 'C261229-9', AGENT: 'abc', ASK: '推不推', RECOMMEND: '推', UNVERIFIED: '没跑' });
  assert.deepEqual(logOf(c['C261229-9']), [{ to: 'NEXT', from: '', ts: '2026-12-29 Tue 10:00', note: [] }]);
  assert.equal(c['C261229-9'].body, '内部');
  assert.deepEqual(c['C261229-1'].props, { ID: 'C261229-1', PROGRESS: '跑着', AGENT: 'd1', FOO: 'bar' });
  assert.equal(c['C261229-1'].body, '第一行\n第二行');
  assert.equal(c['C261229-3'].scheduled, '2026-12-31 Thu');
  assert.equal(c['C261229-5'].scheduled, '2027-02-01 Mon +1w');
  assert.match(org, /^\*\* TODO 排着 :keep:\nDEADLINE: <2027-01-10 Sun>\n:PROPERTIES:\n:ID: {7}C261229-2\n/m);
  assert.equal(c['C261229-2'].section, '[[id:' + uuid + '][pi-domo]]');
  assert.equal(c['C261229-4'].props.RETURNED, '[2026-12-29 Tue 19:00]');
  assert.equal(c['C261229-6'].closed, '2026-12-29 Tue 18:00');
  assert.match(org, /\* Unseen\n\*\* 一句话\n:PROPERTIES:\n:MSG:        toolu_1\n:SENT:       \[2026-12-29 Tue 16:49\]\n:END:\n$/);
  const a = byId(archive, 0);
  assert.deepEqual(Object.keys(a), ['P261227-1', 'P261229-1', 'P261229-2', 'C261228-1']);
  assert.deepEqual(logOf(a['P261229-1']), [
    { to: 'DONE', from: 'NEXT', ts: '2026-12-29 Tue 13:42', note: ['问：定了吗', '建议：定', '没验证：无', '定了：同意建议：定；快', '原话「快」'] },
    { to: 'NEXT', from: '', ts: '2026-12-29 Tue 11:00', note: [] },
  ]);
  assert.match(archive, /\n\* CXLD 不要了\n(.*\n)+?\*\* 子项\n:PROPERTIES:\n:X: {10}y\n:END:\n/);
  assert.deepEqual([a['P261229-1'].props.ARCHIVE_OLPATH, a['P261229-1'].props.ARCHIVE_TODO, a['P261229-2'].keyword], ['Ask', 'DONE', 'CXLD']);
  assert.deepEqual([a['C261228-1'].keyword, a['C261228-1'].closed, a['C261228-1'].props.ARCHIVE_OLPATH], ['DONE', '2026-12-28 Mon 18:00', 'Others']);
  const old = parseOrg(archive, 0).cards[0];
  assert.deepEqual([old.keyword, old.title, old.closed, old.props.PROGRESS, old.props.BOARD_DAY, old.props.ARCHIVE_TODO, old.body], ['DONE', '旧卡', '2026-12-24 Thu', '删了', '2026-12-24（含 12-23）', 'DONE', 'eeed2922']);
  assert.doesNotMatch(org + archive, /:(CARD|STATUS|CREATED|DUE|FINISHED|DECISION|RESULT):/);
  assert.match(archive, /^#    -\*- mode: org -\*-\n\n\nArchived entries from file \/x\/kanban\.org\n\n\n\* DONE 旧卡\n/);
  assert.deepEqual(counts, { relay: 12, archive: 5, old: 2 });
  assert.deepEqual(rows.find(r => r[0] === 'C261229-3'), ['C261229-3', 'Later', 'TODO 12-31', 'Others', 'kanban', '到日子再看']);
  assert.deepEqual(rows.find(r => r[0] === 'C261228-1').slice(2, 5), ['DONE', 'Others', 'archive']);
});

test('the picture keeps the old question cards out of 做完\'s days before', () => {
  const { org, archive } = migrate({ relay: RELAY, archive: ARCHIVE, projects: PROJECTS, file: '/x/kanban.org' }, NOW);
  const html = renderBoard(org, archive, NOW), data = JSON.parse(html.match(/var data=(.*);/)[1]);
  assert.deepEqual(JSON.parse(html.match(/,history=(.*?),holdOpen=/)[1]), [['2026-12-28', [['昨天做完', '', '']]], ['2026-12-24（含 12-23）', [['旧卡', '删了', '']]]]);
  assert.equal(data['等你'][0][0], '推不推');
});

test('a map names a project or state the rules would not, and only cards that exist', () => {
  const { org } = migrate({ relay: RELAY, archive: '', projects: PROJECTS, file: '/x/kanban.org', map: { 'C261229-2': { state: 'HOLD', scheduled: '2027-01-05' } } }, NOW);
  assert.deepEqual([byId(org)['C261229-2'].keyword, byId(org)['C261229-2'].scheduled], ['HOLD', '2027-01-05 Tue']);
  const named = byId(migrate({ relay: RELAY, archive: '', projects: PROJECTS, file: '/x/kanban.org', map: { 'C261229-9': { title: '推送' } } }, NOW).org)['C261229-9'];
  assert.deepEqual([named.keyword, named.title, named.props.ASK], ['NEXT', '推送', '推不推']);
  assert.throws(() => migrate({ relay: RELAY, archive: '', projects: PROJECTS, file: '/x/kanban.org', map: { 'C261229-2': { project: '没有' } } }, NOW), /No project named 没有 in `projects\.org`/);
});

const SCRIPT = fileURLToPath(new URL('../core/migrate.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('applies in place: backs up, writes the kanban, carries the state over, then moves relay.org away', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-mig-'));
  try {
    const org = join(dir, 'Org'), state = join(dir, 'board-hooks'), fresh = join(dir, 'kanban'), backup = join(dir, 'backup');
    mkdirSync(join(org, 'archive'), { recursive: true });
    mkdirSync(state);
    writeFileSync(join(org, 'relay.org'), RELAY);
    writeFileSync(join(org, 'archive/relay.org_archive'), ARCHIVE);
    writeFileSync(join(org, 'projects.org'), PROJECTS);
    writeFileSync(join(state, 's1.json'), '{"mark":"m","done":["a#0"]}');
    writeFileSync(join(dir, 'map.json'), '{"C9": {}}');
    assert.match(run('--org', org, '--map', join(dir, 'map.json')).stderr, /`map\.json` names cards not in `relay\.org`: C9/);
    const rehearsal = run('--org', org, '--out', join(dir, 'out'), '--now', '2026-12-29T20:30');
    assert.equal(rehearsal.status, 0);
    assert.match(rehearsal.stdout, /relay\.org 12 headings -> kanban\.org 9 \+ archive 3; old archive 2 -> 2\nprojects\.org: :ID: added to pi-domo\n$/);
    assert.deepEqual(readdirSync(join(dir, 'out')).sort(), ['archive', 'kanban.org', 'projects.org']);
    assert.equal(readFileSync(join(org, 'projects.org'), 'utf8'), PROJECTS);
    const r = run('--org', org, '--apply', '--backup', backup, '--state-from', state, '--state-to', fresh, '--now', '2026-12-29T20:30');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(org).sort(), ['archive', 'kanban.org', 'projects.org']);
    assert.deepEqual(readdirSync(join(org, 'archive')), ['kanban.org_archive']);
    assert.equal(readFileSync(join(backup, 'relay.org'), 'utf8'), RELAY);
    assert.equal(readFileSync(join(backup, 'relay.org_archive'), 'utf8'), ARCHIVE);
    assert.equal(readFileSync(join(backup, 'projects.org'), 'utf8'), PROJECTS);
    assert.equal(readFileSync(join(backup, 'state/s1.json'), 'utf8'), '{"mark":"m","done":["a#0"]}');
    assert.equal(readFileSync(join(fresh, 's1.json'), 'utf8'), '{"mark":"m","done":["a#0"]}');
    assert.match(readFileSync(join(org, 'projects.org'), 'utf8'), /pi-domo\n:PROPERTIES:\n:ID:/);
    assert.equal(parseOrg(readFileSync(join(org, 'kanban.org'), 'utf8')).cards.length, 9);
    assert.match(run('--org', org, '--out', join(dir, 'out')).stderr, /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writes nothing over a kanban already there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-mig-'));
  try {
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'relay.org'), RELAY);
    writeFileSync(join(dir, 'archive/relay.org_archive'), ARCHIVE);
    writeFileSync(join(dir, 'projects.org'), PROJECTS);
    writeFileSync(join(dir, 'kanban.org'), 'mine');
    const r = run('--org', dir, '--apply', '--backup', join(dir, 'b'), '--state-from', join(dir, 's'), '--state-to', join(dir, 't'));
    assert.match(r.stderr, /kanban\.org already exists; nothing was written\./);
    assert.equal(readFileSync(join(dir, 'kanban.org'), 'utf8'), 'mine');
    assert.ok(existsSync(join(dir, 'relay.org')) && !existsSync(join(dir, 'b')) && !existsSync(join(dir, 'archive/kanban.org_archive')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
