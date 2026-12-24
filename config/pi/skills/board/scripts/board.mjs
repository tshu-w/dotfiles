#!/usr/bin/env node
// Renders the board Markdown as an HTML fragment and prints the path of the file it wrote.
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Board section → tab, in tab order. Other sections stay out of the picture.
export const TABS = [
  ['等用户', '等你', 'light-dark(#dc2626,#f87171)'],
  ['在做', '在做', 'light-dark(#2563eb,#60a5fa)'],
  ['排队', '排队', 'light-dark(#6b7280,#9ca3af)'],
  ['等我', '等我', 'light-dark(#d97706,#fbbf24)'],
  ['今天做完', '今天做完', 'light-dark(#059669,#34d399)'],
];
const HISTORY_COLOR = 'light-dark(#7c3aed,#a78bfa)';
// Latest archive days embedded in the picture, keeping it well under visualize's 5 MB.
const HISTORY_DAYS = 30;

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

/** Returns `[day, rows]` per `## YYYY-MM-DD` archive section, in file order, with the rows of its `### 做完` table. */
export const parseArchive = md => md.split(/^##\s+(?=\d{4}-\d{2}-\d{2})/m).slice(1).map(chunk => {
  const [day, ...rest] = chunk.split('\n');
  return [day.trim(), parseBoard(rest.join('\n').replace(/^###/gm, '##')).sections['做完'] ?? []];
});

export const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// JSON inside <script>: escaping `<` keeps `</script>` and `<!--` in cells from ending or confusing it.
const scriptJson = v => JSON.stringify(v).replace(/</g, "\\u003c");

export function defaultTab(data) {
  return data['等你']?.length ? '等你' : '在做';
}

export function renderBoard(md, archive = '') {
  const { updated, sections } = parseBoard(md);
  const data = {}, colors = {};
  const twoCols = rows => rows.map(r => [r[0], r[1] ?? '']);
  for (const [section, tab, color] of TABS) {
    data[tab] = twoCols(sections[section] ?? []);
    colors[tab] = color;
  }
  const days = parseArchive(archive).slice(0, HISTORY_DAYS);
  if (days.length) {
    data['历史'] = days.map(([day, rows]) => [day, twoCols(rows)]);
    colors['历史'] = HISTORY_COLOR;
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
  .bd summary{cursor:pointer;padding:6px 2px;font-weight:600}
  .bd summary span{font-weight:400;font-size:13px}
  .bd .it{margin:0 0 3px 6px;padding:3px 8px;border-left:3px solid;font-size:13px}
  .bd .it summary{padding:0;font-weight:400;list-style:none}
  .bd .it summary::-webkit-details-marker{display:none}
  .bd .it>:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .bd .it[open]>summary{white-space:normal}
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
        b.textContent=k==='历史'?k:k+' '+data[k].length;
        b.style.color=colors[k];
        if(k===cur){b.className='on';b.style.background=colors[k];b.style.borderColor=colors[k];}
        b.onclick=function(){cur=k;draw();};
        tabs.appendChild(b);
      });
      list.innerHTML='';
      if(cur!=='历史'){data[cur].forEach(function(r){list.appendChild(card(r,colors[cur]));});return;}
      // One collapsed line per day, then one per item that opens to its status; days past the first 7 wait behind 更多.
      var dets=data[cur].map(function(d,i){
        var det=document.createElement('details');det.hidden=i>=7;
        var s=document.createElement('summary');s.textContent=d[0]+' ';
        var n=document.createElement('span');n.className='mut';n.textContent='做完 '+d[1].length+' 件';
        s.appendChild(n);det.appendChild(s);
        d[1].forEach(function(r){
          var it=document.createElement(r[1]?'details':'div');it.className='it';it.style.borderLeftColor=colors['今天做完'];
          var t=document.createElement(r[1]?'summary':'div');t.textContent=r[0];it.appendChild(t);
          if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];it.appendChild(s);}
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
    function card(r,color){
      var d=document.createElement('div');d.className='card';d.style.borderLeftColor=color;
      var t=document.createElement('div');t.style.fontWeight='600';t.textContent=r[0];
      d.appendChild(t);
      if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];d.appendChild(s);}
      return d;
    }
    draw();
  })();
  </script>
</div>
`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      board: { type: 'string', default: join(homedir(), '.config/pi/tape/memory/board.md') },
      out: { type: 'string' },
    },
  });
  const archive = await readFile(join(dirname(values.board), 'board-archive.md'), 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
  const html = renderBoard(await readFile(values.board, 'utf8'), archive);
  const out = values.out ? resolve(values.out) : join(await mkdtemp(join(tmpdir(), 'board-')), 'board.html');
  await writeFile(out, html);
  console.log(out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
