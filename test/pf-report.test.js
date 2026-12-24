'use strict';
/*
 * Reading Practice Fusion's appointment report, in real Chrome on look-alike pages: the dates,
 * Run report, the small arrow, Export. Every visit of the period, or "couldn't read it".
 * Fake names.
 */
const path = require('path');
const { chromium } = require('playwright-core');
const rep = require(path.join(__dirname, '..', 'src', 'main', 'pfReport'));
let pass = 0, fail = 0;
const check = (n, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${n}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };
const pad = (n) => String(n).padStart(2, '0');
const mdy = (d) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
const span = (from, n) => Array.from({ length: n }, (_, i) => mdy(new Date(from.getFullYear(), from.getMonth(), from.getDate() + i)));
const DATES = span(new Date(2026, 8, 1), 60);
const NAMES = ['Rowan  Testerly', 'Ida Placeholder', 'Max Example', 'Peña O\'Fake'];
const VISITS = span(new Date(2024, 8, 1), 1000).flatMap((d, i) => NAMES.slice(0, 2 + (i % 3)).map((n, k) => ({ d, t: `${pad([1, 9, 12, 4][k])}:0${k} ${k ? 'AM' : 'PM'}`, n, k })));

const page = (o) => `<!doctype html><body><nav><a href="#x">Reports</a></nav><div id="app">Loading…</div><script>
const O=${JSON.stringify(o)};let V=[],from=O.from||'09/24/2026',to=O.to||'10/30/2026',ran=[from,to],runs=0,exports=0;window.pressed=[];
const no=s=>+(s.slice(6)+s.slice(0,2)+s.slice(3,5));
const csv=([a,b])=>['AppointmentTime,Patient,DOB,MobilePhone,HomePhone,OfficePhone,AppointmentType,AppointmentStatus,SeenBy,Copay,Eligibility,Facility',...V.filter(v=>no(v.d)>=no(a)&&no(v.d)<=no(b)&&!(O.drop&&no(v.d)>=no(O.drop[0])&&no(v.d)<=no(O.drop[1])&&runs<=(O.dropRuns||1e9))).map(v=>[v.d+' '+v.t,'"'+v.n+'"','01/01/2000','555','','','Physical Therapy',v.k===1?'Cancelled':'Seen',v.k?'"Pat Teeson, PT"':'Olive Teeson','0','',O.fac||'Fake Home'].join(','))].join('\\r\\n');
function save(text){const a=document.createElement('a');const type=O.mime||'application/octet-stream';
 if(O.how==='data')a.href='data:text/csv;charset=utf-8,'+encodeURIComponent(text);else a.href=URL.createObjectURL(new Blob([text],{type}));
 a.download='AppointmentReport.csv';
 if(O.how==='event'){setTimeout(()=>a.dispatchEvent(new MouseEvent('click')),0)}
 else if(O.how==='inpage'){document.body.appendChild(a);a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));a.remove()}
 else a.click();
 URL.revokeObjectURL(a.href)}
function draw(){document.getElementById('app').innerHTML='<h1>Appointment & eligibility report</h1><input value="All providers"><input id="f" value="'+from+'"><input id="t" value="'+to+'">'
 +(O.noRun?'':'<div class="btn-group" style="display:inline-flex">'+(O.tag==='a'?'<a role="button" id="r">Run report</a>':'<button id="r">Run report</button>')
 +(O.arrow==='none'?'<span id="m" style="width:24px;height:22px;display:inline-block"></span>':O.arrow==='words'?'<button id="m" class="btn dropdown-toggle"><span style="position:absolute;width:1px;height:1px;overflow:hidden">Toggle Dropdown</span>▾</button>':'<button id="m" class="btn"><i class="caret">▾</i></button>')+'</div>')
 +'<ul id="menu" class="dropdown-menu" hidden><li><a class="i">Run report</a></li><li><a class="i">Print</a></li><li><a class="i">Export</a></li></ul><button onclick="pressed.push(\\'save\\')">Save report</button><div id="out"></div><div id="over" hidden style="position:fixed;inset:0;background:#fff8">Updating…</div>';
 const $=i=>document.getElementById(i);
 const edit=(e,set)=>e.addEventListener('change',()=>{set(e.value);if(O.overlay){$('over').hidden=false;setTimeout(()=>$('over').hidden=true,O.overlay)}});
 edit($('f'),v=>{from=v;if(O.strict&&no(from)>no(to)){to=from;$('t').value=to}});edit($('t'),v=>{if(O.strict&&no(v)<no(from)){$('t').value=to}else to=v});
 if(O.lock){$('f').addEventListener('change',()=>{$('f').value='09/24/2026';from='09/24/2026'})}
 if(O.noRun)return;
 $('r').onclick=()=>{pressed.push('run');runs++;const want=[from,to];$('out').innerHTML=O.quiet?'':'<div class="spinner" style="width:20px;height:20px">…</div>';setTimeout(()=>{ran=want;$('out').textContent='done'},O.runMs||200)};
 $('m').onclick=()=>{$('menu').hidden=!$('menu').hidden};
 document.querySelectorAll('.i').forEach(a=>a.onclick=()=>{pressed.push(a.textContent);$('menu').hidden=true;if(a.textContent!=='Export')return;exports++;if(O.never)return;const t=O.other?'Name,Total\\r\\nA,1':csv(ran);setTimeout(()=>save(t),O.exportMs||50)})}
fetch('/visits').then(r=>r.json()).then(v=>{V=v;setTimeout(draw,O.wait||50)});</script>`;

