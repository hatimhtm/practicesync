'use strict';
/*
 * Patient Check over a long period, in real Chrome on look-alikes of both websites. The quick
 * way (both reports, then only the days that don't match) has to give exactly the answer that
 * opening every single day gives, also when the report is wrong or missing. Fake names.
 *   node test/patient-long.test.js [1|2]
 */
const path = require('path');
const { chromium } = require('playwright-core');
const src = (f) => require(path.join(__dirname, '..', 'src', 'main', f));
const sync = src('sync'), login = src('login'), engine = src('liveEngine'), m = src('model'), pc = src('patientCheck'), pr = src('patientRun'), pfReport = src('pfReport'), spReport = src('spReport'), book = src('book');
let pass = 0, fail = 0;
const check = (n, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${n}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const MAINS = m.DEMO_MAIN_DOCTORS, CARYN = MAINS[0].name;
const P = (name, discipline, main) => m.makeProvider({ name, discipline, mainDoctor: MAINS[main].name, codes: '97112 x2, 97530 x2 (59)' });
const PROVIDERS = [P('Pat Teeson', 'PT', 0), P('Olive Teeson', 'OT', 1), P('Quinn Barrow', 'PT', 0), P('Rae Barrow', 'OT', 1)];
const R = 'Rowan Testerly', X = 'Max Example', OTHERS = ['Ida Placeholder', 'Bo Fakename', 'Cy Sample', 'Di Madeup', 'Ed Pretend', 'Flo Invented', 'Gus Nobody', 'Hal Notreal', 'Ivy Standin', 'Jo Dummy', 'Kit Mockup', 'Lou Fiction'];
const CLIENTS = [R, X, ...OTHERS].map((name) => ({ name, status: 'Insurance', codes: '' }));
const pad = (n) => String(n).padStart(2, '0');
const mdy = (d) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
const NOW = new Date(), ago = (n) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - n);
const last = (n) => Array.from({ length: n }, (_, i) => mdy(ago(n - 1 - i)));

// The office's year: what the schedule shows (PF) and what SimplePractice has (SP).
const PF = {}, SP = {};
const T = ['9:00 AM', '9:30 AM', '10:00 AM', '11:15 AM', '12:00 PM', '1:00 PM', '1:45 PM', '2:30 PM', '3:00 PM', '4:00 PM', '4:30 PM', '5:00 PM', '5:30 PM', '6:00 PM'];
for (let n = 0; n < 420; n++) {
  const d = ago(n), date = mdy(d), dow = d.getDay();
  const pf = [], sp = [];
  const visit = (name, doc, disc, i, status = 'SN Seen', note = '', there = /Seen/.test(status)) => { pf.push({ time: T[i % T.length], name, doc, status, note }); if (there) sp.push(name.replace(' ', ` ${disc} `)); };
  if (n !== 200 && n !== 201) OTHERS.forEach((name, i) => { if ((i + n) % 3 || i < 4) visit(name, i % 2 ? 'Olive Teeson' : 'Pat Teeson', i % 2 ? 'OT' : 'PT', i, (i + n) % 9 ? 'SN Seen' : 'CX Cancelled', (i + n) % 9 ? '' : 'CX>24'); });
  if (dow === 1) visit(R, n > 150 ? 'Quinn Barrow' : 'Pat Teeson', 'PT', 3, n < 3 ? 'PN Pending arrival' : 'SN Seen');
  if (dow === 3) visit(R, 'Olive Teeson', 'OT', 6, ...[['CX Cancelled', 'CX>24 vacation'], ['CX Cancelled', 'CX<24 sick'], ['CX Cancelled', 'Therapist CX'], ['NS No show', ''], ['CX Cancelled', 'CX>24', true]][Math.floor(n / 7) % 9] || ['SN Seen']);
  if (dow === 5) { visit(R, 'Pat Teeson', 'PT', 1); visit(R, 'Olive Teeson', 'OT', 8, 'SN Seen', '', Math.floor(n / 7) % 11 !== 4); }
  if (dow === 2) visit(X, 'Pat Teeson', 'PT', 5, 'SN Seen', '', Math.floor(n / 7) % 13 !== 6);
  if (dow === 4 && Math.floor(n / 7) % 10 === 7) sp.push('Rowan PT Testerly'); // an extra one in SimplePractice
  if (n % 37 === 5) visit('Sunny Contract Agency', 'Pat Teeson', 'PT', 2, 'SN Seen', '', false);
  PF[date] = pf; SP[date] = sp;
}

