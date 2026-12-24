'use strict';
/*
 * Reading SimplePractice's Attendance report, in real Chrome on look-alike pages. Either
 * every appointment the report says it has, or "couldn't read it": never a short list.
 */
const path = require('path');
const { chromium } = require('playwright-core');
const rep = require(path.join(__dirname, '..', 'src', 'main', 'spReport'));
let pass = 0, fail = 0;
const check = (n, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${n}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };
const DATES = ['12/17/2026', '12/18/2026', '12/21/2026'];
const ALL = Array.from({ length: 23 }, (_, i) => [`Client${String.fromCharCode(65 + i)} PT Example`, i % 2 ? 'Dr One' : 'Dr Two', DATES[i % 2]]);

const html = (o) => `<nav>Reports</nav><div id="app">Loading report…</div><script>
const O=${JSON.stringify(o)},ALL=O.rows;let size=O.size||10,at=0;
const draw=()=>{const r=ALL.slice(at,at+size);const cell=O.grid?['div role=row','div role=cell','div role=columnheader','div role=table']:['tr','td','th','table'];
const T=(t,x)=>'<'+t+'>'+x+'</'+t.split(' ')[0]+'>';
const sum=O.total===null?'':T(cell[0],T(cell[1],'9 clients')+T(cell[1],'2 clinicians')+T(cell[1],(O.total||ALL.length)+' appointments')+T(cell[1],'1 office')+T(cell[1],'1 status'));
document.getElementById('app').innerHTML='<h1>Attendance</h1>'+T(cell[3],T(cell[0],['Client','Clinician','Date of service','Location','Status'].map(h=>T(cell[2],h)).join(''))+sum+r.map(x=>T(cell[0],T(cell[1],'<a href="/clients/1">'+x[0]+'</a>')+T(cell[1],x[1])+T(cell[1],x[2])+T(cell[1],'Home')+T(cell[1],'Show'))).join(''))
+(O.sizes?'<select onchange="size=+this.value;at=0;later()">'+O.sizes.map(s=>'<option '+(s===size?'selected':'')+'>'+s+'</option>').join('')+'</select>':'')
+(O.csv?'<button onclick="document.getElementById(\\'m\\').hidden=false">Manage report</button><div id="m" role="menu" hidden><button role="menuitem" onclick="window.bad=1">Email CSV to me</button><button role="menuitem" onclick="window.n=(window.n||0)+1;if(window.n>=O.csv)setTimeout(()=>{const a=document.createElement(\\'a\\');a.href=\\'/files/1.csv\\';a.textContent=\\'Download report\\';document.body.appendChild(a);},400)">Download CSV</button></div>':'')+(O.noNext?'':'<button aria-label="Next page" '+(at+size>=ALL.length?'disabled':'')+' onclick="at+=size;later()">›</button><button onclick="window.bad=1">Delete</button>');};
const later=()=>setTimeout(draw,O.lag||50);setTimeout(draw,O.wait||50);</script>`;

(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  const read = async (o) => {
    const p = await (await b.newContext()).newPage();
    let url = '';
    await p.route('**/*', (r) => { if (r.request().isNavigationRequest()) url = r.request().url(); return r.fulfill({ contentType: 'text/html', body: html({ rows: ALL, ...o }) }); });
    // The file itself is asked for outside the page.
    p.context().request.get = async (u) => ({ ok: () => /\/files\/1\.csv$/.test(u), text: async () => ['Client,Clinician,Date of service,Location,Status', `9 clients,2 clinicians,${o.csvTotal || ALL.length} appointments,1 office,1 status`, ...ALL.map((x) => `"${x[0]}",${x[1]},${x[2]},Home,Show`)].join('\r\n') });
    const r = await rep.readAttendance(p, DATES);
    return { ...r, url, n: r.ok ? [...r.byDate.values()].flat().length : 0, bad: await p.evaluate(() => window.bad) };
  };
  rep.timing.loadMs = 9000; rep.timing.csvMs = 12000; rep.timing.againMs = 1500;
  try {
    const [one, pages, slow, sizes, grid, short, blind, wrong, empty, file, fileShort] = await Promise.all([
      read({ size: 50 }), read({ size: 10 }), read({ size: 10, wait: 3000, lag: 1500 }), read({ size: 10, sizes: [10, 25, 100] }), read({ size: 10, grid: true }),
      read({ size: 10, noNext: true }), read({ size: 50, total: null }), read({ size: 50, rows: [['Old Example', 'Dr One', '11/02/2026']] }), read({ rows: [], total: null }),
      read({ size: 10, noNext: true, csv: 2 }), read({ size: 10, noNext: true, csv: 1, csvTotal: 40 }),
    ]);
    check('asks for the period', /client-attendance\?startsAt=2026-12-17&endsAt=2026-12-21$/.test(one.url), one.url);
    check('one page: every appointment, by day, with its clinician', one.ok && one.n === 23 && one.byDate.get(DATES[0]).length === 12 && one.byDate.get(DATES[0])[0].clinician === 'Dr Two', one.n);
    check('a day with none is there, and empty', one.ok && one.byDate.get('12/21/2026').length === 0);
    check('three pages', pages.ok && pages.n === 23, pages.why);
    check('slow pages are waited for', slow.ok && slow.n === 23, slow.why);
    check('more rows per page', sizes.ok && sizes.n === 23, sizes.why);
    check('a report drawn without a <table>', grid.ok && grid.n === 23, grid.why);
    check('fewer rows than it says it has → not used', !short.ok && /10 of its 23/.test(short.why), short);
    check('no total to check against → not used', !blind.ok, blind);
    check('other dates than asked → not used', !wrong.ok && /other dates/.test(wrong.why), wrong.why);
    check('nothing on the page → not used, never "no appointments"', !empty.ok, empty);
    check('the page can\'t be read → its own file is, asked for twice if needed', file.ok && file.n === 23 && file.byDate.get(DATES[0])[0].clinician === 'Dr Two', file.why);
    check('a file with fewer than it says → not used', !fileShort.ok && /23 of its 40/.test(fileShort.why), fileShort);
    check('nothing else is pressed', [one, pages, slow, sizes, grid, file].every((r) => !r.bad));
    const t = (x) => ({ title: x });
    check('report + calendar: everything either shows, nothing twice', rep.mergeTitles([t('A B'), t('A B')], [t('a  b'), t('C D')]).length === 3);
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
