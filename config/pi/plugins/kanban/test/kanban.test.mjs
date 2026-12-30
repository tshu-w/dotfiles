import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ackCard, addCard, addUnseen, archivedCards, asks, unseenOf, agentEvent, answer, archivePath, ask, defaultTab, dropStale, escapeHtml, fillIds, gist, listCards, listPending, logOf,
  markHandled, markSeen, missingCards, orgStamp, parseOrg, projectIn, renderBoard, replyPrompt, rollover, setCard, similar, versionOf, withdraw,
} from '../core/kanban.mjs';

const KANBAN = `#+title: Kanban
#+TODO: HOLD(h!) TODO(t!) WAIT(w!) NEXT(n!) | DONE(d!) CXLD(c!)
#+STARTUP: logdrawer
#+ARCHIVE: archive/%s_archive::
#+UPDATED: 2026-12-24 19:50
#+HANDLED_NOTES: m1-1  m1-2

* [[id:AAAA-1111][pi-domo]]
** NEXT BotFather
:PROPERTIES:
:ID:       C261224-1
:AGENT:    tg-check
:ASK:      贴不贴 </script><b>
:RECOMMEND: 贴
:UNVERIFIED: 无
:END:
:LOGBOOK:
- State "NEXT"       from "WAIT"       [2026-12-24 Thu 09:30]
- State "WAIT"       from              [2026-12-24 Thu 09:00]
:END:
内部
** WAIT 桥补 显示
:PROPERTIES:
:ID:       C261224-2
:PROGRESS: 写完，a | b
:END:
128f5559
** TODO 只有事
:PROPERTIES:
:ID:       C261224-3
:END:
*** 子标题不是卡
** HOLD 以后
:PROPERTIES:
:ID:       C261224-4
:END:
** DONE 收尾
CLOSED: [2026-12-24 Thu 18:00]
:PROPERTIES:
:ID:       C261224-5
:PROGRESS: 好了
:END:
* Others
** TODO 定期看
SCHEDULED: <2026-12-31 Thu>
:PROPERTIES:
:ID:       C261224-6
:END:
* Unseen
`;

const PROJECTS = `#+title: Projects
* Pi
** TODO pi-domo
:PROPERTIES:
:ID:       AAAA-1111
:END:
** TODO Roam 插件
写着玩
`;

const ARCHIVE = `#    -*- mode: org -*-


Archived entries from file /x/kanban.org


* DONE 迁移
CLOSED: [2026-12-23 Wed 18:00]
:PROPERTIES:
:ID:       C261223-1
:PROGRESS: 删了
:ARCHIVE_OLPATH: [[id:AAAA-1111][pi-domo]]
:END:
eeed2922

* DONE 旧事
CLOSED: [2026-12-22 Tue 10:00]
:PROPERTIES:
:ID:       C261222-1
:END:
:LOGBOOK:
- State "DONE"       from "NEXT"       [2026-12-22 Tue 10:00] \\\\
  问：定了旧事吗
  建议：定
  没验证：无
  定了：不进历史
  原话「不进历史」
:END:
`;

const NOW = new Date(2026, 11, 24, 20, 5);
const at = (h, m = 0) => new Date(2026, 11, 24, h, m);
const dataOf = html => JSON.parse(html.match(/var data=(.*);/)[1]);
const holdOf = html => JSON.parse(html.match(/var hold=(.*?),history=/)[1]);
const historyOf = html => JSON.parse(html.match(/,history=(.*?),holdOpen=/)[1]);
const scriptOf = html => html.match(/<script>([\s\S]*)<\/script>/)[1];
const card = (org, id) => parseOrg(org).cards.find(c => c.props.ID === id);
const order = org => parseOrg(org).cards.filter(c => c.section !== 'Unseen').map(c => `${c.keyword}:${c.title}`);

test('parses projects, cards by state, their properties, planning, LOGBOOK, and bodies', () => {
  const { keywords, cards } = parseOrg(KANBAN);
  assert.equal(keywords.UPDATED, '2026-12-24 19:50');
  assert.deepEqual(cards.map(c => [c.section, c.keyword, c.title]), [
    ['[[id:AAAA-1111][pi-domo]]', 'NEXT', 'BotFather'], ['[[id:AAAA-1111][pi-domo]]', 'WAIT', '桥补 显示'], ['[[id:AAAA-1111][pi-domo]]', 'TODO', '只有事'],
    ['[[id:AAAA-1111][pi-domo]]', 'HOLD', '以后'], ['[[id:AAAA-1111][pi-domo]]', 'DONE', '收尾'], ['Others', 'TODO', '定期看'],
  ]);
  assert.deepEqual(logOf(cards[0]), [{ to: 'NEXT', from: 'WAIT', ts: '2026-12-24 Thu 09:30', note: [] }, { to: 'WAIT', from: '', ts: '2026-12-24 Thu 09:00', note: [] }]);
  assert.equal(cards[0].body, '内部');
  assert.equal(cards[4].closed, '2026-12-24 Thu 18:00');
  assert.equal(cards[5].scheduled, '2026-12-31 Thu');
  assert.equal(KANBAN.split('\n').slice(cards[2].start, cards[2].end).join('\n'), '** TODO 只有事\n:PROPERTIES:\n:ID:       C261224-3\n:END:\n*** 子标题不是卡');
  assert.deepEqual(logOf(parseOrg(ARCHIVE, 0).cards[1])[0].note, ['问：定了旧事吗', '建议：定', '没验证：无', '定了：不进历史', '原话「不进历史」']);
  assert.equal(archivePath('/x/kanban.org', KANBAN), '/x/archive/kanban.org_archive');
  assert.equal(orgStamp(NOW), '2026-12-24 Thu 20:05');
});

