#!/usr/bin/env node
// Renders the board Markdown as an HTML fragment and prints the file's path.
// Transitional, until `visualize` takes a path: `--thread <id>` writes it into that thread's pi-codex-remote
// visualization folder instead and prints the App marker that shows it.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const htmlName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Board section → tab, in tab order. Other sections stay out of the picture.
export const TABS = [
  ['等用户', '等你', 'light-dark(#dc2626,#f87171)'],
  ['在做', '在做', 'light-dark(#2563eb,#60a5fa)'],
  ['排队', '排队', 'light-dark(#6b7280,#9ca3af)'],
  ['等我', '等我', 'light-dark(#d97706,#fbbf24)'],
  ['今天做完', '今天做完', 'light-dark(#059669,#34d399)'],
];

const cells = line => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replaceAll('\\|', '|').replaceAll('`', ''));

/** Returns `{ updated, sections }`: the 更新 time and, per `## ` section, its table rows as cell arrays (header and rule dropped). */
export function parseBoard(md) {
  const sections = {};
  let updated = '', cur = null, header = false;
  for (const line of md.split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { cur = sections[h[1]] = []; header = false; continue; }
    const u = line.match(/^更新[:：]\s*(.+?)\s*$/);
    if (u && !cur) { updated = u[1]; continue; }
    if (!cur || !line.trim().startsWith('|')) continue;
    if (!header) { header = true; continue; }
    if (/^\s*\|?[\s:|-]+$/.test(line)) continue;
    const row = cells(line);
    if (row[0]) cur.push(row);
  }
  return { updated, sections };
}

export const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// JSON inside <script>: escaping `<` keeps `</script>` and `<!--` in cells from ending or confusing it.
const scriptJson = v => JSON.stringify(v).replace(/</g, "\\u003c");

export function defaultTab(data) {
  return data['等你']?.length ? '等你' : '在做';
}

export function renderBoard(md) {
  const { updated, sections } = parseBoard(md);
  const data = {}, colors = {};
  for (const [section, tab, color] of TABS) {
    data[tab] = (sections[section] ?? []).map(r => [r[0], r[1] ?? '']);
    colors[tab] = color;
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
</style>
<div class="bd" id="board-root">
  <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px">
    <div style="font-weight:700;font-size:17px">看板</div>
    <div class="mut" style="font-size:12px">${escapeHtml(shown)}</div>
  </div>
  <div id="tabs" style="display:flex;gap:6px;margin-bottom:12px;flex-wrap:wrap"></div>
  <div id="list"></div>
  <script>
  (function(){
    var data=${scriptJson(data)};
    var colors=${scriptJson(colors)};
    var tabs=document.getElementById('tabs'),list=document.getElementById('list'),cur=${scriptJson(defaultTab(data))};
    function draw(){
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
      data[cur].forEach(function(r){
        var d=document.createElement('div');d.className='card';d.style.borderLeftColor=colors[cur];
        var t=document.createElement('div');t.style.fontWeight='600';t.textContent=r[0];
        d.appendChild(t);
        if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];d.appendChild(s);}
        list.appendChild(d);
      });
    }
    draw();
  })();
  </script>
</div>
`;
}

/** The App's date folders for a thread, from the time in its UUIDv7 ID (UTC). */
export function visualizationDir(stateDir, threadId) {
  if (typeof threadId !== 'string' || !uuidV7.test(threadId)) {
    throw new Error(`Thread ID ${JSON.stringify(threadId ?? '')} is not a UUIDv7, so it has no visualization folder; pass --thread <v7 id>.`);
  }
  const d = new Date(Number.parseInt(`${threadId.slice(0, 8)}${threadId.slice(9, 13)}`, 16));
  const date = [String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')];
  return join(stateDir, 'visualizations', ...date, threadId);
}

/** Writes `<name>.html` into the thread's folder by rename, replacing one of that name; returns its path. */
export async function writeVisualization(stateDir, threadId, name, html) {
  if (!htmlName.test(name)) throw new Error('Name must be lowercase letters, digits, and hyphens.');
  const dir = visualizationDir(stateDir, threadId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${name}.html`), temp = join(dir, `.${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(html);
    await file.close();
    await rename(temp, path);
  } catch (e) {
    await file.close().catch(() => {});
    await rm(temp, { force: true });
    throw e;
  }
  return path;
}

async function main() {
  const { values } = parseArgs({
    options: {
      board: { type: 'string', default: join(homedir(), '.config/pi/tape/memory/board.md') },
      out: { type: 'string' },
      thread: { type: 'string' },
      'state-dir': { type: 'string', default: join(homedir(), '.local/state/pi/codex-remote') },
      name: { type: 'string', default: 'board' },
    },
  });
  const html = renderBoard(await readFile(values.board, 'utf8'));
  if (values.thread !== undefined) {
    await writeVisualization(values['state-dir'], values.thread, values.name, html);
    console.log(`::codex-inline-vis{file="${values.name}.html"}`);
    return;
  }
  const out = values.out ?? join(await mkdtemp(join(tmpdir(), 'board-')), `${values.name}.html`);
  await writeFile(out, html);
  console.log(out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
