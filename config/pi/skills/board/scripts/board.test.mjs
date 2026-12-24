import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultTab, escapeHtml, parseBoard, renderBoard, visualizationDir, writeVisualization } from './board.mjs';

const BOARD = `# 看板

更新：2026-12-24 19:50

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
| 不进图 | 秘密 | |
`;

// 2026-11-04T... UTC, as the thread the board was first drawn in.
const V7 = '01a1a514-c53a-75ff-9e6d-9962d45e18c1';
const dataOf = html => JSON.parse(html.match(/var data=(.*);/)[1]);

test('parses the time and each section table, dropping header, rule, and backticks, unescaping \\|', () => {
  const { updated, sections } = parseBoard(BOARD);
  assert.equal(updated, '2026-12-24 19:50');
  assert.deepEqual(sections['在做'], [['桥补 显示', '写完，a | b', '128f5559'], ['只有事', '', '']]);
  assert.deepEqual(sections['等用户'], [['BotFather', '贴一下 </script><b>', '内部']]);
  assert.equal(sections['今天已定（留痕）'].length, 1);
});

test('renders five tabs of two columns, notes and other sections left out', () => {
  const html = renderBoard(BOARD);
  const data = dataOf(html);
  assert.deepEqual(Object.keys(data), ['等你', '在做', '排队', '等我', '今天做完']);
  assert.deepEqual(data['在做'][0], ['桥补 显示', '写完，a | b']);
  assert.doesNotMatch(html, /128f5559|内部|秘密|<html|<body|<head/);
  assert.match(html, />12-24 19:50</);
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

test('files under the UTC date of a v7 ID and refuses other IDs', () => {
  assert.equal(visualizationDir('/s', V7), `/s/visualizations/2026/11/04/${V7}`);
  for (const id of [undefined, '', 'b061217c', '0e5c2a3e-1b2c-4d5e-8f90-123456789abc']) {
    assert.throws(() => visualizationDir('/s', id), /not a UUIDv7/);
  }
});

test('writes and replaces the file, leaving no temporary file', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'board-'));
  try {
    const path = await writeVisualization(stateDir, V7, 'board', 'one');
    await writeVisualization(stateDir, V7, 'board', 'two');
    assert.equal(readFileSync(path, 'utf8'), 'two');
    assert.deepEqual(readdirSync(visualizationDir(stateDir, V7)), ['board.html']);
    await assert.rejects(writeVisualization(stateDir, V7, 'Board', 'x'), /lowercase/);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('CLI writes the HTML to --out or a temporary file and prints its path, or with --thread into the thread folder and prints the marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const script = fileURLToPath(new URL('./board.mjs', import.meta.url));
  try {
    const board = join(dir, 'board.md'), stateDir = join(dir, 'state');
    writeFileSync(board, BOARD);
    const run = (...args) => execFileSync(process.execPath, [script, '--board', board, '--state-dir', stateDir, ...args], { encoding: 'utf8', stdio: 'pipe' });
    const out = join(dir, 'out.html');
    assert.equal(run('--out', out), `${out}\n`);
    assert.equal(readFileSync(out, 'utf8'), renderBoard(BOARD));
    const temp = run().trim();
    try {
      assert.match(temp, /board-.*[/\\]board\.html$/);
      assert.equal(readFileSync(temp, 'utf8'), renderBoard(BOARD));
    } finally {
      rmSync(join(temp, '..'), { recursive: true, force: true });
    }
    assert.throws(() => readdirSync(stateDir));
    assert.equal(run('--thread', V7), '::codex-inline-vis{file="board.html"}\n');
    assert.equal(readFileSync(join(visualizationDir(stateDir, V7), 'board.html'), 'utf8'), renderBoard(BOARD));
    for (const id of ['b061217c', '']) assert.throws(() => run('--thread', id), e => /not a UUIDv7/.test(e.stderr));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
