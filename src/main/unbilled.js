'use strict';

/*
 * Unbilled visits: visits that happened (Seen in Practice Fusion, or a late cancel
 * the office bills) with no appointment in SimplePractice. The reading, matching and
 * booking are the sync's own (sync.js, `findOnly` and `only`), so the same rules
 * decide here what is already on the calendar. This file turns a run into the list
 * on the page, which the office checks (removing or adding visits) before anything is
 * scheduled. Pure.
 */

const { PROBLEM, ledgerKey, sameClient } = require('./sync');
const { planAppointments } = require('./automation');
const { formatCodes, isNonPatient, payerStatusFor } = require('./model');

const MAX_DAYS = 31;       // per check
const READER = 3;          // lists made before this could call booked visits missing
const MAX_BACK_DAYS = 110; // the SimplePractice calendar is walked back a day at a time

const dayOf = (mdy) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(mdy || ''); return m ? new Date(+m[3], +m[1] - 1, +m[2]) : null; };

/** The days to check: none in the future, and only as far back as can be read. */
function checkDates(dates, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const past = (dates || []).filter((d) => dayOf(d) && dayOf(d) <= today);
  if (!past.length) return { ok: false, error: 'Pick days up to today. A visit has to have happened before it can be unbilled.' };
  if (past.length > MAX_DAYS) return { ok: false, error: `Pick up to ${MAX_DAYS} days at a time.` };
  if ((today - dayOf(past[0])) / 86400000 > MAX_BACK_DAYS) return { ok: false, error: `Pick days within the last ${MAX_BACK_DAYS} days.` };
  return { ok: true, dates: past };
}

const visitRow = (o) => ({
  id: o.bookKey || '', date: o.date, time: o.time || '', patientName: o.patientName,
  therapist: o.therapist, discipline: o.discipline, what: o.what || '', lateCancel: !!o.lateCancel,
});

/** A find-only run → { rows: missing visits, look: couldn't be decided, notSeen: on Practice
 *  Fusion but not marked Seen, counts, … }. From the last list (`prev`) and `removed`: a visit
 *  the office took off stays off, and one it added by hand stays until it's in SimplePractice. */
function summarize(res, { start, end, at }, { prev = null, removed = [] } = {}) {
  const happened = (res.outcomes || []).filter((o) => o.billable);
  const byDay = (a, b) => dayOf(a.date) - dayOf(b.date) || a.patientName.localeCompare(b.patientName);
  const off = new Set(removed);
  const asRow = (o) => ({ ...visitRow(o), status: off.has(o.bookKey) ? 'removed' : 'missing', note: (o.warnings || []).join(' · '), ...(o.doubt ? { doubt: true } : {}) });
  const rows = happened.filter((o) => o.status === 'unbilled').map(asRow);
  const seenNow = [...(res.outcomes || [])].filter((o) => o.billable || o.status === 'already');
  const kept = ((prev && prev.rows) || []).filter((r) => r.manual && (r.status === 'missing' || r.status === 'failed') && !seenNow.some((o) => sameVisit(o, r)));
  // Most of a full day missing is more often a calendar that didn't show everything
  // than a day nobody booked: those aren't ticked until the office has looked.
  const days = [...new Set(happened.map((o) => o.date))].map((date) => ({ date, visits: happened.filter((o) => o.date === date).length, missing: rows.filter((r) => r.date === date && r.status === 'missing').length, sp: (res.dayCounts || {})[date] }));
  return {
    at, start, end, reader: READER, days, noColumns: !!res.noColumns, fromReport: !!res.fromReport,
    doubtDays: days.filter((d) => d.missing >= 5 && d.missing > d.visits / 2).map((d) => d.date),
    rows: [...rows, ...kept].sort(byDay),
    look: happened.filter((o) => PROBLEM.has(o.status)).sort(byDay).map((o) => ({ ...visitRow(o), reason: o.reason })),
    checked: happened.length,
    billed: happened.filter((o) => o.status === 'already').length,
    notSeen: (res.outcomes || []).filter((o) => o.status === 'not_seen' && !kept.some((r) => sameVisit(o, r))).sort(byDay).map(asRow).map((r) => ({ ...r, status: 'missing' })),
    unreadDays: res.unreadDays || [],
    emptyDays: res.emptyDays || [],
  };
}

const sameVisit = (a, b) => a.date === b.date && a.therapist === b.therapist && sameClient(a.patientName, b.patientName);

/** Take visits off the list, or put them back. */
const setRemoved = (record, ids, removed) => ({ ...record, rows: record.rows.map((r) => (!ids.includes(r.id) ? r : removed && r.status !== 'added' && r.status !== 'already' && r.status !== 'skipped' ? { ...r, status: 'removed' } : !removed && r.status === 'removed' ? { ...r, status: 'missing' } : r)) });

/** Put a visit that isn't marked Seen on the list: the office says it happened. */
function confirmVisit(record, id) {
  const v = (record.notSeen || []).find((r) => r.id === id);
  if (!v) return { ok: false, error: 'That visit isn\'t there any more. Run the check again.' };
  return { ok: true, id, record: { ...record, notSeen: record.notSeen.filter((r) => r !== v), rows: sorted([...record.rows, { ...v, note: ['Not marked Seen in Practice Fusion', v.note].filter(Boolean).join(' · ') }]) } };
}
const sorted = (rows) => rows.slice().sort((a, b) => dayOf(a.date) - dayOf(b.date) || a.patientName.localeCompare(b.patientName));

