'use strict';

/*
 * Patient Check: one client's visits over a period, Practice Fusion beside
 * SimplePractice. It is about the visits, never the money. The reading and the
 * visit-by-visit matching are the sync's own (sync.js with `findOnly` and `patient`),
 * so this page can never disagree with Unbilled Visits or with what a sync would book.
 * This file turns that run into the table on the page. Pure.
 */

const { sameClient, PROBLEM } = require('./sync');
const { normalizeName, isNonPatient } = require('./model');

const FIRST_YEAR = 2005;   // Practice Fusion's first year: anything earlier is a typing slip
const MOVED_DAYS = 3;      // a visit missing one day and extra within these days may be the same one

const dayOf = (mdy) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(mdy || ''); return m ? new Date(+m[3], +m[1] - 1, +m[2]) : null; };
const mdyOf = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
const daysApart = (a, b) => Math.round((dayOf(a) - dayOf(b)) / 86400000);

/** start/end (MM/DD/YYYY) → every day up to today, however many, or a reason why not. */
function periodDates(start, end, now = new Date()) {
  const a = dayOf(start), last = dayOf(end || start);
  if (!a || !last || last < a) return { ok: false, error: 'Pick a start date on or before the end date.' };
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (a > today) return { ok: false, error: 'Pick days up to today.' };
  const b = last > today ? today : last;
  if (a.getFullYear() < FIRST_YEAR) return { ok: false, error: 'Check the year of the start date.' };
  const dates = [];
  for (const d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) dates.push(mdyOf(d));
  return { ok: true, dates };
}

const tagsOf = (title) => (String(title || '').match(/\b(pt|ot|slp)\b/gi) || []).map((t) => t.toUpperCase());
/** Could this SimplePractice entry be a visit of this discipline? (No tag fits any.) */
const fits = (sp, disc) => { const t = [...tagsOf(sp.title), ...(/^(pt|ot|slp)$/i.test(sp.therapy || '') ? [sp.therapy.toUpperCase()] : [])]; return !t.length || !disc || t.includes(String(disc).toUpperCase()); };

// kind → what the row says; `ok` rows need nothing.
const KINDS = {
  both: { label: 'In both', ok: true },
  both_unseen: { label: 'In both, not marked Seen' },
  missing: { label: 'Not in SimplePractice' },
  sp_only: { label: 'Only in SimplePractice' },
  cancelled_sp: { label: 'Cancelled, still in SimplePractice' },
  look: { label: 'Check by hand' },
  unseen: { label: 'Not marked Seen, not in SimplePractice' },
  contracted: { label: 'Contracted, not billed there', ok: true },
  cancelled: { label: 'Cancelled', ok: true },
};

function kindOf(outcomes) {
  const has = (s) => outcomes.find((o) => o.status === s);
  let o;
  if ((o = has('cancelled_on_calendar'))) return ['cancelled_sp', o];
  if ((o = has('already'))) return [o.billable ? 'both' : 'both_unseen', o];
  if ((o = has('unbilled'))) return ['missing', o];
  if ((o = has('not_seen'))) return ['unseen', o];
  if ((o = has('contracted')) || (o = has('agency'))) return ['contracted', o];
  if ((o = outcomes.find((x) => PROBLEM.has(x.status)))) return ['look', o];
  if ((o = has('cancelled'))) return ['cancelled', o];
  return ['look', { reason: 'This visit wasn\'t compared. Run the check again.' }];
}

