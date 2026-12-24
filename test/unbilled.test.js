'use strict';
/*
 * Unbilled visits: find what's missing (booking nothing), then add only the visits
 * that were picked. The real sync runs, with both websites stood in for. Fake names.
 */
const path = require('path');
const src = (f) => require(path.join(__dirname, '..', 'src', 'main', f));
const sync = src('sync'), book = src('book'), login = src('login'), presets = src('presets'), m = src('model'), ub = src('unbilled');
// Both websites are stood in for and answer at once: the pauses between steps can be short.
const realTimeout = global.setTimeout;
global.setTimeout = (f, ms, ...a) => realTimeout(f, (ms || 0) / 10, ...a);
let pass = 0, fail = 0;
const check = (name, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${name}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };

const MAINS = m.DEMO_MAIN_DOCTORS;
const CARYN = MAINS[0].name, HEATHER = MAINS[1].name;
const ROSTER = [
  m.makeProvider({ name: 'Pat Teeson', discipline: 'PT', mainDoctor: CARYN, codes: '97112 x2, 97530 x2 (59)' }),
  m.makeProvider({ name: 'Olive Teeson', discipline: 'OT', mainDoctor: HEATHER, codes: '97112 x2, 97530 x2 (59)' }),
];
const CLIENTS = ['Rowan Testerly', 'Ida Placeholder', 'Max Example', 'Pia Privata', 'Lou Latecancel', 'Una Pending', 'Eve Empty', 'Kim Unread'].map((name) => ({ name, status: 'Insurance', codes: '' }));
CLIENTS.push({ name: 'Con Tracted', status: 'Contracted' });
const ONE = { enabled: true, provider: CARYN, from: '' };

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const heading = (d) => `${DOW[d.getDay()]}, ${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
const key = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
const row = (name, provider, status = 'SN Seen', note = '') => `<tr class="data-table__row">
  <td><div data-element="intake-status-select-1"><span class="composable-select__selection">${status}</span></div></td>
  <td><a data-element="cell-name">${name}</a></td><td data-element="cell-provider-name-1">${provider}</td>
  <td><p data-element="cell-appointment-type-1">Follow-Up Visit</p></td><td data-element="cell-chief-complaint-1">${note}</td></tr>`;
const D1 = '11/04/2026', D2 = '11/05/2026', D3 = '11/06/2026';
const SCHEDULE = {
  [D1]: [
    row('Rowan Testerly', 'Pat Teeson'), row('Rowan Testerly', 'Olive Teeson'),
    row('Ida Placeholder', 'Pat Teeson'),
    row('Max Example', 'Pat Teeson'),
    row('Lou Latecancel', 'Pat Teeson', 'CX Cancelled', 'CX<24 sick'),
    row('Pia Privata', 'Pat Teeson', 'CX Cancelled', 'CX>24'),
    row('Una Pending', 'Pat Teeson', 'PN Pending arrival'),
    row('Con Tracted', 'Pat Teeson'),
    row('Kim Unread', 'Nobody Known'),
  ],
  [D2]: [row('Eve Empty', 'Pat Teeson')],
  [D3]: [row('Kim Unread', 'Pat Teeson')],
};
const freshCalendar = () => ({
  [D1]: [{ title: 'Rowan PT Testerly', clinician: CARYN }, { title: 'Ida PT Placeholder', clinician: CARYN }],
  [D2]: [],
});

let cur, calendar, booked, reads, stays;
const page = {
  goto: async () => { cur = new Date(2026, 10, 6); }, waitForSelector: async () => true, $$: async () => [], $$eval: async () => 0, url: () => '',
  keyboard: { press: async () => {} },
  evaluate: async (fn, arg) => (arg === presets.PF.selectors.rowSelector ? { n: (SCHEDULE[key(cur)] || []).length, expected: (SCHEDULE[key(cur)] || []).length, loading: false } : undefined),
  $: async (sel) => (sel === presets.PF.nav.dateHeading ? { textContent: async () => heading(cur) } : null),
  click: async (sel) => { cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + (sel.includes('next') ? 1 : -1)); },
  content: async () => `<html><body><table><tbody>${(SCHEDULE[key(cur)] || []).join('')}</tbody></table></body></html>`,
};
const context = { pages: () => [page], newPage: async () => page, close: async () => {} };
login.loginPracticeFusion = async () => ({ ok: true });
const spReport = src('spReport');
spReport.readAttendance = async () => ({ ok: false, why: 'not in this test' });
login.loginSimplePractice = async () => ({ ok: true });
book.spNavigateToDate = async (_p, _d, _s, o = {}) => { stays.push(!!o.stay); return true; };
book.spReadDay = async (_p, date) => { reads.push(date); return calendar[date] ? { ok: true, titles: calendar[date].slice() } : { ok: false, titles: [] }; };
book.bookAppointment = async (_p, appt, o) => { booked.push({ who: appt.patientName, therapist: appt.therapist, codes: m.formatCodes(appt.services), under: appt.mainDoctor, dry: o.dryRun }); return { ok: true, warnings: [] }; };

const run = async (opts) => {
  cur = new Date(2026, 10, 6); booked = []; reads = []; stays = [];
  return sync.runFullSync({ secrets: { practiceFusion: {}, simplePractice: {} }, dates: [D1], providers: ROSTER, mainDoctors: MAINS, clientPayers: CLIENTS, singleBilling: ONE, context, onStep: () => {}, ...opts });
};
const names = (rows) => rows.map((r) => `${r.patientName}/${r.discipline || '?'}`).sort().join(', ');

(async () => {
  console.log('# find: lists what is missing and books nothing');
  calendar = freshCalendar();
  let res = await run({ dates: [D1, D2, D3], findOnly: true, save: true });
  check('finishes', res.ok && !res.error, res.error);
  check('nothing is booked, even when asked to save', booked.length === 0, booked);
  const rec = ub.summarize(res, { start: D1, end: D3, at: 'now' });
  check('missing: the OT beside a booked PT, a Seen visit, a late cancel', names(rec.rows) === 'Eve Empty/PT, Lou Latecancel/PT, Max Example/PT, Rowan Testerly/OT', names(rec.rows));
  check('already booked ones are not listed', rec.billed === 2 && !/Ida/.test(names(rec.rows)), rec.billed);
  check('cancelled more than 24 h ahead, contracted → not listed', !/Pia|Con/.test(names([...rec.rows, ...rec.look])));
  check('not marked Seen → counted, not listed', names(rec.notSeen) === 'Una Pending/PT' && !/Una/.test(names(rec.rows)), rec.notSeen);
  check('unknown therapist and an unreadable calendar → to check by hand', rec.look.length === 2 && rec.look.every((r) => r.patientName === 'Kim Unread' && r.reason), rec.look);
  check('the late cancel says so', rec.rows.find((r) => /Lou/.test(r.patientName)).lateCancel === true);
  check('each row has a key, its codes and a date', rec.rows.every((r) => r.id && /97112/.test(r.what) && r.date), rec.rows);
  check('a day with nothing in SimplePractice is read twice and pointed out', reads.filter((d) => d === D2).length === 2 && rec.emptyDays.join() === D2, rec.emptyDays);
  check('days are walked on from the last one', stays[0] === true);

  console.log('# add: only the picked visits, checked again first');
  const id = (who) => rec.rows.find((r) => r.patientName.startsWith(who)).id;
  res = await run({ only: new Set([id('Rowan')]), save: true });
  check('only the picked one is booked', booked.length === 1 && booked[0].who === 'Rowan Testerly' && booked[0].therapist === 'Olive Teeson', booked);
  check('really saved, under the one provider, with its own OT codes', booked[0].dry === false && booked[0].under === CARYN && /97112/.test(booked[0].codes), booked[0]);
  check('the calendar is opened fresh when adding', stays[0] === false);
  let after = ub.applyBooking(rec, res, [id('Rowan')]);
  check('the list shows it as added, the rest still missing', after.rows.find((r) => /Rowan/.test(r.patientName)).status === 'added' && after.rows.filter((r) => r.status === 'missing').length === 3);
  check('only picked visits reach Alerts', ub.pickedOutcomes(res, [id('Rowan')]).length === 1);

  calendar[D1].push({ title: 'Max PT Example', clinician: CARYN });
  res = await run({ only: new Set([id('Max')]), save: true });
  after = ub.applyBooking(rec, res, [id('Max')]);
  check('someone added it by hand meanwhile → not booked twice', booked.length === 0 && after.rows.find((r) => /Max/.test(r.patientName)).status === 'already', booked);

  calendar = freshCalendar(); calendar[D1].push({ title: 'Maxwell Example', clinician: CARYN });
  res = await run({ only: new Set([id('Max')]), save: true });
  after = ub.applyBooking(rec, res, [id('Max')]);
  check('a similar name on the calendar → held, with the reason', booked.length === 0 && after.rows.find((r) => /Max/.test(r.patientName)).status === 'skipped' && /same client/.test(after.rows.find((r) => /Max/.test(r.patientName)).note), after.rows);

  calendar = {};
  res = await run({ only: new Set([id('Max')]), save: true });
  after = ub.applyBooking(rec, res, [id('Max')]);
  check('the calendar can\'t be read → not booked, and says why', booked.length === 0 && /couldn't read/.test(after.rows.find((r) => /Max/.test(r.patientName)).note));
  check('a run that never got there leaves it to try again', ub.applyBooking(rec, { outcomes: [] }, [id('Max')]).rows.find((r) => /Max/.test(r.patientName)).status === 'missing');

  console.log('# each visit once, across repeat runs');
  calendar = freshCalendar();
  const all = new Set(rec.rows.map((r) => r.id));
  res = await run({ dates: [D1, D2], only: all, save: true });
  check('adding all four books four', booked.length === 4, booked.map((b) => b.who));
  for (const b of booked) (calendar[b.who === 'Eve Empty' ? D2 : D1]).push({ title: b.who.replace(' ', b.therapist.startsWith('Olive') ? ' OT ' : ' PT '), clinician: CARYN });
  res = await run({ dates: [D1, D2], only: all, save: true });
  check('adding them again books none', booked.length === 0, booked);
  res = await run({ dates: [D1, D2], findOnly: true });
  check('and a new check finds nothing missing', ub.summarize(res, { start: D1, end: D2, at: '' }).rows.length === 0);

  console.log('# a booked visit must not be called missing');
  const realRead = book.spReadDay, realContent = page.content;
  const readsLike = (lists) => { let i = 0; book.spReadDay = async () => { const l = lists[Math.min(i++, lists.length - 1)]; return l ? { ok: true, titles: l.map((title) => ({ title, clinician: CARYN })) } : { ok: false, titles: [] }; }; return () => i; };
  const everyone = ['Rowan PT Testerly', 'Rowan OT Testerly', 'Ida PT Placeholder', 'Max PT Example', 'Lou PT Latecancel', 'Una PT Pending'];
  const missingOn = (r) => ub.summarize(r, { start: D1, end: D1, at: '' });
  let n = readsLike([everyone.slice(0, 2), everyone, everyone]);
  let s = missingOn(await run({ findOnly: true }));
  check('half a calendar first, all of it after → nothing missing', s.rows.length === 0 && n() === 3, [names(s.rows), n()]);
  readsLike([everyone.slice(0, 1), everyone.slice(0, 2), everyone.slice(0, 3), everyone.slice(0, 4)]);
  s = missingOn(await run({ findOnly: true }));
  check('a calendar that never reads the same twice → check by hand, not missing', s.rows.length === 0 && s.look.length > 0, names(s.rows));
  n = readsLike([everyone.slice(0, 3), everyone]);
  await run({ only: new Set([id('Max')]), save: true });
  check('adding: a booked visit the first read missed isn\'t booked twice', booked.length === 0 && n() === 3, booked);
  readsLike([['Rowan PT Testerly', 'Rowan SLP Testerly', ...everyone.slice(2)]]);
  s = missingOn(await run({ findOnly: true }));
  check('their appointment saved as another therapy → check by hand, not missing', s.rows.length === 0 && s.look.some((r) => /Rowan/.test(r.patientName) && /another therapy/.test(r.reason)), [names(s.rows), names(s.look)]);
  readsLike([['Rowan PT Testerly', ...everyone.slice(2)]]);
  s = missingOn(await run({ findOnly: true }));
  check('really missing is still listed, with what each side showed', names(s.rows) === 'Rowan Testerly/OT' && s.days[0].sp === 5 && !s.doubtDays.length, [names(s.rows), s.days]);
  for (const [title, how] of [['Elizabeth PT Testerly', 'another first name'], ['Rowan Q OT Testerly', '']]) {
    readsLike([['Rowan PT Testerly', title, ...everyone.slice(2)]]);
    s = missingOn(await run({ findOnly: true }));
    check(`“${title}” on the calendar and nobody's → the OT isn't called missing`, s.rows.length === 0 && (!how || s.look.some((r) => r.reason.includes(how))), [names(s.rows), names(s.look)]);
  }
  check('the same name spelled another way is the same client', [["Ana PT Pena", 'Ana Peña'], ['Shane OBrien', "Shane O'Brien"], ['Ana MacDonald', 'Ana Mac Donald']].every(([a, b]) => sync.sameClient(a, b)) && !sync.sameClient('Ana Pena', 'Eva Pena'));
  readsLike([['Rowan PT Testerly', ...everyone.slice(2)]]);
  s = missingOn(await run({ findOnly: true, bookedVisits: [id('Rowan')] }));
  check('booked by this app before → already booked, not listed', s.rows.length === 0 && s.billed === 5, [names(s.rows), s.billed]);
  await run({ only: new Set([id('Rowan')]), save: true, bookedVisits: [id('Rowan')] });
  check('…and never added again', booked.length === 0, booked);
  book.spReadDay = async () => ({ ok: true, columns: [CARYN], titles: ['Rowan PT Testerly', ...everyone.slice(2)].map((title) => ({ title, clinician: CARYN })) });
  s = missingOn(await run({ findOnly: true }));
  check('the therapist\'s own provider isn\'t on screen → flagged', s.rows.length === 1 && s.rows[0].doubt === true && /wasn't showing/.test(s.rows[0].note), s.rows);
  book.spReadDay = async () => ({ ok: true, columns: [MAINS[1].name], titles: ['Rowan PT Testerly', ...everyone.slice(2)].map((title) => ({ title, clinician: '' })) });
  s = missingOn(await run({ findOnly: true }));
  check('the one provider isn\'t on screen → flagged too', s.rows.length === 1 && s.rows[0].doubt === true && s.rows[0].note.includes(CARYN), s.rows);
  // From the Attendance report: the whole period at once, no calendar.
  const fromReport = (lists) => { spReport.readAttendance = async (_p, ds) => ({ ok: true, count: 9, byDate: new Map(ds.map((d) => [d, (lists[d] || []).map((title) => ({ title, clinician: CARYN }))])) }); };
  let looked = readsLike([everyone]);
  fromReport({ [D1]: ['Rowan PT Testerly', ...everyone.slice(2)], [D2]: ['Eve PT Empty'], [D3]: ['Kim PT Unread'] });
  s = missingOn(await run({ dates: [D1, D2, D3], findOnly: true }));
  check('found from the report, without opening the calendar once', names(s.rows) === 'Rowan Testerly/OT' && looked() === 0 && stays.length === 0, [names(s.rows), looked()]);
  fromReport({ [D1]: ['Rowan Testerly', ...everyone.slice(2)] });
  s = missingOn(await run({ findOnly: true }));
  check('one untagged appointment for a PT and an OT → check by hand, nothing opened', s.rows.length === 0 && s.look.filter((r) => /Rowan/.test(r.patientName)).length === 2 && looked() === 0, names(s.look));
  fromReport({ [D1]: ['Rowan PT Testerly'] });
  looked = readsLike([everyone]);
  await run({ only: new Set([id('Max')]), save: true });
  check('adding: on the calendar but not in the report yet → not booked twice', booked.length === 0 && looked() === 1, [booked, looked()]);
  fromReport({ [D1]: everyone }); readsLike([['Rowan PT Testerly']]);
  await run({ only: new Set([id('Max')]), save: true });
  check('adding: in the report but not showing on the calendar → not booked twice', booked.length === 0, booked);
  fromReport({ [D1]: ['Rowan PT Testerly'] }); readsLike([['Rowan PT Testerly']]);
  await run({ only: new Set([id('Max')]), save: true });
  check('adding: in neither → booked once', booked.length === 1, booked);
  fromReport({ [D1]: ['Rowan PT Testerly', 'Rowan OT Testerly', 'Ida Placeholder & Max Example', 'Lou PT Latecancel'] });
  s = missingOn(await run({ findOnly: true }));
  check('one appointment for two people → neither is called missing', s.rows.length === 0, names(s.rows));
  // Practice Fusion read a moment ago isn't read again, nor signed in to.
  let signedIn = 0; const signIn = login.loginPracticeFusion; login.loginPracticeFusion = async () => { signedIn += 1; return { ok: true }; };
  const kept = { pf: new Map(), sp: new Map() };
  fromReport({ [D1]: ['Rowan PT Testerly'] }); readsLike([['Rowan PT Testerly']]);
  await run({ findOnly: true, days: kept });
  signedIn = 0; const steps = [];
  await run({ only: new Set([id('Max'), id('Lou')]), save: true, pfRows: kept.pf, onStep: (t) => steps.push(t) });
  check('adding uses what the check read: no second look at Practice Fusion', booked.length === 2 && signedIn === 0 && !steps.some((t) => /Reading Practice Fusion/.test(t)), [booked.length, signedIn]);
  readsLike([null]);
  await run({ only: new Set([id('Max')]), save: true, pfRows: kept.pf });
  check('the calendar can\'t be read, the report can → still booked', booked.length === 1, booked);
  readsLike([['Maxwell PT Example']]);
  const held = ub.applyBooking(rec, await run({ only: new Set([id('Max')]), save: true, pfRows: kept.pf }), [id('Max')]);
  check('may already be there → left out, not offered again', booked.length === 0 && held.rows.find((r) => /Max/.test(r.patientName)).status === 'skipped', booked);
  // The ordinary sync reads the report too for days that have passed…
  fromReport({ [D1]: everyone }); readsLike([null]);
  await run({ save: true });
  check('ordinary sync, past day: the report says all are there → nothing booked', booked.length === 0, booked);
  // …but not for today, whose later appointments the report doesn't have yet.
  const t0 = new Date(), TODAY = key(t0); let asked = 0; spReport.readAttendance = async () => { asked += 1; return { ok: false, why: '' }; };
  SCHEDULE[TODAY] = [row('Max Example', 'Pat Teeson')]; readsLike([['Max PT Example']]);
  let r3 = await run({ dates: [TODAY], findOnly: true });
  check('today is read from the calendar', asked === 0 && r3.fromReport === true && missingOn(r3).rows.length === 0 && missingOn(r3).billed === 1, [asked, missingOn(r3)]);
  delete SCHEDULE[TODAY]; login.loginPracticeFusion = signIn;
  spReport.readAttendance = async () => ({ ok: false, why: 'not in this test' });
  const lots = { outcomes: Array.from({ length: 8 }, (_, i) => ({ billable: true, date: D1, patientName: `P${i} Example`, therapist: 'Pat Teeson', discipline: 'PT', bookKey: `k${i}`, status: i < 6 ? 'unbilled' : 'already' })), dayCounts: { [D1]: 2 } };
  check('most of a day missing → that day is doubted', missingOn(lots).doubtDays.join() === D1);
  let stale = 2; const old = [row('Ann Stale', 'Pat Teeson'), row('Bo Stale', 'Pat Teeson'), row('Cy Stale', 'Pat Teeson')].join('');
  const keep = SCHEDULE[D3], keep1 = SCHEDULE[D2]; SCHEDULE[D3] = [old];
  page.content = async () => (key(cur) === D2 && stale-- > 0 ? `<table><tbody>${old}</tbody></table>` : realContent());
  readsLike([['Ann PT Stale', 'Bo PT Stale', 'Cy PT Stale', 'Eve PT Empty']]);
  let r2 = await run({ dates: [D2, D3], findOnly: true });
  check('Practice Fusion still showing the other day\'s list → waited for', names(r2.outcomes.filter((o) => o.date === D2 && o.bookKey)) === 'Eve Empty/PT', r2.outcomes.filter((o) => o.date === D2).map((o) => o.patientName));
  stale = 1e9; r2 = await run({ dates: [D2, D3], findOnly: true });
  check('…and if it never changes, the day is "not checked"', r2.unreadDays.join() === D2 && !r2.outcomes.some((o) => o.date === D2), r2.unreadDays);
  const WEEK = '10/30/2026'; stale = 0; SCHEDULE[WEEK] = [old];
  r2 = await run({ dates: [WEEK, D3], findOnly: true });
  check('the same list a week apart is two real days', !r2.unreadDays.length && r2.outcomes.some((o) => o.date === WEEK), r2.unreadDays);
  delete SCHEDULE[WEEK];
  SCHEDULE[D3] = keep; SCHEDULE[D2] = keep1; page.content = realContent; book.spReadDay = realRead;

  console.log('# checking the list first: take off, put back, add');
  const ctx = { providers: ROSTER, mainDoctors: MAINS, clientPayers: CLIENTS, singleBilling: ONE, now: new Date(2026, 10, 10) };
  const find = (r, who) => r.rows.find((x) => x.patientName.startsWith(who));
  let list = ub.setRemoved(rec, [id('Max')], true);
  check('taken off the list', find(list, 'Max').status === 'removed' && list.rows.filter((r) => r.status === 'missing').length === 3);
  check('and put back', find(ub.setRemoved(list, [id('Max')], false), 'Max').status === 'missing');
  calendar = freshCalendar();
  res = await run({ findOnly: true });
  const again = ub.summarize(res, { start: D1, end: D1, at: '' }, { prev: list, removed: [id('Max')] });
  check('it stays off in the next check', find(again, 'Max').status === 'removed' && find(again, 'Rowan').status === 'missing');

  const una = ub.confirmVisit(rec, rec.notSeen[0].id);
  check('a visit nobody marked Seen can be put on the list', una.ok && find(una.record, 'Una').status === 'missing' && una.record.notSeen.length === 0);
  res = await run({ only: new Set([una.id]), save: true });
  check('and it is then booked', booked.length === 1 && booked[0].who === 'Una Pending', booked);

  const add = (v, r = rec) => ub.addVisit(r, { therapist: 'Olive Teeson', date: D1, ...v }, ctx);
  const hand = add({ patientName: 'Ida Placeholder' });
  check('a visit that is not in Practice Fusion can be added by hand, with its codes', hand.ok && find({ rows: hand.record.rows.filter((r) => r.manual) }, 'Ida').discipline === 'OT' && /97112/.test(hand.record.rows.find((r) => r.manual).what), hand);
  const extra = (x) => { const v = x.record.rows.find((r) => r.id === x.id); return [{ id: v.id, date: v.date, patientName: v.patientName, therapist: v.therapist }]; };
  res = await run({ only: new Set([hand.id]), extras: extra(hand), save: true });
  check('it is booked once, and only it', booked.length === 1 && booked[0].who === 'Ida Placeholder' && booked[0].therapist === 'Olive Teeson', booked);
  check('the list shows it as added', ub.applyBooking(hand.record, res, [hand.id]).rows.find((r) => r.manual).status === 'added');
  calendar[D1].push({ title: 'Ida OT Placeholder', clinician: CARYN });
  res = await run({ only: new Set([hand.id]), extras: extra(hand), save: true });
  check('added by hand but already on the calendar → not booked twice', booked.length === 0 && ub.applyBooking(hand.record, res, [hand.id]).rows.find((r) => r.manual).status === 'already', booked);
  calendar = freshCalendar();
  const mine = ub.addVisit(null, { patientName: 'Max Example', therapist: 'Pat Teeson', date: D1 }, ctx);
  res = await run({ only: new Set([mine.id]), extras: extra(mine), save: true });
  check('added by hand AND in Practice Fusion → one visit, booked once', booked.length === 1 && booked[0].who === 'Max Example', booked);
  const pia = ub.addVisit(null, { patientName: 'Pia Privata', therapist: 'Pat Teeson', date: D1 }, ctx);
  res = await run({ only: new Set([pia.id]), extras: extra(pia), save: true });
  check('added by hand but cancelled in Practice Fusion → not booked, says why', booked.length === 0 && /cancelled/.test(ub.applyBooking(pia.record, res, [pia.id]).rows[0].note));
  check('already on the list, or already in SimplePractice → refused', !add({ patientName: 'Rowan Testerly' }).ok && !ub.addVisit(ub.applyBooking(hand.record, { outcomes: [{ bookKey: hand.id, status: 'booked' }] }, [hand.id]), { patientName: 'Ida Placeholder', therapist: 'Olive Teeson', date: D1 }, ctx).ok);
  check('contracted client, unknown therapist, future day, one name → refused', [{ patientName: 'Con Tracted' }, { patientName: 'Ida Placeholder', therapist: 'Zed' }, { patientName: 'Ida Placeholder', date: '11/20/2026' }, { patientName: 'Ida' }].every((v) => { const x = add(v); return !x.ok && x.error; }));
  res = await run({ findOnly: true });
  check('a visit added by hand survives a new check', ub.summarize(res, { start: D1, end: D1, at: '' }, { prev: hand.record }).rows.some((r) => r.manual));

  console.log('# which days');
  const now = new Date(2026, 11, 24);
  check('future days are dropped', ub.checkDates(['12/23/2026', '12/24/2026', '12/25/2026'], now).dates.join() === '12/23/2026,12/24/2026');
  check('only future days → an error', !ub.checkDates(['12/25/2026'], now).ok);
  check('more than 31 days, or too far back → an error', !ub.checkDates(sync.expandDates('11/01/2026', '12/20/2026'), now).ok && !ub.checkDates(['06/01/2026'], now).ok);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