/** Put missing visits found on Patient Check on the list. One already there isn't repeated. */
function addFound(record, found, at) {
  const dates = found.map((r) => r.date).sort((a, b) => dayOf(a) - dayOf(b));
  const base = record || { reader: READER, at, start: dates[0], end: dates[dates.length - 1], rows: [], look: [], notSeen: [], checked: 0, billed: 0, unreadDays: [], emptyDays: [] };
  const rows = base.rows.slice();
  const ids = [];
  for (const f of found) {
    const row = { id: f.id, date: f.date, time: f.pf.time || '', patientName: f.pf.patientName, therapist: f.pf.therapist, discipline: f.discipline, what: f.what, lateCancel: f.lateCancel, status: 'missing', note: f.note || '' };
    const i = rows.findIndex((r) => r.id === f.id || (r.manual && r.status !== 'added' && sameVisit(r, row)));
    if (i === -1) { rows.push(row); ids.push(row.id); continue; }
    // Its calendar has just been read again and it isn't there: open it for adding again.
    rows[i] = { ...rows[i], status: 'missing' };
    ids.push(rows[i].id);
  }
  return { ids, record: { ...base, rows: sorted(rows) } };
}

/** Add a visit by hand: { patientName, therapist, date }. It's planned like any other, so
 *  the page shows the codes it would get. */
function addVisit(record, { patientName, therapist, date }, { providers, mainDoctors, clientPayers = [], singleBilling = null, at = '', now = new Date() }) {
  const no = (error) => ({ ok: false, error });
  const name = String(patientName || '').trim().replace(/\s+/g, ' ');
  if (name.split(' ').length < 2) return no('Enter the client\'s first and last name.');
  if (isNonPatient(name)) return no('That\'s an agency, not a client.');
  if (payerStatusFor(name, clientPayers) === 'contracted') return no(`${name} is contracted, so their visits aren't added to SimplePractice.`);
  if (!(providers || []).some((p) => p.name === therapist)) return no('Pick the therapist.');
  const d = checkDates([date], now);
  if (!d.ok) return no(d.error);
  const base = record || { reader: READER, at, start: date, end: date, rows: [], look: [], notSeen: [], checked: 0, billed: 0, unreadDays: [], emptyDays: [] };
  const visit = { patientName: name, therapist, date };
  const there = base.rows.find((r) => sameVisit(r, visit));
  if (there && there.status === 'removed') return { ok: true, id: there.id, record: setRemoved(base, [there.id], false) };
  if (there) return no(there.status === 'added' || there.status === 'already' ? 'That visit is already in SimplePractice.' : 'That visit is already on the list.');
  const waiting = (base.notSeen || []).find((r) => sameVisit(r, visit));
  if (waiting) return confirmVisit(base, waiting.id);
  const [plan] = planAppointments([{ patientName: name, doctorName: therapist, date }], providers, mainDoctors, [], clientPayers, singleBilling);
  if (!plan || !plan.matched) return no('Pick the therapist.');
  const row = {
    id: `hand|${ledgerKey({ ...plan, date }, 1)}`, date, time: '', patientName: name, therapist: plan.therapist, discipline: plan.discipline || '',
    what: plan.selfPay ? `Private pay${plan.privateService ? `: ${plan.privateService}` : ''}` : formatCodes(plan.services || []),
    lateCancel: false, status: 'missing', manual: true,
    note: ['Added by hand', ...(plan.warnings || []), plan.newClient && 'Not on the Clients list yet, so it would get the therapist\'s standard codes'].filter(Boolean).join(' · '),
  };
  return { ok: true, id: row.id, record: { ...base, rows: sorted([...base.rows, row]) } };
}

/** Only what happened to the visits that were picked. */
const pickedOutcomes = (res, ids) => { const want = new Set(ids); return ((res && res.outcomes) || []).filter((o) => o.bookKey && want.has(o.bookKey)); };

/** Put a booking run's results on the list. A visit the run never got to stays missing. */
function applyBooking(record, res, ids) {
  const want = new Set(ids);
  const got = new Map(pickedOutcomes(res, ids).map((o) => [o.bookKey, o]));
  const rows = record.rows.map((r) => {
    if (!want.has(r.id)) return r;
    const o = got.get(r.id);
    if (!o) return { ...r, status: 'missing', note: 'Not added: the run didn\'t get to this visit. Try it again.' };
    if (o.status === 'booked') return { ...r, status: 'added', note: (o.warnings || []).join(' · ') };
    if (o.status === 'already') return { ...r, status: 'already', note: 'It was already in SimplePractice, so it wasn\'t added again.' };
    if (o.status === 'possible_duplicate') return { ...r, status: 'skipped', note: o.reason };
    return { ...r, status: 'failed', note: o.reason || 'It couldn\'t be added.' };
  });
  return { ...record, rows };
}

module.exports = { addFound, setRemoved, confirmVisit, addVisit, MAX_DAYS, MAX_BACK_DAYS, checkDates, summarize, applyBooking, pickedOutcomes };
