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
  ['今天已定（留痕）', '已定', 'light-dark(#6b7280,#9ca3af)'],
];
const HISTORY_COLOR = 'light-dark(#7c3aed,#a78bfa)';
// Latest archive days embedded in the picture, keeping it well under visualize's 5 MB.
const HISTORY_DAYS = 30;

const cells = line => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replaceAll('\\|', '|').replaceAll('`', ''));

/** Returns `{ updated, handled, sections }`: the 更新 time, the 已收批注 note ids, and, per `## ` section, its table rows as cell arrays (header and rule dropped). */
export function parseBoard(md) {
  const sections = {};
  let updated = '', handled = [], cur = null, header = false;
  for (const line of md.split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { cur = sections[h[1]] = []; header = false; continue; }
    const u = line.match(/^更新[:：]\s*(.+?)\s*$/);
    if (u && !cur) { updated = u[1]; continue; }
    const n = line.match(/^已收批注[:：](.*)$/);
    if (n && !cur) { handled = n[1].split(/\s+/).filter(Boolean); continue; }
    if (!cur || !line.trim().startsWith('|')) continue;
    if (!header) { header = true; continue; }
    if (/^\s*\|?[\s:|-]+$/.test(line)) continue;
    const row = cells(line);
    if (row[0]) cur.push(row);
  }
  return { updated, handled, sections };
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
  const { updated, handled, sections } = parseBoard(md);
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
  .bd .card{cursor:pointer}
  .bd .note{margin-top:8px;display:flex;gap:6px;align-items:flex-end;cursor:auto}
  .bd .note .tw{flex:1;min-width:0;overflow:hidden}
  /* 16px keeps iOS from zooming in on focus; the scale shows it at the cards' 13px. */
  .bd .note textarea{display:block;width:123.077%;transform:scale(.8125);transform-origin:0 0;box-sizing:border-box;padding:6px 10px;border-radius:10px;font:16px/1.35 -apple-system,system-ui,sans-serif;color:inherit;background:var(--background,light-dark(#fff,#111827));border:1px solid var(--border,light-dark(#e5e7eb,#374151));resize:none;overflow:hidden}
  .bd .note .go{flex:none;width:22px;height:22px;margin-bottom:3px;padding:0;border:none;border-radius:0;display:flex;align-items:center;justify-content:center;background:none;color:var(--foreground,light-dark(#1f2937,#e5e7eb))}
  .bd .note .go:disabled{color:var(--muted-foreground,light-dark(#6b7280,#9ca3af));opacity:.5;cursor:default}
  .bd .two>*{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:1;overflow:hidden}
</style>
<div class="bd" id="board-root">
  <div style="display:flex;gap:6px;align-items:center;margin-bottom:12px">
    <div id="tabs" style="display:flex;gap:6px;flex-wrap:wrap;flex:1;min-width:0"></div>
    <span class="mut" style="font-size:11px;white-space:nowrap">${escapeHtml(shown)}</span>
  </div>
  <div id="list"></div>
  <div id="note-err" class="mut" style="font-size:12px;margin-top:8px" hidden>批注存不住</div>
  <script>
  (function(){
    var data=${scriptJson(data)};
    var colors=${scriptJson(colors)};
    // Card notes live in this visual's saved state, which the App hands the assistant before the user's next message (and
    // again after a resume or compaction, so each note has an id). Restored when the visual reopens, less the ids the
    // assistant has handled (已收批注 in the board), which it saves away; otherwise saved only on edits.
    var handled=${scriptJson(handled)};
    var batch=Date.now().toString(36)+Math.random().toString(36).slice(2,6),seq=0,notes={};
    var saved=window.openai&&window.openai.widgetState&&window.openai.widgetState.modelContent,done=false;
    (saved&&saved.board_notes||[]).forEach(function(n){if(handled.indexOf(n.id)<0)notes[n.tab+'\\n'+n.card]=n;else done=true;});
    // A save the host refuses (no persistence, over 16 KiB) is undone and shown as 批注存不住.
    function save(undo){
      var all=Object.keys(notes).map(function(key){return notes[key];});
      Promise.resolve().then(function(){return window.openai.setWidgetState({modelContent:all.length?{board_notes:all}:null});})
        .then(function(){document.getElementById('note-err').hidden=true;},function(){if(undo)undo();document.getElementById('note-err').hidden=false;});
    }
    if(done)save();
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
      if(cur!=='历史'){data[cur].forEach(function(r){list.appendChild(card(r,cur));});return;}
      // One collapsed line per day, then one per item that opens to its status; days past the first 7 wait behind 更多.
      var dets=data[cur].map(function(d,i){
        var det=document.createElement('details');det.hidden=i>=7;
        var s=document.createElement('summary');s.textContent=d[0]+' ';
        var n=document.createElement('span');n.className='mut';n.textContent=d[1].length+' 件';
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
    function card(r,k){
      var key=k+'\\n'+r[0];
      var d=document.createElement('div');d.className='card';d.style.borderLeftColor=colors[k];
      var t=document.createElement('div');t.style.fontWeight='600';t.textContent=r[0];
      d.appendChild(t);
      // 已定 keeps each card to two lines (事, then what was decided) until it is tapped open.
      if(k==='已定'){d.className+=' two';d.dataset.two='1';}
      if(r[1]){var s=document.createElement('div');s.className='sub';s.textContent=r[1];d.appendChild(s);}
      var line=document.createElement('div');line.className='sub';d.appendChild(line);
      function mark(){line.textContent=notes[key]?'✎ '+notes[key].text:'';line.hidden=!line.textContent;}
      mark();
      // A tap opens the card's note box (one at a time), focused with any note selected, except in 已定, where a tap is
      // mostly for reading the card in full; another tap closes it.
      d.onclick=function(){
        var mine=!!list.querySelector('.note')&&list.querySelector('.note').parentNode===d;
        close();
        if(!mine){
          d.classList.remove('two');d.appendChild(editor(r,k,key,mark));
          if(k!=='已定'){var ta=d.querySelector('textarea');ta.focus();ta.setSelectionRange(0,ta.value.length);}
        }
      };
      return d;
    }
    // Closing a box without Enter or its ✓ drops what was typed in it.
    function close(){
      var f=list.querySelector('.note');if(!f)return;
      var d=f.parentNode;f.remove();if(d.dataset.two)d.classList.add('two');
    }
    document.getElementById('board-root').addEventListener('click',function(e){if(!e.target.closest('.card'))close();});
    // Enter (Shift+Enter for a new line) or ✓ keeps the text as the card's note under a new id, or drops the note when empty;
    // ✓ fades when there is no change to keep.
    function editor(r,k,key,mark){
      var f=document.createElement('div');f.className='note';
      f.onclick=function(e){e.stopPropagation();};
      var ta=document.createElement('textarea');ta.rows=1;ta.maxLength=1000;ta.enterKeyHint='done';
      var was=notes[key]?notes[key].text:'';ta.value=was;
      var ok=document.createElement('button');ok.className='go';ok.disabled=true;ok.setAttribute('aria-label','确认');
      ok.innerHTML='<svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 8 6 11.5 12.5 4"/></svg>';
      function commit(){
        var text=ta.value.trim();
        if(text!==was){
          var prev=notes[key];
          if(text)notes[key]={id:batch+'-'+(++seq),tab:k,card:r[0],text:text};else delete notes[key];
          mark();save(function(){if(prev)notes[key]=prev;else delete notes[key];mark();});
        }
        close();
      }
      ok.onclick=commit;
      var shift=false;
      ta.onkeydown=function(e){
        shift=e.key==='Enter'&&e.shiftKey;
        if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();commit();}
      };
      // Some phone keyboards report their Enter only as the line break it inserts.
      ta.addEventListener('beforeinput',function(e){
        if((e.inputType==='insertLineBreak'||e.inputType==='insertParagraph')&&!shift&&!e.isComposing){e.preventDefault();commit();}
        shift=false;
      });
      // One line high, growing with what is typed.
      var w=document.createElement('div');w.className='tw';w.appendChild(ta);
      function grow(){ta.style.height='auto';ta.style.height=ta.scrollHeight+2+'px';w.style.height=ta.offsetHeight*.8125+'px';}
      ta.oninput=function(){grow();ok.disabled=ta.value.trim()===was;};requestAnimationFrame(grow);
      // Once the keyboard is up, bring the box back into view.
      ta.onfocus=function(){setTimeout(function(){f.scrollIntoView({block:'nearest'});},300);};
      f.appendChild(w);f.appendChild(ok);
      return f;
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