/* ------------------------------- the look-alikes ------------------------------- */
const pfApp = `<!doctype html><body><div id="app"></div><script>
if(/#in$/.test(location.href)){sessionStorage.in='1';location.hash='#/PF/home'}
const app=document.getElementById('app'),p2=n=>String(n).padStart(2,'0'),md=d=>p2(d.getMonth()+1)+'/'+p2(d.getDate())+'/'+d.getFullYear();
let cur=new Date(),ask=0;const O=OPTS;
function day(){const d=md(cur),me=++ask;document.querySelector('[data-element="scheduler-selected-date"]').textContent=cur.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric'});
 fetch('/api/day?d='+d).then(r=>r.json()).then(rows=>{if(!O.racy&&me!==ask)return;if(!document.getElementById('rows'))return;
 document.getElementById('n').textContent=rows.length+' Appointments';
 document.getElementById('rows').innerHTML=rows.map(v=>'<tr class="data-table__row"><td><span data-element="start-time">'+v.time+'</span><div data-element="intake-status-select-1"><span class="composable-select__selection">'+v.status.replace(/</g,'&lt;')+'</span></div></td><td><a data-element="cell-name">'+v.name+'</a></td><td data-element="cell-provider-name-1">'+v.doc+'</td><td><p data-element="cell-appointment-type-1">Follow-Up Visit</p></td><td data-element="cell-chief-complaint-1">'+v.note.replace(/</g,'&lt;')+'</td></tr>').join('')})}
function show(){const h=location.hash;
 if(!sessionStorage.in){app.innerHTML='<input id="inputUsername"><input id="inputPswd" type="password">';if(!/login/.test(h))location.hash='#/login';return}
 if(/scheduler/.test(h)){cur=new Date();app.innerHTML='<button data-element="btn-date-previous">&lt;</button><b data-element="scheduler-selected-date"></b><button data-element="btn-date-next">&gt;</button><p id="n">0 Appointments</p><table><tbody id="rows"></tbody></table>';
  const go=n=>{cur=new Date(cur.getFullYear(),cur.getMonth(),cur.getDate()+n);day()};document.querySelector('[data-element="btn-date-previous"]').onclick=()=>go(-1);document.querySelector('[data-element="btn-date-next"]').onclick=()=>go(1);day();return}
 if(/reporting/.test(h)){if(O.noReport){app.innerHTML='<h1>You don\\'t have access to this page</h1>';return}
  const a=new Date();a.setDate(a.getDate()-6);app.innerHTML='<h1>Appointment & eligibility report</h1><input id="f" value="'+md(a)+'"><input id="t" value="'+md(new Date())+'"><span style="display:inline-flex"><button id="r">Run report</button><button id="m"><i class="caret">▾</i></button></span><ul id="menu" class="dropdown-menu" hidden><li><a class="i">Print</a></li><li><a class="i">Export</a></li></ul><div id="out"></div>';
  let ran=[f.value,t.value];r.onclick=()=>{const w=[f.value,t.value];out.innerHTML='<div class="spinner" style="width:9px;height:9px">.</div>';setTimeout(()=>{ran=w;out.innerHTML=''},400)};m.onclick=()=>{menu.hidden=!menu.hidden};
  menu.querySelectorAll('.i')[1].onclick=async()=>{menu.hidden=true;const c=await (await fetch('/api/report?a='+ran[0]+'&b='+ran[1])).text();const l=document.createElement('a');l.href=URL.createObjectURL(new Blob([c],{type:'application/octet-stream'}));l.download='r.csv';l.click()};return}
 app.innerHTML='<h1>Home</h1>'}
addEventListener('hashchange',show);show();</script>`;
const spApp = `<!doctype html><body><div id="app"></div><script>const p2=n=>String(n).padStart(2,'0'),iso=d=>d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate());
if(/client-attendance/.test(location.pathname)){const q=new URLSearchParams(location.search);fetch('/api/att'+location.search).then(r=>r.json()).then(all=>{let at=0,size=50;const draw=()=>{const r=all.slice(at,at+size);
 app.innerHTML='<button id="mr">Manage report</button><div id="mm" role="menu" hidden><button role="menuitem">Email CSV to me</button><button role="menuitem" id="csv">Download CSV</button></div><div id="pop"></div><table><tr><th>Client</th><th>Clinician</th><th>Date of service</th></tr><tr><td>9 clients</td><td>1 clinicians</td><td>'+all.length+' appointments</td></tr>'+r.map(x=>'<tr><td><a href="#">'+x[0]+'</a></td><td>'+x[1]+'</td><td>'+x[2]+'</td></tr>').join('')+'</table><button id="nx" '+(at+size>=all.length?'disabled':'')+'>Next</button>';
 nx.onclick=()=>{at+=size;setTimeout(draw,60)};mr.onclick=()=>{mm.hidden=false};csv.onclick=()=>{mm.hidden=true;setTimeout(()=>{pop.innerHTML='Attendance ready to download. <a download href="/files/att.csv'+location.search+'">Download report</a>'},700)}};draw()})}
else{let cur=new Date();app.innerHTML='<div class="fc-toolbar-title"></div><button class="fc-prev-button">&lt;</button><button class="fc-next-button">&gt;</button><div class="fc-view-harness"></div>';
 const show=async()=>{const d=iso(cur);document.querySelector('.fc-toolbar-title').textContent=cur.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric'});const g=document.querySelector('.fc-view-harness');g.innerHTML='<div data-date="'+d+'"></div>';const l=await (await fetch('/api/cal?d='+d)).json();if(d!==iso(cur))return;g.firstChild.innerHTML=l.map(t=>'<div data-appt-title="'+t+'">'+t+'</div>').join('')};
 document.querySelector('.fc-prev-button').onclick=()=>{cur.setDate(cur.getDate()-1);show()};document.querySelector('.fc-next-button').onclick=()=>{cur.setDate(cur.getDate()+1);show()};show()}</script>`;