(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  const read = async (o = {}, dates = DATES) => {
    const p = await (await b.newContext()).newPage();
    let files = 0; p.on('download', () => { files += 1; });
    await p.route('**/*', (r) => (/\/visits$/.test(r.request().url()) ? r.fulfill({ contentType: 'application/json', body: JSON.stringify(VISITS) }) : r.fulfill({ contentType: 'text/html', body: page(o) })));
    const t = Date.now();
    const r = await rep.readAppointments(p, dates);
    const ms = Date.now() - t;
    const rows = r.ok ? [...r.byDate.values()].flat() : [];
    return { ...r, rows, ms, files, url: p.url(), pressed: await p.evaluate(() => window.pressed) };
  };
  const want = (dates) => VISITS.filter((v) => dates.includes(v.d)).length;
  Object.assign(rep.timing, { loadMs: 6000, runMs: 6000, fileMs: 2500, step: 120, againMs: 500 });
  try {
    const all = DATES.length && want(DATES);
    const TWO = span(new Date(2024, 9, 1), 760);
    const [plain, event, inpage, data, words, none, link, over, slow, strict, long, gap, gone, never, other, lock, noRun, still] = await Promise.all([
      read(), read({ how: 'event' }), read({ how: 'inpage' }), read({ how: 'data', mime: 'text/csv' }), read({ arrow: 'words' }), read({ arrow: 'none' }), read({ tag: 'a' }),
      read({ overlay: 900 }), read({ quiet: true, runMs: 2200 }), read({ strict: true, from: '01/01/2026', to: '01/31/2026' }), read({}, TWO),
      read({ drop: ['09/01/2026', '09/12/2026'], dropRuns: 1 }), read({ drop: ['09/01/2026', '09/12/2026'] }),
      read({ never: true }), read({ other: true }), read({ lock: true }), read({ noRun: true }), read({ quiet: true, runMs: 60000 }),
    ]);
    check('opens the report, sets the dates, runs it once and exports', plain.ok && /#\/PF\/reporting\/practice\/appointments$/.test(plain.url) && plain.pressed.join() === 'run,Export', [plain.why, plain.pressed]);
    check('every visit of the period, by day', plain.ok && plain.rows.length === all && plain.count === all && plain.byDate.size === 60 && DATES.every((d) => plain.byDate.get(d).length === want([d])), [plain.why, plain.rows.length, all]);
    const has = (o) => plain.rows.some((x) => Object.entries(o).every(([k, v]) => x[k] === v));
    check('time, client, therapist and status, as the schedule writes them', has({ patientName: 'Rowan Testerly', time: '1:00 PM', doctorName: 'Olive Teeson', status: 'Seen' }) && has({ patientName: 'Ida Placeholder', time: '9:01 AM', doctorName: 'Pat Teeson, PT', status: 'Cancelled' }), plain.rows[0]);
    check('phone numbers and birth dates aren\'t kept', !/555|2000/.test(JSON.stringify(plain.rows)));
    const full = DATES.find((d) => want([d]) === 4);
    check('a day\'s visits are in time order', plain.byDate.get(full).map((x) => x.time).join() === '4:03 AM,9:01 AM,12:02 PM,1:00 PM'.replace('12:02 PM', '12:02 AM').split(',').sort((x, y) => (/^12/.test(x) ? -1 : /^12/.test(y) ? 1 : 0)).join(), plain.byDate.get(full).map((x) => x.time));
    check('Chrome never downloads the file itself', [plain, event, inpage, data].every((r) => r.files === 0), [plain, event, inpage, data].map((r) => r.files));
    check('however the page hands the file over', [event, inpage, data].every((r) => r.ok && r.rows.length === all), [event.why, inpage.why, data.why]);
    check('an arrow with hidden words, with no button at all, and a link for a button', [words, none, link].every((r) => r.ok && r.rows.length === all), [words.why, none.why, link.why]);
    check('"Updating…" over the button is waited out', over.ok && over.rows.length === all, over.why);
    check('a run that takes a while: the earlier dates\' file isn\'t taken for it', slow.ok && slow.rows.length === all, [slow.why, slow.rows.length, slow.pressed]);
    check('dates that can\'t pass each other', strict.ok && strict.rows.length === all, strict.why);
    check('two years: asked for a year at a time', long.ok && long.rows.length === want(TWO) && long.pressed.filter((x) => x === 'run').length === 3, [long.why, long.rows.length, want(TWO), long.pressed]);
    check('nobody for days at one end → that stretch is asked for again', gap.ok && gap.rows.length === all, [gap.why, gap.rows.length, all]);
    check('…and if there\'s still nobody, that\'s the answer', gone.ok && gone.rows.length === all - want(DATES.slice(0, 12)), [gone.why, gone.rows.length]);
    check('no file, another file, dates that don\'t stay, no button → "couldn\'t read it"', [never, other, lock, noRun].every((r) => !r.ok && r.why), [never, other, lock, noRun].map((r) => r.why));
    check('a run that never ends → "couldn\'t read it", not the earlier dates', !still.ok, [still.rows.length, still.why]);
    check('nothing else is ever pressed', [plain, event, inpage, data, words, none, link, over, slow, strict, long, gap, gone, never, other, lock].every((r) => r.pressed.every((x) => x === 'run' || x === 'Export')), [none.pressed]);
    console.log(`  (60 days in ${(plain.ms / 1000).toFixed(1)} s, two years in ${(long.ms / 1000).toFixed(1)} s)`);
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
