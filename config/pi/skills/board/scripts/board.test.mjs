import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultTab, escapeHtml, parseArchive, parseBoard, renderBoard } from './board.mjs';

const BOARD = `# 看板

更新：2026-12-24 19:50
已收批注： m1-1  m1-2

规则：\`|\` 写成 \`\\|\`。

## 在做

| 事 | 状态 | 备注 |
|---|---|---|
| 桥补 \`显示\` | 写完，a \\| b | \`128f5559\` |
| 只有事 | | |

## 等用户

| 事 | 要你做什么 | 备注 |
|---|---|---|
| BotFather | 贴一下 </script><b> | 内部 |

## 今天已定（留痕）

| 事 | 定了什么 | 备注 |
|---|---|---|
| 定了 | 用新版 | 秘密 |
`;

const ARCHIVE = `# 看板归档

## 2026-12-24

### 做完

| 事 | 状态 | 备注 |
|---|---|---|
| 迁移 | 删了 | \`eeed2922\` |
| 出图 | 好了 | |

### 已定

| 事 | 定了什么 | 备注 |
|---|---|---|
| 定了 | 不进历史 | |

## 2026-12-23

### 已定

| 事 | 定了什么 | 备注 |
|---|---|---|
| 只有已定 | x | |
`;

const dataOf = html => JSON.parse(html.match(/var data=(.*);/)[1]);

test('parses the time and each section table, dropping header, rule, and backticks, unescaping \\|', () => {
  const { updated, sections } = parseBoard(BOARD);
  assert.equal(updated, '2026-12-24 19:50');
  assert.deepEqual(parseBoard(BOARD).handled, ['m1-1', 'm1-2']);
  assert.deepEqual(parseBoard('').handled, []);
  assert.deepEqual(sections['在做'], [['桥补 显示', '写完，a | b', '128f5559'], ['只有事', '', '']]);
  assert.deepEqual(sections['等用户'], [['BotFather', '贴一下 </script><b>', '内部']]);
  assert.equal(sections['今天已定（留痕）'].length, 1);
});

test('renders six tabs of two columns, 已定 included, notes and other sections left out', () => {
  const html = renderBoard(BOARD);
  const data = dataOf(html);
  assert.deepEqual(Object.keys(data), ['等你', '在做', '排队', '等我', '今天做完', '已定']);
  assert.deepEqual(data['在做'][0], ['桥补 显示', '写完，a | b']);
  assert.deepEqual(data['已定'], [['定了', '用新版']]);
  assert.doesNotMatch(html, /128f5559|内部|秘密|<html|<body|<head/);
  assert.match(html, />12-24 19:50</);
});

test('parses each archive day, newest first, keeping only its 做完 rows', () => {
  assert.deepEqual(parseArchive(ARCHIVE), [
    ['2026-12-24', [['迁移', '删了', 'eeed2922'], ['出图', '好了', '']]],
    ['2026-12-23', []],
  ]);
  assert.deepEqual(parseArchive(''), []);
});

test('adds a 历史 tab of days with done counts, and notes left out', () => {
  const html = renderBoard(BOARD, ARCHIVE);
  const data = dataOf(html);
  assert.deepEqual(Object.keys(data), ['等你', '在做', '排队', '等我', '今天做完', '已定', '历史']);
  assert.deepEqual(data['历史'], [['2026-12-24', [['迁移', '删了'], ['出图', '好了']]], ['2026-12-23', []]]);
  assert.doesNotMatch(html, /eeed2922|不进历史|只有已定/);
  assert.equal(Object.keys(dataOf(renderBoard(BOARD, '# 看板归档\n'))).length, 6);
  assert.equal(dataOf(renderBoard(BOARD, ARCHIVE.repeat(20)))['历史'].length, 30);
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.doesNotMatch(script, /\.open=/);
});

test('keeps card notes only in the visual\'s saved state, dropping the ids already handled', () => {
  const script = renderBoard(BOARD).match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /var handled=\["m1-1","m1-2"\];/);
  assert.match(script, /if\(handled\.indexOf\(n\.id\)<0\)notes\[[^\]]+\]=n;else done=true;/);
  assert.equal(script.match(/setWidgetState/g).length, 1);
  assert.match(script, /setWidgetState\(\{modelContent:all\.length\?\{board_notes:all\}:null\}\)/);
  assert.match(script, /if\(text\)notes\[key\]=\{id:batch\+'-'\+\(\+\+seq\),tab:k,card:r\[0\],text:text\};else delete notes\[key\]/);
  assert.equal(script.match(/save\(/g).length, 3);
  assert.doesNotMatch(script, /sendFollowUpMessage|fetch\(|XMLHttpRequest|WebSocket|localStorage/);
});

test('escapes cells so they cannot leave the script', () => {
  const html = renderBoard(BOARD);
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.match(html, /\\u003c\/script>\\u003cb>/);
  assert.equal(dataOf(html)['等你'][0][1], '贴一下 </script><b>');
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.match(renderBoard('更新：<i>\n'), />&lt;i&gt;</);
});

test('opens 等你 when the user has something to do, else 在做', () => {
  assert.equal(defaultTab({ '等你': [['a', 'b']] }), '等你');
  assert.equal(defaultTab({ '等你': [] }), '在做');
  assert.match(renderBoard(BOARD), /cur="等你"/);
  assert.match(renderBoard(BOARD.replace(/## 等用户[\s\S]*?(?=## 今天)/, '')), /cur="在做"/);
});

test('CLI writes the HTML to --out, resolved, or a temporary file, and prints its absolute path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const script = fileURLToPath(new URL('./board.mjs', import.meta.url));
  try {
    const board = join(dir, 'board.md');
    writeFileSync(board, BOARD);
    const run = (...args) => execFileSync(process.execPath, [script, '--board', board, ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    const out = join(dir, 'out.html');
    assert.equal(run('--out', 'out.html'), `${realpathSync(dir)}/out.html\n`);
    assert.equal(readFileSync(out, 'utf8'), renderBoard(BOARD));
    writeFileSync(join(dir, 'board-archive.md'), ARCHIVE);
    run('--out', 'out.html');
    assert.equal(readFileSync(out, 'utf8'), renderBoard(BOARD, ARCHIVE));
    const temp = run().trim();
    try {
      assert.match(temp, /^\/.*board-.*\/board\.html$/);
      assert.equal(readFileSync(temp, 'utf8'), renderBoard(BOARD, ARCHIVE));
    } finally {
      rmSync(join(temp, '..'), { recursive: true, force: true });
    }
    assert.throws(() => run('--thread', 'x'), e => /thread/.test(e.stderr));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