test('adds a card in its project in state order, with its creation in the LOGBOOK, taking the project from projects.org', () => {
  const { org, id, projects } = addCard(KANBAN, ARCHIVE, 'WAIT', { title: '查 Telegram', project: 'pi-domo', progress: '刚派出', agent: 'tg-check', note: '旧 token 在 env' }, NOW, PROJECTS);
  assert.equal(id, 'C261224-7');
  assert.equal(projects, undefined);
  assert.deepEqual(order(org).slice(0, 3), ['NEXT:BotFather', 'WAIT:桥补 显示', 'WAIT:查 Telegram']);
  assert.match(org, /\*\* WAIT 查 Telegram\n:PROPERTIES:\n:ID: {7}C261224-7\n:PROGRESS: 刚派出\n:AGENT: {4}tg-check\n:END:\n:LOGBOOK:\n- State "WAIT" {7}from {14}\[2026-12-24 Thu 20:05\]\n:END:\n旧 token 在 env\n\*\* TODO 只有事/);
  const fresh = addCard(KANBAN, '', 'HOLD', { title: '写着玩', project: 'Roam 插件', scheduled: '2027-01-05' }, NOW, PROJECTS);
  const uuid = /:ID: {7}([0-9A-F-]{36})/.exec(fresh.projects)[1];
  assert.match(fresh.projects, new RegExp(`\\*\\* TODO Roam 插件\\n:PROPERTIES:\\n:ID: {7}${uuid}\\n:END:\\n写着玩\\n$`));
  assert.match(fresh.org, new RegExp(`\\n\\* \\[\\[id:${uuid}\\]\\[Roam 插件\\]\\]\\n\\*\\* HOLD 写着玩\\nSCHEDULED: <2027-01-05 Tue>\\n:PROPERTIES:\\n:ID: {7}C261224-7\\n:END:\\n(.*\\n){3}\\* Others\\n`));
  assert.equal(projectIn(fresh.projects, 'Roam 插件').projects, fresh.projects);
  assert.match(addCard(KANBAN, '', 'TODO', { title: '杂事' }, NOW).org, /\* Others\n\*\* TODO 定期看\n(.*\n){4}\*\* TODO 杂事\n/);
  assert.throws(() => addCard(KANBAN, '', 'NEXT', { title: 'a' }, NOW), /`card add` takes `WAIT`, `TODO`, or `HOLD`\./);
  assert.throws(() => addCard(KANBAN, '', 'TODO', { title: 'DONE a' }, NOW), /`--title` cannot start with/);
  assert.throws(() => addCard(KANBAN, '', 'TODO', { title: 'a', project: '没有' }, NOW, PROJECTS), /No project named 没有 in `projects\.org`/);
  assert.throws(() => addCard(KANBAN, '', 'TODO', { title: 'a', scheduled: '2026-02-30' }, NOW), /`--scheduled` takes a date/);
});

test('changes a card: progress, state with a LOGBOOK line and its new place, day, project, note, done and cancel', () => {
  const moved = setCard(KANBAN, 'C261224-3', { progress: '开始了', state: 'WAIT', scheduled: '2027-01-02', note: '新说法' }, NOW).org;
  const c = card(moved, 'C261224-3');
  assert.deepEqual([c.keyword, c.props.PROGRESS, c.scheduled, c.body], ['WAIT', '开始了', '2027-01-02 Sat', '新说法\n*** 子标题不是卡'.split('\n')[0]]);
  assert.deepEqual(logOf(c)[0], { to: 'WAIT', from: 'TODO', ts: '2026-12-24 Thu 20:05', note: [] });
  // A new title keeps the keyword and the tags; on a question it leaves the question as it is.
  const renamed = setCard(KANBAN.replace('** TODO 只有事\n', '** TODO 只有事 :work:\n'), 'C261224-3', { title: '换个名字' }, NOW).org;
  assert.match(renamed, /^\*\* TODO 换个名字 :work:$/m);
  const asked = setCard(KANBAN, 'C261224-1', { title: '贴 BotFather' }, NOW).org;
  assert.deepEqual([card(asked, 'C261224-1').keyword, card(asked, 'C261224-1').title, card(asked, 'C261224-1').props.ASK], ['NEXT', '贴 BotFather', '贴不贴 </script><b>']);
  assert.throws(() => setCard(KANBAN, 'C261224-3', { title: 'DONE x' }, NOW), /`--title` cannot start with/);
  assert.throws(() => setCard(KANBAN, 'C261224-3', { title: '处理 :PROPERTIES:' }, NOW), /^Error: `--title` cannot end in `:word:`, which Org reads as tags\.$/);
  assert.throws(() => addCard(KANBAN, '', 'TODO', { title: '杂事 :a:b:' }, NOW), /cannot end in `:word:`/);
  assert.throws(() => setCard(KANBAN, 'C261224-3', { title: ':work:' }, NOW), /cannot end in `:word:`/);
  assert.match(setCard(KANBAN, 'C261224-3', { title: '比例 1:2' }, NOW).org, /^\*\* TODO 比例 1:2$/m);
  // A heading with no title, or tags only, keeps its state and tags.
  for (const [line, want] of [['** TODO\n', '** TODO 新标题\n'], ['** TODO :work:\n', '** TODO 新标题 :work:\n'], ['** TODO [#A] 旧标题 :work:\n', '** TODO [#A] 新标题 :work:\n'], ['** TODO [#A] :work:\n', '** TODO [#A] 新标题 :work:\n']]) {
    const bare = KANBAN.replace('** TODO 只有事\n', line);
    assert.ok(setCard(bare, 'C261224-3', { title: '新标题' }, NOW).org.includes(want), line);
  }
  assert.deepEqual(order(moved).slice(1, 4), ['WAIT:桥补 显示', 'WAIT:只有事', 'HOLD:以后']);
  assert.equal(card(setCard(moved, 'C261224-3', { scheduled: 'none' }, NOW).org, 'C261224-3').scheduled, '');
  const done = setCard(KANBAN, 'C261224-2', { done: true }, NOW).org;
  assert.deepEqual([card(done, 'C261224-2').keyword, card(done, 'C261224-2').closed], ['DONE', '2026-12-24 Thu 20:05']);
  assert.equal(card(setCard(KANBAN, 'C261224-4', { cancel: true }, NOW).org, 'C261224-4').keyword, 'CXLD');
  const elsewhere = setCard(KANBAN, 'C261224-6', { project: 'pi-domo' }, NOW).org;
  assert.equal(card(elsewhere, 'C261224-6').section, '[[id:AAAA-1111][pi-domo]]');
  assert.deepEqual(order(elsewhere).slice(0, 4), ['NEXT:BotFather', 'WAIT:桥补 显示', 'TODO:只有事', 'TODO:定期看']);
  assert.throws(() => setCard(KANBAN, 'C9', {}, NOW), /No open card: C9\. Use `card list` for the open cards\./);
  assert.throws(() => setCard(KANBAN, 'C261224-2', { state: 'NEXT' }, NOW), /`--state` takes/);
  for (const change of [{ state: 'WAIT' }, { done: true }, { cancel: true }]) assert.throws(() => setCard(KANBAN, 'C261224-1', change, NOW), /C261224-1 has a pending question\. Use `answer` or `withdraw` first\./);
  assert.equal(card(setCard(KANBAN, 'C261224-1', { progress: '等着' }, NOW).org, 'C261224-1').keyword, 'NEXT');
  const tagged = KANBAN.replace('* [[id:AAAA-1111][pi-domo]]\n', '* [[id:AAAA-1111][pi-domo]] :work:\n');
  const kept = setCard(tagged, 'C261224-3', { state: 'WAIT' }, NOW).org;
  assert.deepEqual([card(kept, 'C261224-3').section, kept.match(/^\* /gm).length], ['[[id:AAAA-1111][pi-domo]]', 3]);
});