const no = (d) => +(d.slice(6) + d.slice(0, 2) + d.slice(3, 5));
const isoToMdy = (d) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)}`;
const attendance = (q) => { const a = no(isoToMdy(q.get('startsAt'))), b = no(isoToMdy(q.get('endsAt'))); return Object.keys(SP).filter((d) => no(d) >= a && no(d) <= b && d !== mdy(NOW)).sort((x, y) => no(x) - no(y)).flatMap((d) => SP[d].map((t) => [t, CARYN, d])); };
// The report writes some things its own way.
const reportRow = (d, v) => [`${d} ${v.time.replace(/^(\d):/, '0$1:')}`, `"${v.name.replace(' ', '  ')}"`, '01/01/2000', 'Follow-Up Visit', /Seen/.test(v.status) ? 'Seen' : /^CX/.test(v.status) ? 'Cancelled' : /^NS/.test(v.status) ? 'No show' : 'Pending', v.doc === 'Quinn Barrow' ? '"Q Barrow"' : v.doc].join(',');

function office(browser, o = {}) {
  const seen = { days: [], reports: 0, files: 0, sp: 0, tabs: 0, opened: 0 };
  const w = { seen, logins: 0 };
  // Every check gets a new window, like the app's.
  w.open = async () => {
  const ctx = w.ctx = await browser.newContext();
  seen.opened += 1; seen.tabs = 0;
  ctx.on('page', () => { seen.tabs += 1; });
  await ctx.route('**/*', async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === '/api/day') { const d = u.searchParams.get('d'); seen.days.push(d); await wait(o.racy ? 30 + Math.random() * 400 : 60); return r.fulfill({ json: PF[d] || [] }).catch(() => {}); }
    if (u.pathname === '/api/report') { seen.reports += 1; await wait(500); const a = no(u.searchParams.get('a')), b = no(u.searchParams.get('b')); return r.fulfill({ body: ['AppointmentTime,Patient,DOB,AppointmentType,AppointmentStatus,SeenBy', ...Object.keys(PF).filter((d) => no(d) >= a && no(d) <= b).flatMap((d) => PF[d].filter((v, i) => !(o.leaves && o.leaves(d, v, i))).map((v) => reportRow(d, v)))].join('\r\n') }).catch(() => {}); }
    if (u.pathname === '/api/att') { seen.sp += 1; await wait(200); return r.fulfill({ json: attendance(u.searchParams) }).catch(() => {}); }
    if (u.pathname === '/api/cal') return r.fulfill({ json: SP[isoToMdy(u.searchParams.get('d'))] || [] }).catch(() => {});
    if (/simplepractice/.test(u.host)) return r.fulfill({ contentType: 'text/html', body: spApp }).catch(() => {});
    return r.fulfill({ contentType: 'text/html', body: pfApp.replace('OPTS', JSON.stringify({ racy: !!o.racy, noReport: !!o.noReport })) }).catch(() => {});
  });
  ctx.request.get = async (u) => { seen.files += 1; const l = o.noFile ? [] : attendance(new URL(u).searchParams); return { ok: () => !o.noFile, text: async () => ['Client,Clinician,Date of service,Location,Status', `9 clients,1 clinicians,${l.length} appointments,1 offices,1 status`, ...l.map((x) => `"${x[0]}","${x[1]}",${x[2]},Fake,Show`)].join('\n') }; };
  return ctx;
  };
  return w;
}
// Each check opens a window of its own scenario.
const { AsyncLocalStorage } = require('async_hooks');
const which = new AsyncLocalStorage();
engine.openAutomationContext = async () => ({ context: await which.getStore().open() });
login.loginPracticeFusion = async (page) => { which.getStore().logins += 1; await page.goto('https://static.practicefusion.com/apps/ehr/index.html#in'); await page.waitForFunction(() => /#\/PF\//.test(location.href)); return { ok: true }; };
login.loginSimplePractice = async () => ({ ok: true });

const BASE = { secrets: { practiceFusion: {}, simplePractice: {} }, providers: PROVIDERS, mainDoctors: MAINS, clientPayers: CLIENTS, bookedVisits: [], singleBilling: { enabled: true, provider: CARYN, from: '' } };
const facts = (rec) => rec.rows.map((r) => [r.date, r.kind, r.discipline, r.pf && r.pf.time, r.pf && r.pf.therapist, r.sp && r.sp.title, r.note].join('|')).sort();
/** The answer from opening every day. */
async function truth(name, dates) {
  const days = pc.newDayCache();
  for (const d of dates) {
    days.pf.set(d, PF[d].map((v) => ({ patientName: v.name, doctorName: v.doc, time: v.time, status: v.status, note: v.note, confirmation: '', type: 'Follow-Up Visit', date: d })));
    days.sp.set(d, { report: d !== mdy(NOW), columns: [], titles: SP[d].map((title) => ({ title, clinician: d === mdy(NOW) ? '' : CARYN })) });
  }
  const res = await sync.runFullSync({ ...BASE, dates, patient: name, findOnly: true, days, offline: true, onStep: () => {} });
  return pc.compare(res, { patientName: name });
}
async function ask(world, name, dates, o = {}) {
  const steps = [], t = Date.now();
  const at = { ...world.seen, days: world.seen.days.length };
  const r = await which.run(world, () => pr.run({ ...BASE, name, dates, cache: world.cache = world.cache || pc.newDayCache(), moreTabs: login.extraPfTabs, onStep: (s) => steps.push(s), ...o }));
  return { ...r, rec: r.ok ? pc.compare(r.res, { patientName: name }) : null, steps, s: (Date.now() - t) / 1000, opened: new Set(world.seen.days.slice(at.days)).size, reports: world.seen.reports - at.reports, files: world.seen.files - at.files, sp: world.seen.sp - at.sp };
}
const same = (got, want) => got.ok && JSON.stringify(facts(got.rec)) === JSON.stringify(facts(want));
const diff = (got, want) => (got.ok ? { extra: facts(got.rec).filter((x) => !facts(want).includes(x)).slice(0, 4), lacking: facts(want).filter((x) => !facts(got.rec).includes(x)).slice(0, 4), steps: got.steps.slice(-4) } : { error: got.error, steps: got.steps.slice(-6) });

(async () => {
  Object.assign(pfReport.timing, { loadMs: 6000, step: 120, againMs: 500, fileMs: 8000 });
  Object.assign(spReport.timing, { step: 150, csvMs: 9000, againMs: 2500 });
  book.timing.liveMs = 6000;
  const YEAR = last(365), LONG = last(160), THREE = last(90), LONGER = last(120), QUARTER = last(40), MONTH = last(30);
  const [yearR, longR, threeR, threeX, longerR, qR, qX, monthR] = await Promise.all([truth(R, YEAR), truth(R, LONG), truth(R, THREE), truth(X, THREE), truth(R, LONGER), truth(R, QUARTER), truth(X, QUARTER), truth(R, MONTH)]);
  const kinds = yearR.counts;
  check('the made-up year has every kind of result', ['both', 'missing', 'sp_only', 'cancelled', 'cancelled_sp', 'look'].every((k) => kinds[k] > 0), kinds);
  const b = await chromium.launch({ channel: 'chrome' });
  try {
    // Whose list is it? (one that came in late can be the day before's)
    const v = (patientName, time) => ({ patientName, time, doctorName: 'Pat Teeson' });
    const own = [v('Ida Placeholder', '9:00 AM'), v('Bo Fakename', '10:00 AM'), v('Cy Sample', '11:00 AM')], next = [...own.slice(0, 2), v('Di Madeup', '11:00 AM')];
    check('a neighbouring day\'s list isn\'t taken for this day\'s, however alike', pr.alike(own, own, [next]) && !pr.alike(next, own, [next]) && pr.alike(next, own) && !pr.alike([], own) && pr.alike([], [], [own]));
    // Half of them with "1", the other half with "2" (two at a time are kinder to a small computer).
    const half = process.argv[2];
    const all = [
      async () => { // most of a year, on a Practice Fusion that answers late and out of order
        const w = office(b, { racy: true });
        const a = await ask(w, R, LONG);
        check('160 days: the same answer as opening all of them', same(a, longR), diff(a, longR));
        const need = new Set(longR.rows.filter((r) => r.kind !== 'both').map((r) => r.date)).size;
        const times = a.steps.filter((x) => /^Opened \d/.test(x)).length;
        check('…from one report each, opening only the days that differ, in three tabs', a.reports === 1 && a.files === 1 && times <= need + 3 && w.seen.tabs === 4, [a.reports, a.files, times, need, w.seen.tabs]);
        check('…and what can be booked was read in the schedule itself', longR.rows.filter((r) => r.kind === 'missing').every((r) => pc.keptPf(w.cache, { schedule: true }).has(r.date)) && pc.keptPf(w.cache, { schedule: true }).size < 60);
        console.log(`  (160 days in ${a.s.toFixed(0)} s here, ${times} of them opened)`);
      },
      async () => { // one check after the other
        const w = office(b);
        const a = await ask(w, R, THREE);
        check('three months: same answer', same(a, threeR), diff(a, threeR));
        const c = await ask(w, X, THREE);
        check('the next name: same answer, with no report read again', same(c, threeX) && !c.reports && !c.files && !c.sp, [diff(c, threeX), c.reports, c.files, c.sp]);
        const logins = w.logins, windows = w.seen.opened;
        const again = await ask(w, R, THREE);
        check('a name asked for again: at once, with no browser', same(again, threeR) && w.logins === logins && w.seen.opened === windows && again.s < 2, [again.s, w.logins, logins]);
        const more = await ask(w, R, LONGER);
        check('a longer period: only the days it adds', same(more, longerR) && more.steps.some((x) => /appointment report, 30 days at once/.test(x)) && more.steps.some((x) => /Attendance report at the same time, 30 days/.test(x)), [diff(more, longerR), more.steps.slice(0, 3)]);
      },
      async () => { // the report leaves visits out
        const w = office(b, { leaves: (d, v, i) => i % 4 === 1 });
        const a = await ask(w, R, QUARTER);
        check('a report that leaves visits out → every day opened, same answer', same(a, qR) && a.opened >= 40 && a.steps.some((x) => /leaves some visits out/.test(x)), [diff(a, qR), a.opened]);
        check('…in three tabs, SimplePractice in a fourth', w.seen.tabs === 4, w.seen.tabs);
      },
      async () => { // the report lacks only this client's visits, and SimplePractice doesn't have them all either
        const w = office(b, { leaves: (d, v) => v.name === R && Math.floor((ago(0) - new Date(d)) / 86400000) > 12 });
        const a = await ask(w, R, QUARTER);
        check('a report that leaves out just this client → noticed, same answer', same(a, qR), diff(a, qR));
      },
      async () => { // no report page at all
        const w = office(b, { noReport: true });
        const a = await ask(w, X, QUARTER);
        check('no report in Practice Fusion → every day opened, same answer', same(a, qX) && a.opened >= 40 && a.steps.some((x) => /couldn't be read/.test(x)), diff(a, qX));
        console.log(`  (40 days one by one, in three tabs: ${a.s.toFixed(0)} s)`);
      },
      async () => { // SimplePractice's file never comes
        const w = office(b, { noFile: true });
        const a = await ask(w, R, QUARTER);
        check('SimplePractice\'s file doesn\'t come → read on screen, same answer', same(a, qR) && a.sp >= 3, [diff(a, qR), a.sp]);
      },
      async () => { // a month: the reports too
        const w = office(b);
        const a = await ask(w, R, MONTH);
        check('a month: from the reports too, same answer', same(a, monthR) && a.reports === 1 && a.steps.filter((x) => /^Opened \d/.test(x)).length < 10, [diff(a, monthR), a.reports]);
        const order = a.steps.findIndex((x) => /at the same time/.test(x)), end = a.steps.findIndex((x) => /report has \d+ visits/.test(x));
        check('…both websites read at the same time', order >= 0 && order < end, [order, end]);
        console.log(`  (a month in ${a.s.toFixed(0)} s here)`);
      },
      async () => { // the window is closed part-way, then checked again
        const w = office(b);
        const first = ask(w, R, QUARTER);
        while (!w.seen.reports || w.seen.days.length < 3) await wait(50);
        await wait(300); await w.ctx.close();
        const t = Date.now(), a = await first;
        check('the window closed part-way → says so in plain words, at once', !a.ok && /window was closed/.test(a.error) && Date.now() - t < 4000, [a.error, Date.now() - t]);
        const said = a.steps.length; await wait(2500);
        check('…and nothing goes on behind it', a.steps.length === said, a.steps.slice(said));
        const w2 = office(b); w2.cache = w.cache;
        const c = await ask(w2, R, QUARTER);
        check('…and the next try goes on from there', same(c, qR) && !c.reports, [diff(c, qR), c.reports]);
      },
    ];
    await Promise.all(all.filter((_f, i) => !half || i % 2 === half - 1).map((f) => f()));
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