/** A `patient` run → { rows: [{ date, kind, pf, sp, note }], counts, … }, newest first. */
function compare(res, { patientName, start, end, at, readAt = '' }) {
  const rows = [];
  const visits = (res.visits || []).map((v, i) => {
    const [kind, o] = kindOf((res.outcomes || []).filter((x) => x.visitNo === i && x.status !== 'new_client'));
    return {
      date: v.date, kind, why: o.status || '', id: o.bookKey || '', discipline: o.discipline || '', what: o.what || '', lateCancel: !!o.lateCancel, doubt: !!o.doubt,
      pf: { patientName: v.patientName, time: v.time, therapist: o.therapist || v.doctorName, status: v.status, type: v.type },
      sp: null, note: kind === 'both' || kind === 'both_unseen' ? (/^this app booked/.test(o.reason) ? 'This app booked it earlier, but it isn\'t under this name and day in SimplePractice now.' : '') : [o.reason, ...(o.warnings || [])].filter(Boolean).join(' · '),
    };
  });
  for (const day of res.calendar || []) {
    const today = visits.filter((v) => v.date === day.date);
    const entries = day.entries.slice();
    const give = (v, pool) => { const e = pool.find((x) => fits(x, v.discipline) && tagsOf(x.title).length) || pool.find((x) => fits(x, v.discipline)) || pool[0]; if (e) { v.sp = e; entries.splice(entries.indexOf(e), 1); } };
    // The entries the matching used belong to the visits it called booked…
    for (const v of today.filter((x) => /^(both|both_unseen|cancelled_sp)$/.test(x.kind))) give(v, entries.filter((e) => e.claimed));
    // …and one it couldn't settle is shown beside the visit it may be, not as an extra.
    for (const v of today.filter((x) => x.kind === 'look')) give(v, entries.filter((e) => fits(e, v.discipline)));
    // Practice Fusion couldn't be read that day: nobody knows whether these are extra.
    if ((res.unreadDays || []).includes(day.date)) {
      for (const e of entries) rows.push({ date: day.date, kind: 'look', id: '', discipline: tagsOf(e.title)[0] || '', what: '', lateCancel: false, pf: null, sp: e, note: 'Practice Fusion couldn\'t be read that day, so this wasn\'t compared. Press Read again.' });
      continue;
    }
    for (const e of entries) rows.push({ date: day.date, kind: 'sp_only', id: '', discipline: tagsOf(e.title)[0] || '', what: '', lateCancel: false, pf: null, sp: e, note: 'SimplePractice has this appointment, but Practice Fusion shows no visit for it that day.' });
  }
  rows.push(...visits);
  // Missing on one day and extra on a day close by: probably the same visit, on the wrong date.
  const spare = rows.filter((r) => r.kind === 'sp_only');
  for (const v of rows.filter((r) => r.kind === 'missing')) {
    const near = spare.filter((s) => !s.movedFrom && Math.abs(daysApart(s.date, v.date)) <= MOVED_DAYS && fits(s.sp, v.discipline))
      .sort((a, b) => Math.abs(daysApart(a.date, v.date)) - Math.abs(daysApart(b.date, v.date)))[0];
    if (!near) continue;
    v.movedTo = near.date; near.movedFrom = v.date;
    v.note = [`It may be the ${near.date} appointment in SimplePractice, booked on the wrong day. Check before adding it.`, v.note].filter(Boolean).join(' · ');
    near.note = `It may be the ${v.date} visit in Practice Fusion, booked on the wrong day.`;
  }
  const mins = (t) => { const m = /(\d{1,2}):(\d{2})\s*([ap])/i.exec(t || ''); return m ? (Number(m[1]) % 12 + (/p/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2]) : 1e4; };
  rows.sort((a, b) => dayOf(b.date) - dayOf(a.date) || mins(a.pf && a.pf.time) - mins(b.pf && b.pf.time));
  const counts = {};
  for (const r of rows) counts[r.kind] = (counts[r.kind] || 0) + 1;
  return {
    patientName, start, end, at, readAt, rows, counts,
    pfVisits: visits.filter((v) => v.kind !== 'cancelled' && v.kind !== 'cancelled_sp').length,
    spVisits: (res.calendar || []).reduce((n, d) => n + d.entries.length, 0),
    unreadPf: res.unreadDays || [], unreadSp: res.unreadCalendar || [], emptyDays: res.emptyDays || [],
  };
}

/** Names seen in the period that aren't this client but look close: a nickname, a typo, or
 *  part of a name. `days` is the sync's day cache. */
function similarNames(days, dates, name) {
  const plain = (t) => normalizeName(String(t || '').replace(/\bself[\s-]?pay\b/ig, ' ')).split(' ').filter((x) => x && !/^(pt|ot|slp)$/.test(x));
  const want = plain(name);
  if (!want.length) return [];
  const near = (a, b) => a.startsWith(b) || b.startsWith(a) || (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4));
  const found = new Map();
  const look = (full, shown) => {
    const have = plain(full);
    if (!have.length || isNonPatient(full) || sameClient(full, name)) return;
    if (!want.every((w) => have.some((h) => near(h, w)))) return;
    const key = have.slice().sort().join(' ');
    if (!found.has(key)) found.set(key, shown);
  };
  for (const d of dates) {
    for (const v of days.pf.get(d) || []) look(v.patientName, v.patientName);
    for (const t of (days.sp.get(d) || {}).titles || []) look(t.title, plain(t.title).map((x) => x[0].toUpperCase() + x.slice(1)).join(' '));
  }
  return [...found.values()].sort().slice(0, 12);
}

/** Days already read (by this page or Unbilled Visits), so the next name needs no new
 *  reading, and a longer period only needs the days it adds. Kept in memory only, each day
 *  for an hour; what SimplePractice showed is dropped as soon as anything is booked.
 *  `report`: Practice Fusion days known from its report only, not from the schedule. */
const KEEP_MS = 60 * 60e3;
function newDayCache() { return { pf: new Map(), sp: new Map(), pfAt: new Map(), spAt: new Map(), report: new Set(), known: new Set() }; }
const recent = (at, d, now) => now - (at.get(d) || 0) < KEEP_MS;
function keptSp(days, now = Date.now()) { return new Map([...days.sp].filter(([d]) => recent(days.spAt, d, now))); }
/** The Practice Fusion days that needn't be read again. `schedule`: only those read from the
 *  schedule itself (what is booked from). */
function keptPf(days, { schedule = false, now = Date.now() } = {}) { return new Map([...days.pf].filter(([d]) => recent(days.pfAt, d, now) && !(schedule && days.report.has(d)))); }
function covers(days, dates, now = Date.now()) { const pf = keptPf(days, { now }), sp = keptSp(days, now); return dates.every((d) => pf.has(d) && sp.has(d)); }
/** Add what a run read, even one that broke off. `reused`: days it was given, not read now. */
function absorb(days, read, reused = new Map(), now = Date.now()) {
  for (const [d, v] of read.pf) if (!reused.has(d)) { days.pf.set(d, v); days.pfAt.set(d, now); if (read.report && read.report.has(d)) days.report.add(d); else days.report.delete(d); }
  for (const [d, v] of read.sp) { days.sp.set(d, v); days.spAt.set(d, now); }
  return days;
}
/** When the oldest of these days was read. */
function readAt(days, dates) { return Math.min(...dates.map((d) => Math.min(days.pfAt.get(d) || Infinity, days.spAt.get(d) || Infinity)).filter(Number.isFinite), Date.now()); }

module.exports = { KINDS, periodDates, compare, similarNames, newDayCache, covers, keptPf, keptSp, absorb, readAt, KEEP_MS };