test('asks on a card (it turns NEXT) or on a new one, then takes the answer into the LOGBOOK and returns the card', () => {
  const asked = ask(KANBAN, ARCHIVE, { on: 'C261224-2', ask: '旧旧事吗定了', recommend: '先停', unverified: '没跑' }, NOW);
  const c = card(asked.org, 'C261224-2');
  assert.deepEqual([c.keyword, c.props.ASK, c.props.RECOMMEND, c.props.UNVERIFIED, logOf(c)[0].from], ['NEXT', '旧旧事吗定了', '先停', '没跑', 'WAIT']);
  assert.deepEqual(asked.similar, ['2026-12-22 已定 | 定了旧事吗 | 不进历史']);
  assert.deepEqual(order(asked.org).slice(0, 2), ['NEXT:BotFather', 'NEXT:桥补 显示']);
  const newer = ask(KANBAN, '', { title: '换主题色', project: 'Roam 插件', ask: '换吗', recommend: '换', unverified: '无' }, NOW, PROJECTS);
  assert.deepEqual(logOf(card(newer.org, newer.id)).map(e => `${e.from}>${e.to}`), ['TODO>NEXT', '>TODO']);
  assert.ok(newer.projects);
  const v = versionOf(card(KANBAN, 'C261224-1'));
  const answered = answer(KANBAN, 'C261224-1', { option: '同意建议', text: '贴吧\n快点', ver: v }, NOW);
  const a = card(answered, 'C261224-1');
  assert.deepEqual([a.keyword, a.props.ASK, a.props.RECOMMEND], ['WAIT', undefined, undefined]);
  assert.deepEqual(logOf(a)[0], { to: 'WAIT', from: 'NEXT', ts: '2026-12-24 Thu 20:05', note: ['问：贴不贴 </script><b>', '建议：贴', '没验证：无', '定了：同意建议：贴；贴吧 快点', '原话「贴吧', '快点」'] });
  assert.equal(card(answer(KANBAN, 'C261224-1', { option: '不同意', to: 'DONE' }, NOW), 'C261224-1').closed, '2026-12-24 Thu 20:05');
  assert.throws(() => answer(KANBAN, 'C261224-1', { option: '同意建议', ver: 'deadbeef' }, NOW), /The question on C261224-1 changed after the picture went out\. Send the board again\./);
  assert.throws(() => answer(KANBAN, 'C261224-2', { option: '不同意' }, NOW), /No pending question on C261224-2/);
  assert.throws(() => answer(KANBAN, 'C261224-1', {}, NOW), /`--option` or `--text` is required for `answer`\./);
  assert.throws(() => ask(KANBAN, '', { on: 'C261224-2', ask: 'x' }, NOW), /`--recommend` and `--unverified` are required for `ask`\. Use `无`/);
  const back = withdraw(KANBAN, 'C261224-1', NOW);
  assert.deepEqual([card(back, 'C261224-1').keyword, logOf(card(back, 'C261224-1'))[0].note], ['WAIT', ['撤回：贴不贴 </script><b>']]);
  assert.equal(listPending(KANBAN), 'C261224-1  贴不贴 </script><b>  建议：贴');
  assert.ok(similar('Telegram 迁移', 'telegram迁移收尾') && !similar('看板', '桥'));
});

