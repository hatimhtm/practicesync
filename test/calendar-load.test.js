'use strict';
/*
 * A SimplePractice day whose appointments arrive late, in parts, or behind "+N more",
 * in real Chrome on a look-alike calendar. A half-loaded day must never be read as the
 * whole day: that is how booked visits were listed as unbilled. Fake names.
 */
const path = require('path');
const { chromium } = require('playwright-core');
const presets = require(path.join(__dirname, '..', 'src', 'main', 'presets'));
const book = require(path.join(__dirname, '..', 'src', 'main', 'book'));
let pass = 0, fail = 0;
const check = (n, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${n}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };
const DAY = { '2026-12-22': ['Ann Early', 'Bo Early'], '2026-12-21': ['Cy PT Late', 'Di PT Late', 'Ed OT Late', 'Flo Late'] };

/** The heading and the grid change at once; the appointments come from the "server". */
const html = `<div class="fc-toolbar-title"></div><button class="fc-prev-button">&lt;</button><button class="fc-next-button">&gt;</button><div class="fc-view-harness"></div>
<script>let cur=new Date(2026,11,23);const iso=()=>cur.getFullYear()+'-'+String(cur.getMonth()+1).padStart(2,'0')+'-'+String(cur.getDate()).padStart(2,'0');
async function show(){const d=iso();document.querySelector('.fc-toolbar-title').textContent=cur.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric'});
document.querySelector('.fc-view-harness').innerHTML='<div data-date="'+d+'"></div>';
for(const part of [0,1]){const r=await fetch('/api/'+d+'?part='+part);const j=await r.json();if(d!==iso())return;const col=document.querySelector('[data-date="'+d+'"]');
for(const t of j.show){const e=document.createElement('div');e.setAttribute('data-appt-title',t);e.textContent=t;col.appendChild(e);}
if(j.month){for(const t of j.more){const e=document.createElement('div');e.style.visibility='hidden';e.setAttribute('data-appt-title',t);e.textContent=t;col.appendChild(e);}}if(j.more){const a=document.createElement('a');a.className='fc-more-link';a.textContent='+'+j.more.length+' more';a.onclick=()=>{if(j.stuck)return;const p=document.createElement('div');p.className='fc-popover';p.innerHTML=[...j.show,...j.more].map(t=>'<div data-appt-title="'+t+'">'+t+'</div>').join('')+'<span class="fc-popover-close">x</span>';p.querySelector('span').onclick=()=>p.remove();document.querySelector('.fc-view-harness').appendChild(p);};col.appendChild(a);}}}
document.querySelector('.fc-prev-button').onclick=()=>{cur.setDate(cur.getDate()-1);show();};document.querySelector('.fc-next-button').onclick=()=>{cur.setDate(cur.getDate()+1);show();};show();</script>`;

(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  const open = async ({ wait = [0, 0], more = 0, stuck = false, month = false } = {}) => {
    const p = await (await b.newContext()).newPage();
    await p.route('**/*', async (r) => {
      const u = new URL(r.request().url());
      if (u.pathname.startsWith('/poll')) { await new Promise((z) => setTimeout(z, 700)); return r.fulfill({ json: {} }).catch(() => {}); }
      if (u.pathname.startsWith('/live')) return; // a connection that never ends
      if (!u.pathname.startsWith('/api/')) return r.fulfill({ contentType: 'text/html', body: html });
      const part = Number(u.searchParams.get('part')), all = DAY[u.pathname.slice(5)] || [];
      await new Promise((z) => setTimeout(z, wait[part]));
      const half = part ? all.slice(2) : all.slice(0, 2);
      return r.fulfill({ json: part && more ? { show: [], more: half, stuck, month } : { show: half } }).catch(() => {});
    });
    return p;
  };
  const read = async (opts, date = '12/21/2026') => {
    const p = await open(opts);
    if (opts.live) { await p.goto(presets.SP.calendarUrl); await p.evaluate(() => { fetch('/live'); }); }
    // Like the real page: something is always being asked for.
    if (opts.busy) { await p.goto(presets.SP.calendarUrl); await p.evaluate(() => { for (let i = 0; i < 3; i++) setTimeout(() => setInterval(() => fetch('/poll'), 500), i * 170); }); }
    const there = await book.spNavigateToDate(p, date, () => {}, { stay: !!opts.live || !!opts.busy });
    const t0 = Date.now();
    const r = await book.spReadDay(p, date, { quick: !!opts.quick });
    return { there, ok: r.ok, titles: r.titles.map((t) => t.title), p, ms: Date.now() - t0 };
  };
  try {
    book.timing.liveMs = 6000;
    const [quick, late, parts, more, stuck, live, month, slow, busy, busyParts, quickLook] = await Promise.all([
      read({}), read({ wait: [3500, 0] }), read({ wait: [100, 4000] }), read({ more: 1 }), read({ more: 1, stuck: true }), read({ live: true }), read({ more: 1, month: true }),
      (async () => { const p = await open({ wait: [0, 0] }); await book.spNavigateToDate(p, '12/22/2026', () => {}); await book.spReadDay(p, '12/22/2026'); await p.unroute('**/*'); await p.route('**/api/**', async (r) => { await new Promise((z) => setTimeout(z, 3500)); const part = Number(new URL(r.request().url()).searchParams.get('part')); return r.fulfill({ json: { show: part ? DAY['2026-12-21'].slice(2) : DAY['2026-12-21'].slice(0, 2) } }).catch(() => {}); }); await p.evaluate(() => { const f = window.fetch; window.fetch = (u) => f(u.replace(/api\/[^?]+/, 'api/2026-12-22')); }); await book.spNavigateToDate(p, '12/21/2026', () => {}, { stay: true }); const r = await book.spReadDay(p, '12/21/2026'); return { ok: r.ok, titles: r.titles.map((t) => t.title) }; })(),
      read({ busy: true }), read({ busy: true, wait: [100, 4000] }), read({ busy: true, quick: true }),
    ]);
    check('a day that loads at once', quick.ok && quick.titles.length === 4, quick.titles);
    check('appointments 3.5 seconds late → waited for, not "empty"', late.ok && late.titles.length === 4, late.titles);
    check('half now, half 4 seconds later → the whole day', parts.ok && parts.titles.length === 4, parts.titles);
    check('"+2 more" → opened and read, none counted twice', more.ok && more.titles.slice().sort().join() === DAY['2026-12-21'].slice().sort().join(), more.titles);
    check('"+2 more" that won\'t open → the day isn\'t known', !stuck.ok, stuck.titles);
    check('a connection that never ends doesn\'t block reading', live.ok && live.titles.length === 4, live.titles);
    check('month view: hidden ones already in the page aren\'t counted twice', month.ok && month.titles.length === 4, month.titles);
    check('an address that has answered before is waited for, however slow', slow.ok && slow.titles.length === 4, slow.titles);
    check('a page that is never quiet is still read, whole', busy.ok && busy.titles.length === 4 && busy.ms < 16000, [busy.titles, busy.ms]);
    check('…also when half the day comes late', busyParts.ok && busyParts.titles.length === 4, [busyParts.titles, busyParts.ms]);
    check('a quick look takes a few seconds, busy page or not', quickLook.ok && quickLook.titles.length === 4 && quickLook.ms < 5000, [quickLook.titles, quickLook.ms]);
    const back = await book.spNavigateToDate(quick.p, '12/21/2026', () => {}, { stay: true, away: true });
    const again = await book.spReadDay(quick.p, '12/21/2026');
    check('stepping off the day and back reads the same day', back && again.ok && again.titles.length === 4, again.titles);
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
