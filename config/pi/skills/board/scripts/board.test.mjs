import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ackCard, addCard, addUnseen, agentEvent, answer, markHandled, markSeen, missingCards, archivePath, ask, defaultTab, escapeHtml, listCards, listPending, orgStamp, parseOrg, renderBoard, replyPrompt, rollover, setCard, similar, withdraw } from './board.mjs';

const RELAY = `#+title: Relay
#+ARCHIVE: archive/%s_archive::
#+UPDATED: 2026-12-24 19:50
#+HANDLED_NOTES: m1-1  m1-2

* Ask
** NEXT BotFather 贴不贴 </script><b> :tg:
:PROPERTIES:
:CARD:       P261224-1
:CREATED:    [2026-12-24 Thu 09:00]
:UNVERIFIED: 无
:RECOMMEND:  贴
:END:
内部
** DONE 定了
CLOSED: [2026-12-24 Thu 10:00]
:PROPERTIES:
:DECISION:   用新版
:END:
秘密
** CXLD 撤了
CLOSED: [2026-12-24 Thu 11:00]
* Doing
** 桥补 显示 :pi:
:PROPERTIES:
:STATUS:     写完，a | b
:END:
128f5559
** 只有事
*** 子标题不是卡
* Queued
* Later
* Done
** 迁移收尾
:PROPERTIES:
:STATUS:     删了
:FINISHED:   [2026-12-24 Thu 18:00]
:END:
`;

const ARCHIVE = `#    -*- mode: org -*-


Archived entries from file /x/relay.org


* 迁移
:PROPERTIES:
:STATUS:     删了
:FINISHED:   [2026-12-23 Wed 18:00]
:ARCHIVE_OLPATH: Done
:END:
eeed2922

* DONE 定了旧事
CLOSED: [2026-12-22 Tue 10:00]
:PROPERTIES:
:DECISION:   不进历史
:ARCHIVE_OLPATH: Ask
:END:
`;

const NOW = new Date(2026, 11, 24, 20, 5);
const dataOf = html => JSON.parse(html.match(/var data=(.*);/)[1]);
const scriptOf = html => html.match(/<script>([\s\S]*)<\/script>/)[1];

test('parses the keywords and the cards under the sections, with their drawers, CLOSED, tags, and bodies', () => {
  const { keywords, cards } = parseOrg(RELAY);
  assert.equal(keywords.UPDATED, '2026-12-24 19:50');
  assert.equal(keywords.HANDLED_NOTES, 'm1-1  m1-2');
  assert.deepEqual(cards.map(c => [c.section, c.keyword, c.title]), [
    ['Ask', 'NEXT', 'BotFather 贴不贴 </script><b>'], ['Ask', 'DONE', '定了'], ['Ask', 'CXLD', '撤了'],
    ['Doing', '', '桥补 显示'], ['Doing', '', '只有事'], ['Done', '', '迁移收尾'],
  ]);
  assert.deepEqual(cards[0].tags, ['tg']);
  assert.equal(cards[0].props.RECOMMEND, '贴');
  assert.equal(cards[0].body, '内部');
  assert.equal(cards[1].closed, '2026-12-24 Thu 10:00');
  assert.equal(cards[4].body, '');
  assert.equal(RELAY.split('\n').slice(cards[4].start, cards[4].end).join('\n'), '** 只有事\n*** 子标题不是卡');
  assert.deepEqual(parseOrg(ARCHIVE, 0).cards.map(c => [c.keyword, c.title, c.props.ARCHIVE_OLPATH]), [['', '迁移', 'Done'], ['DONE', '定了旧事', 'Ask']]);
  assert.equal(archivePath('/x/relay.org', RELAY), '/x/archive/relay.org_archive');
  assert.equal(archivePath('/x/relay.org', ''), '/x/relay.org_archive');
  assert.equal(orgStamp(NOW), '2026-12-24 Thu 20:05');
});

test('renders the tabs from keywords and sections, statuses and decisions in, bodies and CXLD out', () => {
  const html = renderBoard(RELAY);
  const data = dataOf(html);
  assert.deepEqual(Object.keys(data), ['等你', '在做', '排队', '等我', '今天做完', '已定']);
  assert.deepEqual(data['等你'], [['BotFather 贴不贴 </script><b>', '', 'P261224-1', '贴', '无']]);
  assert.deepEqual(data['在做'], [['桥补 显示', '写完，a | b'], ['只有事', '']]);
  assert.deepEqual(data['今天做完'], [['迁移收尾', '删了']]);
  assert.deepEqual(data['已定'], [['定了', '用新版']]);
  assert.doesNotMatch(html, /128f5559|内部|秘密|撤了|子标题|<html|<body|<head/);
  assert.match(html, />12-24 19:50</);
});