test('keeps what the user wrote: an id for a card added by hand, the rest untouched', () => {
  const byHand = KANBAN.replace('* Others\n', '* Others\n** TODO 我手加的\n随便写写\n:FOO: bar\n');
  const filled = fillIds(byHand, ARCHIVE, NOW);
  assert.equal(filled, byHand.replace('** TODO 我手加的\n', '** TODO 我手加的\n:PROPERTIES:\n:ID:       C261224-7\n:END:\n'));
  assert.equal(fillIds(KANBAN, '', NOW), KANBAN);
  const touched = setCard(byHand, 'C261224-2', { progress: '只改这张' }, NOW).org;
  assert.equal(touched.replace(/:PROGRESS: +.*\n/, '').replace(/^#\+UPDATED: .*$/m, ''), byHand.replace(/:PROGRESS: +.*\n/, '').replace(/^#\+UPDATED: .*$/m, ''));
});

test('moves a helper\'s card by its events: work handed out, a result handed back, and the assistant\'s answer to it', () => {
  const { org, id } = addCard(KANBAN, '', 'TODO', { title: '查 Telegram', agent: 'tg-check2' }, at(10));
  const back = agentEvent(agentEvent(org, 'sent', 'b061217c9a', 'tg-check2', {}, at(10, 1)), 'result', 'b061217c9a', 'tg-check2', {}, at(10, 5));
  assert.deepEqual([card(back, id).keyword, card(back, id).props.RETURNED], ['WAIT', '[2026-12-24 Thu 10:05]']);
  assert.deepEqual(logOf(card(back, id))[0], { to: 'WAIT', from: 'TODO', ts: '2026-12-24 Thu 10:01', note: [] });
  assert.equal(card(agentEvent(back, 'ack', 'b061217c9a', 'tg-check2', {}, at(11)), id).props.RETURNED, undefined);
  assert.equal(card(ackCard(back, id, at(11)), id).props.RETURNED, undefined);
  assert.equal(card(setCard(back, id, { progress: '在看' }, at(11)).org, id).props.RETURNED, undefined);
  assert.equal(card(agentEvent(back, 'sent', 'b061217c9a', 'tg-check2', { queued: true }, at(11)), id).keyword, 'TODO');
  assert.equal(agentEvent(KANBAN, 'result', 'tg-check', 'tg-check', {}, at(11)), KANBAN);
  assert.deepEqual(missingCards(org, ['b061217c9a:tg-check2', 'ff00:other']), ['ff00:other']);
  const two = addCard(addCard(KANBAN, '', 'WAIT', { title: '甲', agent: 'abcdef12' }, at(10)).org, '', 'WAIT', { title: '乙', agent: 'abcdef12-9999' }, at(10)).org;
  const titleOf = o => parseOrg(o).cards.find(c => c.props.RETURNED)?.title;
  assert.equal(titleOf(agentEvent(two, 'result', 'abcdef12', '', {}, at(11))), '甲');
  assert.equal(titleOf(agentEvent(two, 'result', 'abcdef12-9999-0000', '', {}, at(11))), '乙');
  assert.equal(agentEvent(two, 'result', 'abcdef', '', {}, at(11)), two);
  const named = addCard(addCard(KANBAN, '', 'WAIT', { title: '名字', agent: 'review' }, at(10)).org, '', 'WAIT', { title: '全号', agent: 'ffff0000-1111' }, at(10)).org;
  assert.equal(titleOf(agentEvent(named, 'result', 'ffff0000-1111', 'review', {}, at(11))), '全号');
  // One helper on a question card and a WAIT card, by its short id or in full: it has a card, and its result goes to
  // the WAIT one.
  for (const agent of ['698b9b69', '698b9b69-e1d0-4e76']) {
    const asked = ask(KANBAN, '', { on: 'C261224-2', ask: '有空吗', recommend: '有', unverified: '无' }, at(9)).org;
    const shared = addCard(asked.replace(':ID:       C261224-2', ':ID:       C261224-2\n:AGENT:    ' + agent), '', 'WAIT', { title: '核对队列', agent }, at(10)).org;
    assert.deepEqual(missingCards(shared, ['698b9b69-e1d0-4e76:pi-domo']), [], agent);
    assert.equal(titleOf(agentEvent(shared, 'result', '698b9b69-e1d0-4e76', 'pi-domo', {}, at(11))), '核对队列', agent);
  }
  // A question naming the helper more closely does not keep its result from the card it works on.
  const asked = ask(KANBAN, '', { on: 'C261224-2', ask: '有空吗', recommend: '有', unverified: '无' }, at(9)).org.replace(':ID:       C261224-2', ':ID:       C261224-2\n:AGENT:    698b9b');
  const deeper = addCard(asked, '', 'WAIT', { title: '核对队列', agent: '698b9b69-e1d0' }, at(10)).org;
  assert.equal(titleOf(agentEvent(deeper, 'result', '698b9b69', '', {}, at(11))), '核对队列');
});

test('lists messages to the user that may have gone unseen, until the user says they saw them', () => {
  const one = addUnseen(KANBAN, 'call_1', '第一句话很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长吗\n第二行', at(21, 30));
  assert.match(one, /\n\* Unseen\n\*\* 第一句话(很长){17}很…\n:PROPERTIES:\n:MSG: {6}call_1\n:SENT: {5}\[2026-12-24 Thu 21:30\]\n:TEXT: {5}第一句话(很长){19}吗\n:END:\n?$/);
  assert.equal(addUnseen(one, 'call_1', '又一次吗', at(21, 30)), one);
  const two = addUnseen(one, 'call_2', 'NEXT 另一条吗', at(21, 30));
  assert.equal(parseOrg(two).cards.find(c => c.props.MSG === 'call_2').keyword, '');
  assert.match(renderBoard(two, '', at(21, 40)), /var unseen=\[\["call_1","21:30","第一句话(很长){19}吗"\],\["call_2","21:30","NEXT 另一条吗"\]\]/);
  assert.doesNotMatch(listCards(two), /另一条/);
  assert.equal(parseOrg(markSeen(two, ['call_1', 'call_2'], NOW)).cards.filter(c => c.section === 'Unseen').length, 0);
  assert.equal(replyPrompt([{ card: '另一条', choice: '', text: '', seen: 'call_2' }]), '· 看到了：另一条');
  assert.deepEqual([gist('  \n::note[x]{a=1}\n\n第一行没有句号\n第二行'), gist('推吗？还是等'), gist('好问题，我说不准。已另派'), gist('1. 要不要等测试跑完？再说'), gist('· 你好'), gist('Done. Push now?'), gist('好。现在推吗？然后呢'), gist('嗯')], ['第一行没有句号', '推吗？还是等', '好问题，我说不准。', '要不要等测试跑完？', '你好', 'Done.', '好。现在推吗？', '嗯']);
  const old = KANBAN.replace('* Unseen\n', '* Unseen\n** :codex-annotation{index="1"} 好。现在 Domo 那…\n:PROPERTIES:\n:MSG:      call_0\n:SENT:     [2026-12-24 Thu 08:00]\n:END:\n');
  assert.match(renderBoard(old, '', at(9)), /var unseen=\[\["call_0","08:00","好。现在 Domo 那…"\]\]/);
});

test('drops the messages listed as unseen for over 24 hours, shows the rest under 等你, and leaves out what a question card asks', () => {
  const two = addUnseen(addUnseen(KANBAN, 'call_1', '旧的要不要', at(9)), 'call_2', '新的吗', at(21));
  assert.equal(dropStale(two, new Date(2026, 11, 25, 8, 59)), two);
  assert.deepEqual(parseOrg(dropStale(two, new Date(2026, 11, 25, 9, 1))).cards.filter(c => c.section === 'Unseen').map(c => c.props.MSG), ['call_2']);
  const script = scriptOf(renderBoard(two, '', at(22)));
  assert.match(script, /UNSEEN='没看到'/);
  assert.ok(script.includes("if(cur==='等你'&&openUnseen().length){"));
  assert.ok(script.includes("g.textContent=UNSEEN+' · 点 ✓ 表示看过了';"));
  // The legend of the answer marks comes right after the question cards, before 没看到.
  assert.ok(script.indexOf("if(asks)list.appendChild(legend);") < script.indexOf("if(cur==='等你'&&openUnseen().length){"));
  assert.match(script, /cur="等你"/);
  // A message asking what a question card asks, or naming it, is not listed; one already listed stops showing.
  assert.equal(addUnseen(KANBAN, 'call_9', '贴不贴 </script><b>？我建议贴', at(21)), KANBAN);
  assert.equal(addUnseen(KANBAN, 'call_9', '关于 C261224-1：看一下', at(21)), KANBAN);
  const listed = KANBAN.replace('* Unseen\n', '* Unseen\n** 贴不贴 </script><b>？\n:PROPERTIES:\n:MSG:      call_8\n:SENT:     [2026-12-24 Thu 21:00]\n:END:\n');
  assert.match(renderBoard(listed, '', at(22)), /var unseen=\[\],/);
  assert.doesNotMatch(renderBoard(two, '', at(22)), /id="unseen"|可能没看到/);
});

test('archives the cards closed before today, as org-archive-subtree does', () => {
  const closed = setCard(KANBAN, 'C261224-4', { cancel: true }, at(9)).org;
  const { org, archived } = rollover(closed, new Date(2026, 11, 25, 8));
  assert.deepEqual(order(org), ['NEXT:BotFather', 'WAIT:桥补 显示', 'TODO:只有事', 'TODO:定期看']);
  assert.deepEqual(parseOrg(archived, 0).cards.map(c => [c.keyword, c.title, c.props.ARCHIVE_OLPATH, c.props.ARCHIVE_TODO]), [
    ['DONE', '收尾', '[[id:AAAA-1111][pi-domo]]', 'DONE'], ['CXLD', '以后', '[[id:AAAA-1111][pi-domo]]', 'CXLD'],
  ]);
  assert.match(archived, /^\* DONE 收尾\nCLOSED: \[2026-12-24 Thu 18:00\]\n:PROPERTIES:\n:ID: {7}C261224-5\n:PROGRESS: 好了\n:ARCHIVE_TIME: 2026-12-25 Fri 08:00\n:ARCHIVE_FILE: ~\/Documents\/Org\/kanban\.org\n/m);
  assert.equal(rollover(KANBAN, NOW).archived, '');
});

test('renders the tabs from the states, days, and results, with each card\'s project and a question\'s version', () => {
  const back = agentEvent(addCard(KANBAN, '', 'WAIT', { title: '跑 pd', agent: 'pd-run', project: 'pi-domo' }, at(19), PROJECTS).org, 'result', 'pd-run', 'pd-run', {}, at(19, 20));
  const answered = answer(back, 'C261224-1', { option: '不同意', text: '先别' }, at(19, 30));
  const asked = ask(answered, '', { on: 'C261224-3', ask: '做不做', recommend: '做', unverified: '无' }, at(19, 40)).org;
  const html = renderBoard(asked, ARCHIVE, NOW), data = dataOf(html);
  assert.deepEqual(Object.keys(data), ['等你', '在做', '排队', '做完']);
  assert.deepEqual(data['等你'], [['做不做', '', 'C261224-3', '做', '无', '', false, 'pi-domo', versionOf(card(asked, 'C261224-3'))]]);
  // 在做: what a helper handed back first, with its time, then WAIT; a decision shows when the card opens.
  assert.deepEqual(data['在做'], [
    ['跑 pd', '', '', '', '', '45 分钟前交回', true, 'pi-domo', '', 'C261224-7', ''],
    ['桥补 显示', '写完，a | b', '', '', '', '', false, 'pi-domo', '', 'C261224-2', ''],
    ['BotFather', '', '', '', '', '', false, 'pi-domo', '', 'C261224-1', '不同意；先别'],
  ]);
  // 排队: the day first; days come before, days ahead after; HOLD apart, under 以后再说.
  assert.deepEqual(data['排队'].map(r => r.slice(0, 2)), [['定期看', '12-31 再看']]);
  assert.equal(dataOf(renderBoard(setCard(KANBAN, 'C261224-6', { progress: '看新插件稳不稳' }, NOW).org, '', NOW))['排队'].find(r => r[0] === '定期看')[1], '12-31 再看 · 看新插件稳不稳');
  assert.deepEqual(dataOf(renderBoard(KANBAN, '', NOW))['排队'].map(r => r[0]), ['只有事', '定期看']);
  assert.deepEqual(dataOf(renderBoard(KANBAN, '', new Date(2027, 0, 2)))['排队'].map(r => r.slice(0, 2)), [['定期看', '12-31 到日子了'], ['只有事', '']]);
  assert.deepEqual(holdOf(html).map(r => r[0]), ['以后']);
  // 做完: today's, then the days before with their decisions, each a folded line.
  assert.deepEqual(data['做完'], [['收尾', '好了', '', '', '', '', false, 'pi-domo', '', 'C261224-5', '']]);
  assert.deepEqual(historyOf(html), [['2026-12-23', [['迁移', '删了', '']]], ['2026-12-22', [['旧事', '', '不进历史']]]]);
  assert.doesNotMatch(html, /128f5559|内部|子标题|eeed2922|<html|<body|<head/);
  assert.match(renderBoard(KANBAN), />12-24 19:50</);
  assert.equal(defaultTab(data), '等你');
  assert.equal(defaultTab({ '等你': [] }), '在做');
  assert.equal(defaultTab({ '等你': [] }, 1), '等你');
  // A preview says so and takes no picks, notes, or 发送.
  const preview = renderBoard(KANBAN, '', NOW, { preview: true });
  assert.match(preview, /<div class="bd pv" id="board-root">\n  <div class="mut" style="font-size:12px;margin-bottom:8px">预览，点了不算<\/div>/);
  assert.ok(scriptOf(preview).includes('var PREVIEW=true;'));
  assert.ok(scriptOf(renderBoard(KANBAN)).includes('var PREVIEW=false;'));
});

test('keeps card notes in the visual\'s saved state, a pick carrying the question\'s version, sent once from 发送', () => {
  const script = scriptOf(renderBoard(KANBAN));
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /var handled=\["m1-1","m1-2"\];/);
  assert.ok(script.includes("if(r[2]){n.ref=r[2];n.ver=r[8];n.choice=prev&&prev.ver===r[8]&&prev.choice||'';}\n      else if(r[9])n.cardId=r[9];"));
  assert.ok(script.includes("var key=r[2]||k+'\\n'+(r[9]||r[0]);"));
  assert.match(script, /setWidgetState\(\{modelContent:all\.length\?\{board_notes:all\}:null\}\)/);
  assert.equal(script.match(/sendFollowUpMessage\(/g).length, 1);
  assert.ok(script.includes("sm.textContent='以后再说 '+hold.length;"));
  assert.ok(script.includes("var pj=document.createElement('span');pj.className='pj';pj.textContent=r[7];"));
  assert.ok(script.includes("b.textContent=k+' '+data[k].length;"));
  assert.ok(script.includes("var days=(data['做完'].length?[['今天',data['做完']]]:[]).concat(history);"));
  assert.doesNotMatch(script, /'历史'/);
  assert.ok(script.includes("s.textContent=d[0].replace(/^\\d{4}-/,'')+' ';"));
  assert.doesNotMatch(script, /if\(!data\[k\]\.length/);
  assert.match(script, /d\.className='card fold'/);
  assert.ok(script.includes("if(n.ref&&(!(n.ref in vers)||vers[n.ref]!==n.ver))done=true;"));
  assert.doesNotMatch(script, /fetch\(|XMLHttpRequest|WebSocket|localStorage/);
  assert.equal(replyPrompt([{ card: '推不推 </script>', choice: '同意建议', text: '' }, { card: '标签', choice: '', text: '先放着\n再说' }]), '✓ 推不推 </script>\n· 标签：先放着 再说');
  const html = renderBoard(KANBAN);
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.match(html, /\\u003c\/script>\\u003cb>/);
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});

test('reads the archive by each card\'s latest copy, less the cards kanban.org has again', () => {
  const v1 = answer(KANBAN, 'C261224-1', { option: '不同意', text: '旧决定', to: 'DONE' }, at(10));
  const v2 = answer(KANBAN, 'C261224-1', { option: '不同意', text: '新决定', to: 'DONE' }, at(11));
  const archive = rollover(v1, new Date(2026, 11, 25)).archived + '\n' + rollover(v2, new Date(2026, 11, 25)).archived;
  assert.deepEqual(archivedCards(archive).filter(c => c.props.ID === 'C261224-1').map(c => logOf(c)[0].note.at(-1)), ['原话「新决定」']);
  assert.deepEqual(archivedCards(archive, KANBAN).map(c => c.props.ID), []);
  assert.deepEqual(historyOf(renderBoard('', archive, at(12)))[0][1].filter(r => r[0] === 'BotFather').map(r => r[2]), ['不同意；新决定']);
  const done = rollover(setCard(KANBAN, 'C261224-2', { done: true }, at(9)).org, new Date(2026, 11, 25)).archived;
  assert.equal(historyOf(renderBoard('', done, at(12)))[0][1].length, 2);
  assert.deepEqual(historyOf(renderBoard(KANBAN, done, at(12))), []);
});

test('handled note ids keep the latest 50', () => {
  assert.match(markHandled(KANBAN, ['m1-2', 'm3'], NOW), /^#\+HANDLED_NOTES: m1-1 m1-2 m3$/m);
  assert.equal(parseOrg(markHandled(KANBAN, Array.from({ length: 60 }, (_, i) => `n${i}`), NOW)).keywords.HANDLED_NOTES.split(' ').length, 50);
});

// Runs the script, keeping stdout and stderr apart.
const SCRIPT = fileURLToPath(new URL('../core/kanban.mjs', import.meta.url));
const cli = (dir, file) => (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--file', file, '--projects', join(dir, 'projects.org'), ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status) throw Object.assign(new Error(r.stderr), { stderr: r.stderr });
  return r;
};
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
// The kanban with its cards closed today and nothing scheduled ahead, so nothing is due for the archive yet.
const KANBAN_TODAY = KANBAN.replaceAll('2026-12-24', today).replace('SCHEDULED: <2026-12-31 Thu>\n', '');

test('CLI adds, changes, asks, answers, lists, and renders, archiving on its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  try {
    const file = join(dir, 'kanban.org'), full = cli(dir, file), run = (...args) => full(...args).stdout;
    writeFileSync(file, KANBAN_TODAY);
    writeFileSync(join(dir, 'projects.org'), PROJECTS);
    assert.equal(run('--out', 'out.html'), `${realpathSync(dir)}/out.html\n`);
    assert.equal(readFileSync(join(dir, 'out.html'), 'utf8'), renderBoard(KANBAN_TODAY));
    const id = run('card', 'add', 'WAIT', '--title', '新卡', '--project', 'Roam 插件', '--agent', 'w1').trim();
    assert.match(id, /^C\d{6}-1$/);
    assert.match(full('card', 'add', 'TODO', '--title', '再一张', '--project', 'Roam 插件').stderr, /^$/);
    assert.match(readFileSync(join(dir, 'projects.org'), 'utf8'), /\*\* TODO Roam 插件\n:PROPERTIES:\n:ID: {7}[0-9A-F-]{36}\n:END:/);
    assert.equal(run('agent', 'result', 'w1', 'w1'), `${id}\n`);
    assert.match(run('card', 'list'), new RegExp(`${id}  WAIT  Roam 插件  新卡`));
    assert.equal(run('card', 'set', id, '--state', 'HOLD', '--scheduled', '2099-01-01'), `${id} changed\n`);
    assert.equal(run('ask', '--on', id, '--ask', '还做吗', '--recommend', '做', '--unverified', '无'), `${id}\n`);
    assert.match(run('list'), new RegExp(`${id}  还做吗  建议：做`));
    assert.equal(run('answer', id, '--option', '同意建议', '--to', 'DONE'), `${id} answered\n`);
    assert.equal(run('card', 'done', 'C' + today.slice(2).replaceAll('-', '') + '-2'), `C${today.slice(2).replaceAll('-', '')}-2 is DONE\n`);
    run('unseen', 'add', '--msg=call_9', '--text=- 你好');
    assert.equal(run('seen', 'call_9'), '1 marked seen\n');
    assert.equal(run('handled', 'm9'), '1 marked handled\n');
    assert.equal(run('rollover').trim(), `0 archived to ${realpathSync(dir)}/archive/kanban.org_archive`);
    assert.throws(() => run('card', 'move', id), e => /usage/.test(e.stderr));
    assert.throws(() => run('answer'), e => /usage/.test(e.stderr));
    // An option of another command is refused, and nothing is written.
    const other = run('card', 'add', 'TODO', '--title', '改名前').trim();
    assert.throws(() => run('card', 'set', other, '--to', 'WAIT'), e => e.stderr === '`card set` takes no `--to`. It takes `--title`, `--progress`, `--note`, `--state`, `--scheduled`, `--agent`, and `--project`.\n');
    assert.throws(() => run('card', 'done', other, '--state', 'WAIT'), e => /^`card done` takes no `--state`\. It takes `--progress`\.\n$/.test(e.stderr));
    assert.throws(() => run('list', '--title', 'x'), e => /^`list` takes no `--title`\.\n$/.test(e.stderr));
    assert.throws(() => run('ask', '--on=', '--ask', '继续吗？', '--recommend', '继续', '--unverified', '无'), e => e.stderr === '`--on` takes a card id.\n');
    assert.throws(() => run('ask', '--on', other, '--title', '新', '--ask', '继续吗？', '--recommend', '继续', '--unverified', '无'), e => e.stderr === '`ask --on` takes no `--title`. It takes `--on`, `--ask`, `--recommend`, and `--unverified`.\n');
    assert.equal(parseOrg(readFileSync(file, 'utf8')).cards.find(c => c.props.ID === other).keyword, 'TODO');
    // card set renames with --title and moves with --state.
    assert.equal(run('card', 'set', other, '--state', 'WAIT', '--title', '改名后'), `${other} changed\n`);
    assert.deepEqual(['keyword', 'title'].map(k => parseOrg(readFileSync(file, 'utf8')).cards.find(c => c.props.ID === other)[k]), ['WAIT', '改名后']);
    assert.throws(() => run('--thread', 'x'), e => /thread/.test(e.stderr));
    writeFileSync(file, readFileSync(file, 'utf8').replace('* Others\n', '* Others\n** TODO 手加\n'));
    run('list');
    assert.match(readFileSync(file, 'utf8'), /\*\* TODO 手加\n:PROPERTIES:\n:ID: {7}C\d{6}-\d+\n:END:/);
    writeFileSync(file, KANBAN);
    const late = full('list');
    assert.equal(late.stderr, '1 archived\n');
    assert.deepEqual(parseOrg(readFileSync(join(dir, 'archive/kanban.org_archive'), 'utf8'), 0).cards.map(c => c.title), ['收尾']);
    assert.deepEqual(readdirSync(dir).sort(), ['archive', 'kanban.org', 'out.html', 'projects.org']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writes one command at a time, keeps the file\'s mode and link, and archives a card once across a retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  try {
    const file = join(dir, 'kanban.org');
    writeFileSync(file, KANBAN_TODAY);
    const adds = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((done, fail) => {
      const p = spawn(process.execPath, [SCRIPT, '--file', file, 'card', 'add', 'TODO', '--title', `并发${i}`]);
      let out = '';
      p.stdout.on('data', d => out += d);
      p.on('close', code => code ? fail(new Error(`exit ${code}`)) : done(out.trim()));
    })));
    assert.equal(new Set(adds).size, 5);
    assert.equal(parseOrg(readFileSync(file, 'utf8')).cards.filter(c => c.title.startsWith('并发')).length, 5);
    chmodSync(file, 0o600);
    const link = join(dir, 'link.org');
    symlinkSync(file, link);
    execFileSync(process.execPath, [SCRIPT, '--file', link, 'card', 'add', 'TODO', '--title', '经链接'], { encoding: 'utf8' });
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(statSync(file).mode & 0o777, 0o600);
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'archive/kanban.org_archive'), rollover(KANBAN, NOW).archived + rollover(KANBAN, new Date(2026, 11, 25)).archived);
    writeFileSync(file, KANBAN);
    execFileSync(process.execPath, [SCRIPT, '--file', file, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    assert.equal(parseOrg(readFileSync(join(dir, 'archive/kanban.org_archive'), 'utf8'), 0).cards.filter(c => c.props.ID === 'C261224-5').length, 1);
    writeFileSync(file, KANBAN.replace('128f5559', '128f5559').replace(':PROGRESS: 好了\n', ':PROGRESS: 好了，又补一句\n'));
    execFileSync(process.execPath, [SCRIPT, '--file', file, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    assert.deepEqual(parseOrg(readFileSync(join(dir, 'archive/kanban.org_archive'), 'utf8'), 0).cards.filter(c => c.props.ID === 'C261224-5').map(c => c.props.PROGRESS), ['好了', '好了，又补一句']);
    writeFileSync(file, KANBAN.replace('* Others\n', '* Others\n** DONE 手写的\nCLOSED: [2026-12-24 Thu 10:00]\n'));
    execFileSync(process.execPath, [SCRIPT, '--file', file, 'list'], { encoding: 'utf8', stdio: 'pipe' });
    const archived = readFileSync(join(dir, 'archive/kanban.org_archive'), 'utf8');
    assert.deepEqual(parseOrg(archived, 0).cards.filter(c => c.props.ID === 'C261224-5').map(c => c.props.PROGRESS), ['好了', '好了，又补一句', '好了']);
    assert.match(parseOrg(archived, 0).cards.find(c => c.title === '手写的').props.ID, /^C\d{6}-\d+$/);
    assert.deepEqual(historyOf(renderBoard('', archived, NOW))[0][1].map(r => r.join('|')).sort(), ['手写的||', '收尾|好了|']);
    assert.ok(!existsSync(join(dir, 'kanban.org.tmp')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('counts the questions asked per day and how long each took to decide', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  try {
    const asked = ask(KANBAN, '', { on: 'C261224-2', ask: '另一件', recommend: 'b', unverified: '无' }, at(19)).org;
    const both = answer(answer(asked, 'C261224-1', { option: '同意建议' }, NOW), 'C261224-2', { option: '不同意' }, NOW);
    // A card copied in Emacs, id and LOGBOOK too, counts once.
    const copy = both.split('\n').slice(card(both, 'C261224-1').start, card(both, 'C261224-1').end).join('\n');
    writeFileSync(join(dir, 'kanban.org'), both.replace('* Others\n', '* Others\n' + copy + '\n'));
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('../core/stats.mjs', import.meta.url)), '--file', join(dir, 'kanban.org')], { encoding: 'utf8' });
    assert.equal(out, ['day         asked  decided  median', '2026-12-24      2        2   5h50m', 'median 5h50m over 2; longest:', '  10h35m  C261224-1  BotFather', '   1h05m  C261224-2  桥补 显示', ''].join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('asks: a question mark, 吗, or 要不要 make a question; a ? inside a link does not', () => {
  for (const text of ['推送吗', '这样可以吗', '要不要先停', '先停？', 'Push now?', '第一句。第二句要推吗？后面还有', '选 A\n还是 B ?\n']) assert.ok(asks(text), text);
  for (const text of ['pd 的验证还在排队', '看 https://x.com/a?b=1 的结果', '已推送。', '- Telegram 迁移已经做完，旧服务留到月底']) assert.ok(!asks(text), text);
});

test('keeps of an unseen message its first question with the sentence before it; one asking nothing is not listed', () => {
  // The openings seen on 12-29: with a question after them, the question and its lead-in; without one, nothing.
  assert.deepEqual(unseenOf(':codex-annotation{index="1"} 好。现在 Domo 那边还剩两件，先做哪件？然后我去跑测试。'), { title: '现在 Domo 那边还剩两件，先做哪件？', text: '好。现在 Domo 那边还剩两件，先做哪件？' });
  assert.deepEqual(unseenOf('看板在下面。触发的方案你定了吗？另外 Attach 装好了。'), { title: '触发的方案你定了吗？', text: '看板在下面。触发的方案你定了吗？' });
  assert.deepEqual(unseenOf('要不要先停？还是接着跑？'), { title: '要不要先停？', text: '要不要先停？' });
  assert.deepEqual(unseenOf('- 第一条做完了\n- 第二条：推送吗？'), { title: '第二条：推送吗？', text: '第一条做完了 第二条：推送吗？' });
  assert.deepEqual(unseenOf('Done. Push now? Or wait.'), { title: 'Push now?', text: 'Done. Push now?' });
  // A long lead-in gives way to the question; a link's query is no question.
  const long = unseenOf('前情' + '很长'.repeat(120) + '。现在推送吗？');
  assert.equal(Array.from(long.text).length, 200);
  assert.match(long.text, /^…(很长)+。现在推送吗？$/);
  assert.equal(Array.from(unseenOf('很'.repeat(200) + '吗？').text).length, 200);
  assert.deepEqual(unseenOf('请看 https://example.com/log?job=ship 的日志。现在推送吗？'), { title: '现在推送吗？', text: '请看 https://example.com/log?job=ship 的日志。现在推送吗？' });
  for (const text of ['还没有。现在所有东西都还在老地方，等你说「切」才动。', '看板在下面。', '是这样，同意先不加。', '好。现在 Domo 那边都改完了。']) assert.equal(addUnseen(KANBAN, 'm', text, at(21)), KANBAN, text);
  const listed = addUnseen(KANBAN, 'call_7', '看板在下面。触发的方案你定了吗？另外 Attach 装好了。', at(21));
  const c = parseOrg(listed).cards.find(c => c.props.MSG === 'call_7');
  assert.deepEqual([c.title, c.props.TEXT], ['触发的方案你定了吗？', '看板在下面。触发的方案你定了吗？']);
  assert.match(renderBoard(listed, '', at(22)), /var unseen=\[\["call_7","21:00","看板在下面。触发的方案你定了吗？"\]\]/);
  assert.ok(scriptOf(renderBoard(listed, '', at(22))).includes("t.onclick=function(e){e.stopPropagation();t.classList.toggle('open');};"));
});
