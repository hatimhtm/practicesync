'use strict';
/*
 * Patient Check: one client's visits, Practice Fusion beside SimplePractice. The real
 * sync runs, with both websites stood in for. Fake names.
 */
const path = require('path');
const src = (f) => require(path.join(__dirname, '..', 'src', 'main', f));
const sync = src('sync'), book = src('book'), login = src('login'), presets = src('presets'), m = src('model'), pc = src('patientCheck'), ub = src('unbilled');
// Both websites are stood in for and answer at once: the pauses between steps can be short.
const realTimeout = global.setTimeout;
global.setTimeout = (f, ms, ...a) => realTimeout(f, (ms || 0) / 10, ...a);
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${name}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };

const MAINS = m.DEMO_MAIN_DOCTORS;
const CARYN = MAINS[0].name;
const ROSTER = [
  m.makeProvider({ name: 'Pat Teeson', discipline: 'PT', mainDoctor: CARYN, codes: '97112 x2, 97530 x2 (59)' }),
  m.makeProvider({ name: 'Olive Teeson', discipline: 'OT', mainDoctor: MAINS[1].name, codes: '97112 x2, 97530 x2 (59)' }),
];
const CLIENTS = [{ name: 'Rowan Testerly', status: 'Insurance', codes: '' }, { name: 'Con Tracted', status: 'Contracted' }];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const heading = (d) => `${DOW[d.getDay()]}, ${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
const key = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
const row = (name, provider, status = 'SN Seen', note = '', time = '9:00 AM') => `<tr class="data-table__row">
  <td><span data-element="start-time">${time}</span><div data-element="intake-status-select-1"><span class="composable-select__selection">${status}</span></div></td>
  <td><a data-element="cell-name">${name}</a></td><td data-element="cell-provider-name-1">${provider}</td>
  <td><p data-element="cell-appointment-type-1">Follow-Up Visit</p></td><td data-element="cell-chief-complaint-1">${note}</td></tr>`;
const at = (title) => ({ title, clinician: CARYN });
const DATES = ['11/02/2026', '11/03/2026', '11/04/2026', '11/05/2026', '11/06/2026', '11/07/2026'];
const [D2, D3, D4, D5, D6, D7] = DATES;
const R = 'Rowan Testerly', PT = 'Pat Teeson', OT = 'Olive Teeson';
const SCHEDULE = {
  [D2]: [row(R, PT, 'SN Seen', '', '2:00 PM'), row(R, OT, 'SN Seen', '', '10:00 AM'), row('Rowena Testerly', PT), row('Max Example', PT)],
  [D3]: [row(R, PT, 'PN Pending arrival')],
  [D4]: [row(R, PT, 'CX Cancelled', 'CX>24'), row(R, OT, 'CX Cancelled', 'Therapist CX')],
  [D5]: [row(R, PT, 'PN Pending arrival'), row('Con Tracted', PT)],
  [D6]: [row(R, OT)],
  [D7]: [row(R, 'Nobody Known')],
};
const freshCalendar = () => ({
  [D2]: [at('Rowan PT Testerly'), at('Max PT Example')],           // the OT is missing
  [D3]: [at('Rowan PT Testerly'), at('Rowan OT Testerly')],        // PT booked but not marked Seen; an extra OT, one day late
  [D4]: [at('Rowan PT Testerly')],                                 // cancelled, still there
  [D5]: [at('Max PT Example')],
  [D6]: [at('Rowan OT Testerly'), at('Rowan OT Testerly')],        // one visit, two appointments
  [D7]: [at('Max PT Example')],
});

let cur, calendar, booked, opened, stays;
const page = {
  goto: async () => { cur = new Date(2026, 10, 7); }, waitForSelector: async () => true, $$: async () => [], $$eval: async () => 0, url: () => '',
  keyboard: { press: async () => {} },
  evaluate: async (fn, arg) => (arg === presets.PF.selectors.rowSelector ? { n: (SCHEDULE[key(cur)] || []).length, expected: (SCHEDULE[key(cur)] || []).length, loading: false } : undefined),
  $: async (sel) => (sel === presets.PF.nav.dateHeading ? { textContent: async () => heading(cur) } : null),
  click: async (sel) => { cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + (sel.includes('next') ? 1 : -1)); },
  content: async () => `<html><body><table><tbody>${(SCHEDULE[key(cur)] || []).join('')}</tbody></table></body></html>`,
};
const context = { pages: () => [page], newPage: async () => page, close: async () => {} };
login.loginPracticeFusion = async () => { opened += 1; return { ok: true }; };
const spReport = src('spReport');
spReport.readAttendance = async () => ({ ok: false, why: 'not in this test' });
login.loginSimplePractice = async () => ({ ok: true });
book.spNavigateToDate = async (_p, d, _s, o = {}) => { stays.push(d); return true; };
book.spReadDay = async (_p, d) => (calendar[d] ? { ok: true, titles: calendar[d].map((x) => ({ ...x })) } : { ok: false, titles: [] });
book.bookAppointment = async (_p, appt) => { booked.push(appt.patientName); return { ok: true, warnings: [] }; };

const run = async (name, opts = {}) => {
  cur = new Date(2026, 10, 7); booked = []; opened = 0; stays = [];
  const res = await sync.runFullSync({ secrets: { practiceFusion: {}, simplePractice: {} }, dates: DATES, providers: ROSTER, mainDoctors: MAINS, clientPayers: CLIENTS, singleBilling: { enabled: true, provider: CARYN, from: '' }, onStep: () => {}, findOnly: true, patient: name, ...(opts.offline ? {} : { context }), ...opts });
  return { res, rec: pc.compare(res, { patientName: name, start: D2, end: D7, at: 'now' }) };
};
const kinds = (rec, d) => rec.rows.filter((r) => r.date === d).map((r) => `${r.kind}${r.discipline ? `/${r.discipline}` : ''}`).sort().join(' ');

(async () => {
  console.log('# one client, both systems, visit by visit');
  calendar = freshCalendar();
  const days = pc.newDayCache();
  const { res, rec } = await run(R, { days });
  check('finishes, and books nothing', res.ok && !res.error && !booked.length, res.error);
  check('a booked PT and a missing OT the same day', kinds(rec, D2) === 'both/PT missing/OT', kinds(rec, D2));
  check('the matched visit shows its appointment', rec.rows.find((r) => r.date === D2 && r.kind === 'both').sp.title === 'Rowan PT Testerly' && rec.rows.find((r) => r.date === D2 && r.kind === 'both').sp.clinician === CARYN);
  check('booked but not marked Seen is pointed out', /both_unseen\/PT/.test(kinds(rec, D3)), kinds(rec, D3));
  check('an appointment with no visit → only in SimplePractice', /sp_only\/OT/.test(kinds(rec, D3)));
  check('cancelled but still on the calendar, and plainly cancelled', kinds(rec, D4) === 'cancelled/OT cancelled_sp/PT', kinds(rec, D4));
  check('neither Seen nor booked', kinds(rec, D5) === 'unseen/PT', kinds(rec, D5));
  check('one visit with two appointments → the second is extra', kinds(rec, D6) === 'both/OT sp_only/OT', kinds(rec, D6));
  check('a therapist the app doesn\'t know → check by hand, with the reason', kinds(rec, D7) === 'look' && /Doctors & Codes/.test(rec.rows.find((r) => r.date === D7).note), rec.rows.find((r) => r.date === D7));
  const miss = rec.rows.find((r) => r.kind === 'missing');
  check('missing one day, extra the next → "may be on the wrong day", on both', miss.movedTo === D3 && rec.rows.find((r) => r.movedFrom).date === D3 && /wrong day/.test(miss.note), miss);
  check('nobody else\'s visits get in', rec.rows.every((r) => (!r.pf || r.pf.patientName === R) && (!r.sp || /Rowan/.test(r.sp.title))));
  check('totals: cancelled visits aren\'t counted as visits', rec.pfVisits === 6 && rec.spVisits === 6, [rec.pfVisits, rec.spVisits]);
  check('newest first, then by time', rec.rows[0].date === D7 && rec.rows.filter((r) => r.date === D2)[0].pf.time === '10:00 AM', rec.rows.map((r) => r.date));
  check('a similar name is offered, not mixed in', pc.similarNames(days, DATES, R).join() === '' && pc.similarNames(days, DATES, 'Row Testerly').includes('Rowan Testerly') && pc.similarNames(days, DATES, 'testerly').length === 2, [pc.similarNames(days, DATES, R), pc.similarNames(days, DATES, 'testerly')]);
  check('days are read walking back from today', stays[0] === D7 && stays[stays.length - 1] === D2, stays);

  console.log('# the next name, without reading again');
  days.at = Date.now();
  check('these days are covered, others or an hour later aren\'t', pc.covers(days, DATES) && !pc.covers(days, ['11/01/2026']) && !pc.covers(days, DATES, Date.now() + pc.KEEP_MS + 1));
  const again = await run(R, { days, offline: true });
  check('same answer with no browser at all', opened === 0 && !stays.length && JSON.stringify(again.rec.rows) === JSON.stringify(rec.rows), again.res.error);
  const max = await run('Example, Max', { days, offline: true });
  check('another client, name the other way round', kinds(max.rec, D2) === 'both/PT' && kinds(max.rec, D5) === 'sp_only/PT', max.rec.counts);
  const con = await run('Con Tracted', { days, offline: true });
  check('a contracted client: not called missing', kinds(con.rec, D5) === 'contracted', con.rec.counts);
  const none = await run('Zed Nobody', { days, offline: true });
  check('a name in neither → no rows', none.res.ok && none.rec.rows.length === 0);

  console.log('# an entry that has to be opened to tell');
  calendar = freshCalendar(); calendar[D2] = [at('Rowan Testerly')];
  const d2 = pc.newDayCache();
  let read = 0; book.readEntryTherapy = async () => { read += 1; return 'pt'; };
  page.goto = async (u) => { if (u !== 'about:blank') cur = new Date(2026, 10, 7); };
  const live = await run(R, { days: d2 });
  check('opened (looked at only) → PT is booked, OT is missing', read === 1 && kinds(live.rec, D2) === 'both/PT missing/OT', kinds(live.rec, D2));
  const off = await run(R, { days: d2, offline: true });
  check('with no browser it asks for one instead of guessing', off.res.needsBrowser === true);

  console.log('# a calendar that can\'t be read');
  calendar = freshCalendar(); delete calendar[D6]; delete calendar[D5];
  const bad = await run(R, { days: pc.newDayCache() });
  check('says which days, and doesn\'t call the visit missing', bad.rec.unreadSp.slice().sort().join() === `${D5},${D6}` && kinds(bad.rec, D6) === 'look/OT', [bad.rec.unreadSp, kinds(bad.rec, D6)]);

  const gap = pc.compare({ visits: [], outcomes: [], unreadDays: [D5], calendar: [{ date: D5, entries: [{ title: 'Rowan PT Testerly', clinician: '', claimed: false }] }] }, { patientName: R, start: D2, end: D7, at: '' });
  check('Practice Fusion unread that day → not called extra', gap.rows.length === 1 && gap.rows[0].kind === 'look', gap.rows);

  console.log('# sending missing visits to Unbilled Visits');
  const sent = ub.addFound(null, [miss], 'now');
  check('it lands on the list, ready to check', sent.record.rows.length === 1 && sent.record.rows[0].status === 'missing' && sent.ids[0] === miss.id && sent.record.rows[0].patientName === R);
  check('sending it twice keeps one', ub.addFound(sent.record, [miss], 'now').record.rows.length === 1);
  calendar = freshCalendar(); calendar[D3] = [at('Rowan PT Testerly')];
  cur = new Date(2026, 10, 7); booked = []; stays = []; opened = 0;
  const add = await sync.runFullSync({ secrets: { practiceFusion: {}, simplePractice: {} }, dates: [D2], providers: ROSTER, mainDoctors: MAINS, clientPayers: CLIENTS, singleBilling: { enabled: true, provider: CARYN, from: '' }, onStep: () => {}, only: new Set(sent.ids), save: true, context });
  check('and adding it from there books that one visit', booked.join() === R && ub.applyBooking(sent.record, add, sent.ids).rows[0].status === 'added', booked);

  console.log('# which days');
  const now = new Date(2026, 11, 24);
  check('90 days is fine, and stops at today', pc.periodDates('09/26/2026', '12/31/2026', now).dates.length === 90 && pc.periodDates('09/26/2026', '12/31/2026', now).dates[89] === '12/24/2026');
  check('too long, too old, backwards, in the future → an error', [['09/10/2026', '12/24/2026'], ['06/01/2026', '06/05/2026'], ['12/05/2026', '12/01/2026'], ['12/26/2026', '12/27/2026']].every(([a, b]) => { const r = pc.periodDates(a, b, now); return !r.ok && r.error; }));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