test('adds a 历史 tab of the archived Done cards by day, newest first, at most 30 days', () => {
  const html = renderBoard(RELAY, ARCHIVE);
  assert.deepEqual(dataOf(html)['历史'], [['2026-12-23', [['迁移', '删了']]]]);
  assert.doesNotMatch(html, /eeed2922|不进历史/);
  assert.equal(Object.keys(dataOf(renderBoard(RELAY, '#    -*- mode: org -*-\n'))).length, 6);
  const days = Array.from({ length: 31 }, (_, i) => `* 事${i}\n:PROPERTIES:\n:FINISHED: [2026-11-${String(i + 1).padStart(2, '0')} Mon 10:00]\n:ARCHIVE_OLPATH: Done\n:END:\n`).join('');
  assert.equal(dataOf(renderBoard(RELAY, days))['历史'].length, 30);
  assert.doesNotThrow(() => new Function(scriptOf(html)));
  assert.doesNotMatch(scriptOf(html), /\.open=/);
});

test('asks under Ask with every field filled, numbering the day\'s cards, and points at like-titled decisions', () => {
  const added = ask(RELAY, ARCHIVE, { title: '定了', recommend: '用', unverified: '无', note: 'x', tag: ['pd'] }, NOW);
  assert.equal(added.id, 'P261224-2');
  assert.deepEqual(added.similar, ['2026-12-24 已定 | 定了 | 用新版', '2026-12-22 已定 | 定了旧事 | 不进历史']);
  assert.match(added.org, /^#\+UPDATED: 2026-12-24 20:05$/m);
  assert.match(added.org, /\n秘密\n\*\* CXLD 撤了\nCLOSED: \[2026-12-24 Thu 11:00\]\n\*\* NEXT 定了 :pd:\n:PROPERTIES:\n:CARD: {7}P261224-2\n:CREATED: {4}\[2026-12-24 Thu 20:05\]\n:UNVERIFIED: 无\n:RECOMMEND: {2}用\n:END:\nx\n\* Doing\n/);
  assert.deepEqual(parseOrg(added.org).cards.filter(c => c.keyword === 'NEXT').map(c => c.props.CARD), ['P261224-1', 'P261224-2']);
  assert.equal(ask(RELAY, '', { title: '换主题色', recommend: 'b', unverified: '无' }, NOW).similar.length, 0);
  assert.throws(() => ask(RELAY, '', { title: 'a', recommend: ' ' }, NOW), /missing --recommend, --unverified/);
  assert.throws(() => ask(RELAY, '', { title: 'a', recommend: 'b', unverified: '无', tag: ['a b'] }, NOW), /--tag/);
  assert.throws(() => ask('* Doing\n', '', { title: 'a', recommend: 'b', unverified: '无' }, NOW), /no "\* Ask" heading/);
  assert.equal(listPending(added.org), 'P261224-1  BotFather 贴不贴 </script><b>  建议：贴\nP261224-2  定了  建议：用');
  assert.ok(similar('Telegram 迁移', 'telegram迁移收尾') && !similar('看板', '桥'));
});

test('answers a card into DONE with what was decided, CLOSED, and the user\'s words in the LOGBOOK', () => {
  const org = answer(RELAY, 'P261224-1', { option: '同意建议', text: '贴吧' }, NOW);
  assert.match(org, /\*\* DONE BotFather 贴不贴 <\/script><b> :tg:\nCLOSED: \[2026-12-24 Thu 20:05\]\n:PROPERTIES:\n(.*\n){4}:DECISION: {3}同意建议：贴；贴吧\n:END:\n:LOGBOOK:\n- State "DONE" {7}from "NEXT" {7}\[2026-12-24 Thu 20:05\] \\\\\n {2}原话「贴吧」\n:END:\n内部\n/);
  const card = parseOrg(org).cards[0];
  assert.deepEqual([card.keyword, card.closed, card.props.DECISION, card.body], ['DONE', '2026-12-24 Thu 20:05', '同意建议：贴；贴吧', '内部']);
  assert.deepEqual(dataOf(renderBoard(org))['已定'][0], ['BotFather 贴不贴 </script><b>', '同意建议：贴；贴吧']);
  assert.match(answer(RELAY, 'P261224-1', { option: '不同意' }, NOW), /原话「不同意」/);
  assert.throws(() => answer(RELAY, 'P9', { option: '同意建议' }, NOW), /no pending card P9/);
  assert.throws(() => answer(RELAY, 'P261224-1', {}, NOW), /--option \(one of 同意建议, 不同意, 再讲讲\) or --text/);
  assert.throws(() => answer(RELAY, 'P261224-1', { option: '全关掉' }, NOW), /must be one of/);
});

test('reads drawers and planning where Org does, keeping SCHEDULED when closing and a body\'s lookalike drawer out', () => {
  const scheduled = RELAY.replace(':CARD:       P261224-1', ':CARD:       P261224-1').replace('** NEXT BotFather 贴不贴 </script><b> :tg:\n', '** NEXT BotFather 贴不贴 </script><b> :tg:\nSCHEDULED: <2026-12-26 Sat>\n');
  assert.equal(parseOrg(scheduled).cards[0].props.CARD, 'P261224-1');
  const closed = answer(scheduled, 'P261224-1', { option: '不同意' }, NOW);
  assert.match(closed, /:tg:\nCLOSED: \[2026-12-24 Thu 20:05\] SCHEDULED: <2026-12-26 Sat>\n:PROPERTIES:\n:CARD:/);
  assert.deepEqual([parseOrg(closed).cards[0].closed, parseOrg(closed).cards[0].props.CARD], ['2026-12-24 Thu 20:05', 'P261224-1']);
  const logged = RELAY.replace('内部\n', ':LOGBOOK:\n- Note taken on [2026-12-24 Thu 09:30]\n:END:\n内部\n');
  assert.match(answer(logged, 'P261224-1', { option: '不同意' }, NOW), /:END:\n:LOGBOOK:\n- State "DONE" .*\n {2}原话「不同意」\n- Note taken on/);
  const lower = RELAY.replace(':PROPERTIES:\n:STATUS:     删了', ':properties:\n:STATUS:     删了').replace(':FINISHED:   [2026-12-24 Thu 18:00]\n:END:', ':FINISHED:   [2026-12-24 Thu 18:00]\n:end:');
  assert.equal(parseOrg(lower).cards.at(-1).props.FINISHED, '[2026-12-24 Thu 18:00]');
  assert.match(rollover(lower, new Date(2026, 11, 25)).archived, /^\* 迁移收尾\n:properties:\n(.*\n)+?:ARCHIVE_TIME:/m);
  assert.match(answer(RELAY, 'P261224-1', { text: '先别贴\n下周再说' }, NOW), /原话「先别贴\n {2}下周再说」\n:END:/);
  const pasted = answer(RELAY, 'P261224-1', { text: '照这个\n:PROPERTIES:\n:END:\n就行' }, NOW);
  assert.match(pasted, /原话「照这个\n {2},:PROPERTIES:\n {2},:END:\n {2}就行」\n:END:\n内部\n/);
  assert.equal(parseOrg(pasted).cards[0].body, '内部');
  const lookalike = RELAY.replace('128f5559\n', '128f5559\n:PROPERTIES:\n:STATUS: internal-only\n:END:\n');
  assert.doesNotMatch(renderBoard(lookalike), /internal-only/);
  const active = RELAY.replace(':FINISHED:   [2026-12-24 Thu 18:00]', ':FINISHED:   <2026-12-24 Thu>');
  assert.deepEqual(dataOf(renderBoard(...Object.values(rollover(active, new Date(2026, 11, 25))))).今天做完, []);
});

test('rolls the cards finished before today into the archive as org-archive-subtree does, stamping the unstamped', () => {
  const doneLater = RELAY.replace('* Done\n', '* Done\n** 刚做完\n');
  const { org, archived } = rollover(doneLater, new Date(2026, 11, 25, 8, 0));
  assert.deepEqual(parseOrg(org).cards.map(c => c.title), ['BotFather 贴不贴 </script><b>', '桥补 显示', '只有事', '刚做完']);
  assert.match(org, /\*\* 刚做完\n:PROPERTIES:\n:FINISHED: {3}\[2026-12-25 Fri 08:00\]\n:END:/);
  assert.deepEqual(parseOrg(archived, 0).cards.map(c => [c.level, c.keyword, c.title, c.props.ARCHIVE_OLPATH, c.props.ARCHIVE_TODO]), [
    [1, 'DONE', '定了', 'Ask', 'DONE'], [1, 'CXLD', '撤了', 'Ask', 'CXLD'], [1, '', '迁移收尾', 'Done', undefined],
  ]);
  assert.match(archived, /^\* DONE 定了\nCLOSED: \[2026-12-24 Thu 10:00\]\n:PROPERTIES:\n:DECISION: {3}用新版\n:ARCHIVE_TIME: 2026-12-25 Fri 08:00\n:ARCHIVE_FILE: ~\/Documents\/Org\/relay\.org\n:ARCHIVE_OLPATH: Ask\n:ARCHIVE_CATEGORY: relay\n:ARCHIVE_TODO: DONE\n:END:\n秘密\n\n\* CXLD 撤了\nCLOSED: \[2026-12-24 Thu 11:00\]\n:PROPERTIES:\n/);
  assert.deepEqual(dataOf(renderBoard(org, archived))['历史'], [['2026-12-24', [['迁移收尾', '删了']]]]);
  const deep = rollover(RELAY + '*** 细节\n', new Date(2026, 11, 25)).archived;
  assert.match(deep, /\* 迁移收尾\n(.*\n)+?:END:\n\*\* 细节\n/);
  assert.equal(rollover(RELAY, NOW).archived, '');
});

test('keeps card notes only in the visual\'s saved state, dropping the ids already handled', () => {
  const script = scriptOf(renderBoard(RELAY));
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /var handled=\["m1-1","m1-2"\];/);
  assert.match(script, /if\(handled\.indexOf\(n\.id\)<0\)notes\[[^\]]+\]=n;else done=true;/);
  assert.equal(script.match(/setWidgetState/g).length, 1);
  assert.match(script, /setWidgetState\(\{modelContent:all\.length\?\{board_notes:all\}:null\}\)/);
  assert.match(script, /if\(r\[2\]\)\{n\.ref=r\[2\];n\.choice=prev&&prev\.choice\|\|'';\}/);
  assert.match(script, /if\(n\.text\|\|n\.choice\)notes\[key\]=n;else delete notes\[key\];/);
  assert.match(script, /b\.onclick=function\(e\)\{e\.stopPropagation\(\);if\(!notes\[key\]\|\|notes\[key\]\.choice!==a\)put\(key,r,k,\{choice:a\},mark\);\};/);
  assert.match(script, /var ANSWERS=\["同意建议","不同意","再讲讲"\];/);
  assert.match(script, /b\.title=a;b\.setAttribute\('aria-label',a\);/);
  assert.equal(script.match(/save\(/g).length, 5);
  assert.doesNotMatch(script, /fetch\(|XMLHttpRequest|WebSocket|localStorage/);
});

test('sends the unsent notes as one follow-up, only from 发送, and only where the host has follow-ups', () => {
  assert.equal(replyPrompt([
    { card: '推不推 </script>', choice: '同意建议', text: '' }, { card: '改不改', choice: '不同意', text: '要 B' }, { card: '再说', choice: '再讲讲', text: '' },
    { card: '标签', choice: '', text: '先放着\n再说' }, { card: '一二三四五六七八九十一二三四五六七八九十一二三四五', choice: '同意建议', text: '' },
  ]), '✓ 推不推 </script>\n✗ 改不改：要 B\n? 再说\n· 标签：先放着 再说\n✓ 一二三四五六七八九十一二三四五六七八九十一二三四…');
  const script = scriptOf(renderBoard(RELAY));
  assert.equal(script.match(/sendFollowUpMessage\(/g).length, 1);
  assert.match(script, /sendBtn\.onclick=function\(e\)\{\n\s*e\.stopPropagation\(\);\n.*\n\s*if\(!\(navigator\.userActivation&&navigator\.userActivation\.isActive\)\)\{[^\n]*(\n.*){2}\n\s*var batch=unsent\(\);\n\s*if\(!batch\.length\)return bar\(\);\n\s*window\.openai\.sendFollowUpMessage\(\{prompt:replyPrompt\(batch\),title:'提交看板回复',context:\{board_notes:batch\}\}\);/);
  assert.match(script, /canSend=!!\(window\.openai&&typeof window\.openai\.sendFollowUpMessage==='function'\)/);
  assert.match(script, /sendBar\.style\.display=canSend&&/);
});

test('escapes cells so they cannot leave the script', () => {
  const html = renderBoard(RELAY);
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.match(html, /\\u003c\/script>\\u003cb>/);
  assert.equal(dataOf(html)['等你'][0][0], 'BotFather 贴不贴 </script><b>');
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.match(renderBoard('#+UPDATED: <i>\n'), />&lt;i&gt;</);
});

test('opens 等你 when the user has something to decide, else 在做', () => {
  assert.equal(defaultTab({ '等你': [['a', 'b']] }), '等你');
  assert.equal(defaultTab({ '等你': [] }), '在做');
  assert.match(renderBoard(RELAY), /cur="等你"/);
  assert.match(renderBoard(RELAY.replace('** NEXT', '** CXLD')), /cur="在做"/);
});

// Runs the script, keeping stdout and stderr apart.
const cli = (dir, file) => (...args) => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./board.mjs', import.meta.url)), '--file', file, ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status) throw Object.assign(new Error(r.stderr), { stderr: r.stderr });
  return r;
};
// RELAY with its cards closed and finished today, so nothing is due for the archive yet.
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
const RELAY_TODAY = RELAY.replaceAll('2026-12-24', today);

test('CLI renders, asks, lists, answers, and keeps cards in relay.org and its archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  try {
    const file = join(dir, 'relay.org'), full = cli(dir, file), run = (...args) => full(...args).stdout;
    writeFileSync(file, RELAY_TODAY);
    assert.equal(run('--out', 'out.html'), `${realpathSync(dir)}/out.html\n`);
    assert.equal(readFileSync(join(dir, 'out.html'), 'utf8'), renderBoard(RELAY_TODAY));
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'archive/relay.org_archive'), ARCHIVE);
    const temp = run().trim();
    try {
      assert.match(temp, /^\/.*board-.*\/board\.html$/);
      assert.equal(readFileSync(temp, 'utf8'), renderBoard(RELAY_TODAY, ARCHIVE));
    } finally {
      rmSync(join(temp, '..'), { recursive: true, force: true });
    }
    assert.match(run('ask', '--title', '定了', '--recommend', '好', '--unverified', '无', '--tag', 'pd'), new RegExp(`^P\\d{6}-1\\nLike-titled cards[^\\n]*\\n {2}${today} 已定 \\| 定了 \\| 用新版\\n`));
    assert.match(run('list'), /^P261224-1  BotFather[^\n]*\nP\d{6}-1  定了  建议：好\n$/);
    assert.equal(run('answer', 'P261224-1', '--option', '不同意'), 'P261224-1 is DONE\n');
    const id = run('card', 'add', 'Queued', '--title', '排一个', '--status', '等前一个').trim();
    assert.match(id, /^C\d{6}-1$/);
    assert.equal(run('card', 'set', id, '--to', 'Doing'), `${id} changed\n`);
    assert.equal(run('card', 'done', id), `${id} is in Done\n`);
    assert.match(run('card', 'list'), new RegExp(`${id}  Done  排一个  等前一个`));
    assert.throws(() => run('card', 'move', id), e => /usage/.test(e.stderr));
    assert.equal(run('handled', 'm9'), '1 marked handled\n');
    assert.throws(() => run('handled'), e => /usage/.test(e.stderr));
    const hid = run('card', 'add', 'Doing', '--title', '帮手的事', '--agent', 'worker-1').trim();
    assert.equal(run('agent', 'missing', 'aa11bb22:worker-1', 'cc33:other'), 'cc33:other\n');
    assert.equal(run('agent', 'result', 'aa11bb22', 'worker-1'), `${hid}\n`);
    assert.equal(run('agent', 'sent', 'zz99', 'nobody'), '\n');
    assert.match(run('card', 'list'), new RegExp(`${hid}  Later  帮手的事`));
    assert.equal(run('card', 'ack', hid), `${hid} changed\n`);
    assert.match(run('ask', '--on', hid, '--recommend', '好', '--unverified', '无'), new RegExp(`^${hid}\n$`));
    run('unseen', 'add', '--msg', 'call_9', '--text', '你好');
    assert.equal(run('seen', 'call_9'), '1 marked seen\n');
    assert.throws(() => run('agent', 'sent'), e => /usage/.test(e.stderr));
    assert.throws(() => run('unseen', 'add', 'x'), e => /usage/.test(e.stderr));
    assert.match(run('rollover'), /^0 archived to .*\/archive\/relay\.org_archive\n$/);
    assert.equal(readFileSync(join(dir, 'archive/relay.org_archive'), 'utf8'), ARCHIVE);
    assert.throws(() => run('--thread', 'x'), e => /thread/.test(e.stderr));
    assert.throws(() => run('answer'), e => /usage/.test(e.stderr));
    assert.throws(() => run('ask', '--title', 'a', '--recommend', 'b', '--unverified', '无', '--option', 'X'), e => /usage/.test(e.stderr));
    assert.throws(() => run('ask', '--title', 'a'), e => /missing --recommend/.test(e.stderr));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archives on its own: any command a day later moves what finished before today, once, saying so on stderr', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  try {
    const file = join(dir, 'relay.org'), run = cli(dir, file), archive = join(dir, 'archive/relay.org_archive');
    writeFileSync(file, RELAY_TODAY);
    const quiet = run('list');
    assert.deepEqual([quiet.stdout, quiet.stderr], [listPending(RELAY_TODAY) + '\n', '']);
    assert.equal(readFileSync(file, 'utf8'), RELAY_TODAY);
    assert.ok(!existsSync(archive));
    writeFileSync(file, RELAY);
    const listed = run('list');
    assert.deepEqual([listed.stdout, listed.stderr], [listPending(RELAY) + '\n', '3 archived\n']);
    const moved = readFileSync(file, 'utf8');
    assert.deepEqual(parseOrg(moved).cards.map(c => c.title), ['BotFather 贴不贴 </script><b>', '桥补 显示', '只有事']);
    assert.match(readFileSync(archive, 'utf8'), /^# {4}-\*- mode: org -\*-\n\n\nArchived entries from file .*relay\.org\n\n\n\* DONE 定了\n/);
    assert.equal(parseOrg(readFileSync(archive, 'utf8'), 0).cards.length, 3);
    assert.doesNotMatch(moved, /^#\+UPDATED: (?!2026-12-24 19:50)/m);
    const again = run('--out', 'out.html');
    assert.deepEqual([again.stdout, again.stderr], [`${realpathSync(dir)}/out.html\n`, '']);
    assert.equal(readFileSync(file, 'utf8'), moved);
    assert.deepEqual(readdirSync(dir).sort(), ['archive', 'out.html', 'relay.org']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('counts the decision cards asked per day and how long each took to decide', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  const node = (name, ...args) => execFileSync(process.execPath, [fileURLToPath(new URL(name, import.meta.url)), ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  try {
    const two = ask(RELAY, '', { title: '另一件', recommend: 'b', unverified: '无' }, new Date(2026, 11, 24, 19, 0)).org;
    writeFileSync(join(dir, 'relay.org'), answer(answer(two, 'P261224-1', { option: '同意建议' }, NOW), 'P261224-2', { option: '不同意' }, NOW));
    assert.equal(node('stats.mjs', '--file', join(dir, 'relay.org')), ['day         asked  decided  median', '2026-12-24      2        2   6h05m', 'median 6h05m over 2; longest:', '  11h05m  P261224-1  BotFather 贴不贴 </script><b>', '   1h05m  P261224-2  另一件', ''].join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps the plain cards by command: add under a section, change, move, finish, list, and withdraw an ask', () => {
  const added = addCard(RELAY, ARCHIVE, 'Later', { title: '复查新插件', status: '看是否稳定', note: '旧 token 在 env', tag: ['tg'], due: '2026-12-31' }, NOW);
  assert.equal(added.id, 'C261224-1');
  assert.match(added.org, /\* Later\n\*\* 复查新插件 :tg:\n:PROPERTIES:\n:CARD: {7}C261224-1\n:STATUS: {5}看是否稳定\n:DUE: {8}\[2026-12-31 Thu\]\n:END:\n旧 token 在 env\n\* Done\n/);
  assert.deepEqual(dataOf(renderBoard(added.org))['等我'], [['复查新插件', '看是否稳定 · 12-31 再查']]);
  assert.doesNotMatch(renderBoard(added.org), /旧 token/);
  assert.throws(() => addCard(RELAY, '', 'Done', { title: 'a' }, NOW), /one of Doing, Queued, Later/);
  assert.throws(() => addCard(RELAY, '', 'Doing', { title: ' ' }, NOW), /needs --title/);
  assert.throws(() => addCard(RELAY, '', 'Later', { title: 'a', due: '12-31' }, NOW), /--due is a date/);
  assert.throws(() => addCard(RELAY, '', 'Later', { title: 'a', due: '2026-02-30' }, NOW), /--due is a date/);
  assert.throws(() => addCard(RELAY, '', 'Doing', { title: 'NEXT steps' }, NOW), /cannot start with NEXT/);
  const moved = setCard(added.org, 'C261224-1', { status: '开始查了', note: '换了新说法', to: 'Doing' }, NOW);
  const card = parseOrg(moved).cards.find(c => c.props.CARD === 'C261224-1');
  assert.deepEqual([card.section, card.props.STATUS, card.props.DUE, card.body], ['Doing', '开始查了', '[2026-12-31 Thu]', '换了新说法']);
  assert.deepEqual(dataOf(renderBoard(moved))['在做'].at(-1), ['复查新插件', '开始查了']);
  const done = setCard(moved, 'C261224-1', { status: '稳定', done: true }, NOW);
  assert.deepEqual(parseOrg(done).cards.filter(c => c.section === 'Done').map(c => [c.title, c.props.STATUS, c.props.FINISHED]), [['迁移收尾', '删了', '[2026-12-24 Thu 18:00]'], ['复查新插件', '稳定', '[2026-12-24 Thu 20:05]']]);
  assert.throws(() => setCard(RELAY, 'C9', {}, NOW), /no card C9/);
  assert.throws(() => setCard(added.org, 'C261224-1', { to: 'Done' }, NOW), /--to takes one of/);
  assert.match(listCards(added.org), /^\(no id\)  Doing  桥补 显示  写完，a \| b\n(.*\n)*C261224-1  Later  复查新插件  看是否稳定$/m);
  const dropped = withdraw(RELAY, 'P261224-1', NOW);
  assert.match(dropped, /\*\* CXLD BotFather 贴不贴 <\/script><b> :tg:\nCLOSED: \[2026-12-24 Thu 20:05\]\n/);
  assert.deepEqual(dataOf(renderBoard(dropped))['等你'], []);
  assert.throws(() => withdraw(RELAY, 'P9', NOW), /no pending card P9/);
  assert.match(markHandled(RELAY, ['m1-2', 'm3'], NOW), /^#\+HANDLED_NOTES: m1-1 m1-2 m3$/m);
  const many = markHandled(RELAY, Array.from({ length: 60 }, (_, i) => `n${i}`), NOW);
  assert.equal(parseOrg(many).keywords.HANDLED_NOTES.split(' ').length, 50);
  assert.match(markHandled(RELAY, ['m3', 'm3', 'm1-1'], NOW), /^#\+HANDLED_NOTES: m1-2 m3 m1-1$/m);
  assert.match(many, /#\+HANDLED_NOTES: n10 .* n59$/m);
});

test('writes one command at a time, keeps the file\'s mode and link, and archives a card once across a retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  try {
    const file = join(dir, 'relay.org'), script = fileURLToPath(new URL('./board.mjs', import.meta.url));
    writeFileSync(file, RELAY_TODAY);
    const asks = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((done, fail) => {
      const p = spawn(process.execPath, [script, '--file', file, 'ask', '--title', `并发${i}`, '--recommend', 'b', '--unverified', '无']);
      let out = '';
      p.stdout.on('data', d => out += d);
      p.on('close', code => code ? fail(new Error(`exit ${code}`)) : done(out.trim()));
    })));
    assert.equal(new Set(asks).size, 5);
    assert.deepEqual(parseOrg(readFileSync(file, 'utf8')).cards.filter(c => c.title.startsWith('并发')).length, 5);
    chmodSync(file, 0o600);
    const link = join(dir, 'link.org');
    symlinkSync(file, link);
    execFileSync(process.execPath, [script, '--file', link, 'card', 'add', 'Doing', '--title', '经链接'], { encoding: 'utf8' });
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, RELAY);
    execFileSync(process.execPath, [script, '--file', link, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    assert.ok(existsSync(join(dir, 'archive/relay.org_archive')) && !existsSync(join(dir, 'archive/link.org_archive')));
    const target = join(dir, 'kept.org_archive');
    writeFileSync(target, ARCHIVE);
    rmSync(join(dir, 'archive/relay.org_archive'));
    symlinkSync(target, join(dir, 'archive/relay.org_archive'));
    writeFileSync(file, RELAY);
    execFileSync(process.execPath, [script, '--file', file, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    assert.ok(lstatSync(join(dir, 'archive/relay.org_archive')).isSymbolicLink());
    assert.equal(parseOrg(readFileSync(target, 'utf8'), 0).cards.length, 5);
    rmSync(join(dir, 'archive'), { recursive: true });
    const yesterday = RELAY.replace(':DECISION:   用新版', ':CARD:       P261224-7\n:DECISION:   用新版');
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'archive/relay.org_archive'), rollover(yesterday).archived);
    writeFileSync(file, yesterday);
    execFileSync(process.execPath, [script, '--file', file, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    const archived = parseOrg(readFileSync(join(dir, 'archive/relay.org_archive'), 'utf8'), 0).cards;
    assert.deepEqual(archived.map(c => c.title), ['定了', '撤了', '迁移收尾', '撤了', '迁移收尾']);
    assert.equal(archived.filter(c => c.props.CARD === 'P261224-7').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('moves a helper\'s card by its events: work handed out, a result handed back with its timer, and the assistant\'s answer to it', () => {
  const at = (h, m = 0) => new Date(2026, 11, 24, h, m);
  const { org, id } = addCard(RELAY, '', 'Doing', { title: '查 Telegram', agent: 'tg-check' }, at(10));
  assert.match(org, /\*\* 查 Telegram\n:PROPERTIES:\n:CARD: {7}C261224-1\n:AGENT: {6}tg-check\n:END:/);
  const back = agentEvent(org, 'result', 'b061217c9a', 'tg-check', {}, at(10, 5));
  const card = c => parseOrg(c).cards.find(x => x.props.CARD === id);
  assert.deepEqual([card(back).section, card(back).props.RESULT], ['Later', '[2026-12-24 Thu 10:05]']);
  assert.deepEqual(dataOf(renderBoard(back, '', at(10, 30)))['等我'][0], ['查 Telegram', '', '', '', '', '25 分钟前交回', false]);
  assert.deepEqual(dataOf(renderBoard(back, '', at(11, 20)))['等我'][0].slice(5), ['1 小时 15 分钟前交回', true]);
  assert.equal(card(agentEvent(back, 'ack', 'b061217c9a', 'tg-check', {}, at(11))).props.RESULT, undefined);
  assert.equal(card(ackCard(back, id, at(11))).props.RESULT, undefined);
  assert.equal(card(setCard(back, id, { status: '在看' }, at(11))).props.RESULT, undefined);
  const again = agentEvent(back, 'sent', 'b061217c9a', 'tg-check', { queued: true }, at(11));
  assert.deepEqual([card(again).section, card(again).props.RESULT], ['Queued', undefined]);
  assert.equal(card(agentEvent(again, 'sent', 'b061217c9a', 'tg-check', {}, at(11))).section, 'Doing');
  const byId = setCard(again, id, { agent: 'b061217c' }, at(11));
  assert.equal(card(agentEvent(byId, 'result', 'b061217c9a', '', {}, at(11))).section, 'Later');
  const byFull = setCard(again, id, { agent: 'b061217c-9a00-4bbb' }, at(11));
  assert.equal(card(agentEvent(byFull, 'result', 'b061217c', '', {}, at(11))).section, 'Later');
  assert.equal(card(agentEvent(byFull, 'result', 'b061', '', {}, at(11))).section, 'Queued');
  assert.equal(agentEvent(RELAY, 'result', 'nobody', 'nobody', {}, at(11)), RELAY);
  assert.deepEqual(missingCards(org, ['b061217c9a:tg-check', 'ff00:other', 'ab12cd34ef']), ['ff00:other', 'ab12cd34ef']);
  const two = addCard(addCard(RELAY, '', 'Doing', { title: '甲', agent: 'abcdef12' }, at(10)).org, '', 'Doing', { title: '乙', agent: 'abcdef12-9999' }, at(10)).org;
  const titleOf = o => parseOrg(o).cards.find(c => c.props.RESULT)?.title;
  assert.equal(titleOf(agentEvent(two, 'result', 'abcdef12', '', {}, at(11))), '甲');
  assert.equal(titleOf(agentEvent(two, 'result', 'abcdef12-9999-0000', '', {}, at(11))), '乙');
  assert.equal(agentEvent(two, 'result', 'abcdef', '', {}, at(11)), two);
  const asked = ask(back, '', { on: id, recommend: '先停', unverified: '无' }, at(12)).org;
  assert.match(asked, /\*\* NEXT 查 Telegram\n:PROPERTIES:\n:CARD: {7}C261224-1\n:AGENT: {6}tg-check\n:CREATED: {4}\[2026-12-24 Thu 12:00\]\n:UNVERIFIED: 无\n:RECOMMEND: {2}先停\n:END:/);
  assert.equal(card(asked).section, 'Ask');
  assert.equal(parseOrg(asked).cards.filter(c => c.title === '查 Telegram').length, 1);
  assert.equal(agentEvent(asked, 'result', 'b061217c9a', 'tg-check', {}, at(13)), asked);
  assert.deepEqual(missingCards(asked, ['b061217c9a:tg-check']), []);
  assert.throws(() => ask(RELAY, '', { on: 'C9', recommend: 'a', unverified: '无' }, at(12)), /No open card C9/);
});

test('lists messages to the user that may have gone unseen, until the user says they saw them', () => {
  const at = new Date(2026, 11, 24, 21, 30);
  const one = addUnseen(RELAY, 'call_1', '第一句话很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长\n第二行', at);
  assert.match(one, /\n\* Unseen\n\*\* 第一句话(很长){18}…\n:PROPERTIES:\n:MSG: {8}call_1\n:SENT: {7}\[2026-12-24 Thu 21:30\]\n:END:\n?$/);
  assert.equal(addUnseen(one, 'call_1', '又一次', at), one);
  const two = addUnseen(one, 'call_2', '另一条', at);
  assert.match(renderBoard(two, '', at), /var unseen=\[\["call_1","21:30","第一句话(很长){18}…"\],\["call_2","21:30","另一条"\]\]/);
  assert.match(renderBoard(two, '', new Date(2026, 11, 25)), /\["call_2","12-24 21:30","另一条"\]/);
  const quoted = addUnseen(RELAY, 'call_4', ':codex-annotation{index="1"} 好。现在 Domo 那边', at);
  assert.match(renderBoard(quoted, '', at), /var unseen=\[\["call_4","21:30","好。现在 Domo 那…"\]\]/);
  assert.match(renderBoard(quoted, '', at), /UNSEEN='没看到'/);
  assert.doesNotMatch(renderBoard(quoted, '', at), /id="unseen"|可能没看到/);
  assert.doesNotMatch(listCards(two), /另一条/);
  assert.equal(parseOrg(markSeen(two, ['call_1', 'call_2'], at)).cards.filter(c => c.section === 'Unseen').length, 0);
  assert.equal(replyPrompt([{ card: '另一条', choice: '', text: '', seen: 'call_2' }]), '· 看到了：另一条');
  assert.throws(() => addUnseen(RELAY, '', 'x', at), /`--msg` and `--text` are required for `unseen add`\./);
  const todo = addUnseen(RELAY, 'call_3', 'NEXT 先做这个', at);
  assert.deepEqual(parseOrg(todo).cards.filter(x => x.section === 'Unseen').map(x => [x.keyword, x.title]), [['', '\u2060NEXT 先做这个']]);
});

test('folds each card to a two-line title and one-line status and recommendation, whole once tapped, what is not verified always whole', () => {
  const html = renderBoard(RELAY);
  assert.match(html, /\.bd \.fold \.tt\{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden\}/);
  assert.match(html, /\.bd \.fold \.sub,\.bd \.fold \.rec\{white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(html, /\.bd \.rec,\.bd \.unv\{margin-top:3px\}/);
  const script = scriptOf(html);
  assert.match(script, /d\.className='card fold'/);
  assert.match(script, /t\.className='tt'/);
  assert.match(script, /d\.classList\.remove\('fold'\);d\.appendChild\(editor/);
  assert.match(script, /f\.remove\(\);d\.classList\.add\('fold'\);/);
  assert.doesNotMatch(script, /'two'/);
});
