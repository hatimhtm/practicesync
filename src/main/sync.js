'use strict';

/*
 * The full sync orchestrator: Practice Fusion (read) → SimplePractice (book).
 *
 *   1. Log in to Practice Fusion (pausing for the phone code if asked).
 *   2. For each date in the range, navigate the Schedule there and read every
 *      appointment, planning each against the roster (main doctor + codes).
 *   3. Log in to SimplePractice.
 *   4. For each date, read the clients already on that day's calendar (de-dup),
 *      then book only the MISSING ones — the number booked for a patient equals
 *      the number Practice Fusion shows for them that day (so two real visits
 *      both get booked, but a re-run never duplicates).
 *
 * `save:false` fills the form without saving (a safe dry run). Everything is
 * driven with the visible cursor + HUD.
 */

const { JSDOM } = require('jsdom');
const presets = require('./presets');
const liveEngine = require('./liveEngine');
const login = require('./login');
const book = require('./book');
const spReport = require('./spReport');
const { extractVisits } = require('./extract');
const { planAppointments } = require('./automation');
const { isNonPatient, sameName, payerStatusFor, normalizeName, singleBillingOn, formatCodes, matchProvider, DEMO_MAIN_DOCTORS } = require('./model');
const { encounterState, isSeen } = require('./notesFollowUp');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (onStep, m) => { try { if (typeof onStep === 'function') onStep(m); } catch {} };

function parseHeadingDay(s) { const d = new Date(String(s || '').replace(/^[A-Za-z]+,\s*/, '')); return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function parseTargetDay(s) {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); if (m) return new Date(+m[3], +m[1] - 1, +m[2]);
  const d = new Date(s); return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
const fmtMDY = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;

/** Expand a start (+optional end) into a list of MM/DD/YYYY day strings. */
function expandDates(start, end) {
  const s = parseTargetDay(start); if (!s) return [];
  const e = end ? parseTargetDay(end) : s;
  if (!e || e < s) return [fmtMDY(s)];
  const out = []; const d = new Date(s);
  while (d <= e && out.length < 60) { out.push(fmtMDY(new Date(d))); d.setDate(d.getDate() + 1); }
  return out;
}

/**
 * A staggered start time so a day's appointments don't all stack on the same slot.
 * Spread evenly across 9:00 AM–5:00 PM, ~1 hour apart, compressed if there are many.
 * Returns "9:00 AM", "10:00 AM", … (the format SimplePractice's time box accepts).
 */
function staggeredTime(index, total) {
  const startMin = 9 * 60;   // 9:00 AM
  const endMin = 17 * 60;    // 5:00 PM
  const step = total > 1 ? Math.min(60, Math.floor((endMin - startMin) / (total - 1))) : 0;
  const mins = Math.min(endMin, startMin + index * step);
  const h = Math.floor(mins / 60), m = mins % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = ((h + 11) % 12) + 1;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

/** Order a day's visits: each patient's 1st session, then 2nd sessions, then 3rd. */
function spreadSessions(group) {
  const seen = {};
  const rounds = [];
  for (const appt of group) {
    const k = normalizeName(appt.patientName).split(' ').filter(Boolean).sort().join(' ');
    const n = seen[k] = (seen[k] || 0) + 1;
    (rounds[n - 1] = rounds[n - 1] || []).push(appt);
  }
  return rounds.flat();
}

/* --------------------------- outcomes per visit --------------------------- */
// Every Practice Fusion visit ends up with an outcome, so nothing can go missing
// silently: booked, already there, skipped by a rule, or NOT booked with the
// reason and the therapist (several therapists can see one patient on one day).

/** Why a therapist on Practice Fusion couldn't be matched, in the office's words. */
function unmatchedReason(appt) {
  const who = appt.doctorName ? `“${appt.doctorName}”` : 'the therapist';
  const r = String(appt.reason || '');
  if (/no doctor name/.test(r)) return 'Practice Fusion shows no therapist for this visit';
  if (/ambiguous/.test(r)) return `${who} could be more than one therapist on Doctors & Codes — give them their full name there`;
  if (/not found in Practice Fusion|no visits/.test(r)) return r;
  return `${who} isn't on Doctors & Codes — add them under their billing provider`;
}

/** A visit's outcome line: { date, patientName, therapist, discipline, status, reason, warnings } */
function outcome(appt, status, reason = '', warnings = []) {
  return {
    date: appt.date || '', patientName: appt.patientName || '', patientId: appt.patientId || '',
    therapist: appt.therapist || appt.doctorName || '', discipline: appt.discipline || '',
    billingProvider: appt.mainDoctor || '', status, reason, warnings: warnings.filter(Boolean),
    ...(appt.visitNo == null ? {} : { visitNo: appt.visitNo }),
  };
}

const PROBLEM = new Set(['unmatched', 'client_not_found', 'clinician', 'failed', 'unverified', 'possible_duplicate', 'cancel_unclear', 'cancelled_on_calendar', 'record', 'service', 'codes']);
/** Not a failure, but something for the office to do (a new client to add to the list). */
const REMINDER = new Set(['new_client']);
/** Booking results that are their own kind on the Alerts screen. */
const BOOK_REASONS = new Set(['client_not_found', 'clinician', 'record', 'service', 'codes']);

/**
 * Sort one day's planned visits by their Practice Fusion cancellation (see
 * model.cancellationOf), in the office's rule:
 *   CX>24 / Therapist CX → never added ('cancelled', kept to check the calendar)
 *   CX<24                → added like any visit, flagged as a late cancel
 *   cancelled / no-show with no term, or two terms → held for the office
 * → { keep: [...plans to book or report], cancelled: [...], outcomes: [...] }
 */
function sortCancellations(planned) {
  const keep = [], cancelled = [], outcomes = [];
  for (const p of planned) {
    const c = p.cancel || { kind: 'none' };
    if (c.kind === 'over24' || c.kind === 'therapist') {
      cancelled.push(p);
      outcomes.push(outcome(p, 'cancelled', `${c.term} in Practice Fusion — not added to SimplePractice`));
    } else if (c.kind === 'no_term' || c.kind === 'conflict') {
      outcomes.push(outcome(p, 'cancel_unclear', c.kind === 'conflict'
        ? `Practice Fusion has two cancellation terms on this visit (${c.term}), so it wasn't added. Leave just one (CX>24, CX<24 or Therapist CX) and sync again.`
        : `Practice Fusion shows "${c.status}" but none of CX>24, CX<24 or Therapist CX, so it wasn't added. Add the term to the visit in Practice Fusion; the next sync adds it if it's CX<24.`));
    } else {
      if (c.kind === 'under24') p.warnings = [...(p.warnings || []), 'Late cancel (CX<24) in Practice Fusion. Added to SimplePractice as the office asked; check it\'s billed as a late cancel.'];
      keep.push(p);
    }
  }
  return { keep, cancelled, outcomes };
}

/** One reminder per client who isn't on the Clients list yet (never for a visit that won't be added). */
function newClientReminders(plans, already = new Set()) {
  const out = [];
  for (const p of plans) {
    const k = normalizeName(p.patientName).split(' ').filter(Boolean).sort().join(' ');
    if (!p.newClient || !k || already.has(k)) continue;
    already.add(k);
    out.push(outcome({ ...p, therapist: '', discipline: '', mainDoctor: '' }, 'new_client', 'New client: not on the Clients list yet. Add them there with their payer type and their codes for each therapist, so their visits get the right codes.'));
  }
  return out;
}

/**
 * After a day is booked: a visit cancelled CX>24 / Therapist CX that is STILL on
 * the SimplePractice calendar (it was added before it was cancelled). Never
 * deleted by the app — the office removes it. `pool` holds the calendar entries
 * the day's real visits didn't account for.
 */
function cancelledStillBooked(pool, cancelled, shared = false) {
  const out = [];
  for (const p of cancelled) {
    const disc = String(p.discipline || '').toLowerCase();
    const tag = /^(pt|ot|slp)$/.test(disc) ? disc : '';
    // Under one provider: only an entry tagged for this therapy (or untagged) counts
    // there, and it may still sit under the therapist's own main doctor.
    const moved = p.rosterDoctor && p.rosterDoctor !== p.mainDoctor;
    const fits = (e) => { const t = (entryTitle(e).match(/\b(pt|ot|slp)\b/gi) || []).map((x) => x.toLowerCase()); return !t.length || !tag || t.includes(tag); };
    const found = shared
      ? [p.mainDoctor, moved && p.rosterDoctor].filter(Boolean).some((who) => {
        const i = pool.findIndex((e) => sameClient(entryTitle(e), p.patientName) && !otherColumn(e, who) && fits(e));
        if (i >= 0) pool.splice(i, 1);
        return i >= 0;
      })
      : takeExistingFrom(pool, p.patientName, tag, p.mainDoctor || '');
    if (found) {
      out.push(outcome(p, 'cancelled_on_calendar', `${(p.cancel && p.cancel.term) || 'Cancelled'} in Practice Fusion, but it's on the SimplePractice calendar (it was added before it was cancelled). Delete it in SimplePractice so it isn't billed.`));
    }
  }
  return out;
}

/**
 * One provider for everyone: PT, OT and speech all sit in the same column, so the
 * column no longer tells a client's sessions apart. Decide each of the day's
 * visits against the calendar, using the PT/OT/SLP tag in the title and, for
 * untagged titles, this app's own booking record. Returns a Map of visit →
 *   'already' — it's on the calendar (a past visit still under the therapist's
 *               own main doctor counts: it was booked before the change);
 *   { hold }  — can't tell whether it is: held, never booked twice;
 *   (absent)  — not on the calendar: book it.
 * Entries that are accounted for are removed from `pool`. `keyOf` gives a
 * visit's record key; `ledger` holds the keys this app booked.
 */
function shareOut(pool, group, keyOf = () => '', ledger = new Set(), { past = false } = {}) {
  const out = new Map();
  const tagOf = (appt) => { const d = String(appt.discipline || '').toLowerCase(); return !appt.selfPay && /^(pt|ot|slp)$/.test(d) ? d : ''; };
  // The title's tag, or the therapy read from the appointment itself (entry.therapy).
  const tagsIn = (e) => [...(entryTitle(e).match(/\b(pt|ot|slp)\b/gi) || []).map((t) => t.toLowerCase()), ...(e && e.therapy ? [e.therapy] : [])];
  // Two visits that would be booked exactly alike: which one is there can't matter.
  const booking = (a) => (a.selfPay && a.privateDefinite ? `private|${a.privateService || a.therapistService || ''}`
    : JSON.stringify([!!a.selfPay, a.discipline || '', a.privateService || a.therapistService || '', a.services || [], a.insuranceServices || []]));
  const take = (e) => pool.splice(pool.indexOf(e), 1);
  const clients = [];
  for (const a of group) {
    const c = clients.find((x) => sameClient(x[0].patientName, a.patientName));
    if (c) c.push(a); else clients.push([a]);
  }
  for (const visits of clients) {
    const entries = () => pool.filter((e) => sameClient(entryTitle(e), visits[0].patientName));
    const here = () => entries().filter((e) => !otherColumn(e, visits[0].mainDoctor || ''));
    // 1) A title tagged for this visit's discipline.
    for (const a of visits) {
      const e = tagOf(a) && here().find((x) => tagsIn(x).includes(tagOf(a)));
      if (e) { take(e); out.set(a, 'already'); }
    }
    // 2) Still under the therapist's own main doctor, from before the change.
    for (const a of visits.filter((x) => !out.has(x))) {
      const e = entries().find((x) => entryClinician(x) && otherColumn(x, a.mainDoctor || '') && a.rosterDoctor && book.namesPerson(entryClinician(x), a.rosterDoctor));
      if (e && past) { take(e); out.set(a, 'already'); }
      else if (e) out.set(a, { hold: `“${entryTitle(e)}” is already on ${entryClinician(e)}'s column that day, booked before the change to ${a.mainDoctor}. It wasn't booked again. Move that appointment to ${a.mainDoctor} in SimplePractice.` });
    }
    // An appointment read as private pay is one of the private visits.
    for (const a of visits.filter((x) => !out.has(x) && x.selfPay)) {
      const e = here().find((x) => tagsIn(x).includes('private'));
      if (e) { take(e); out.set(a, 'already'); }
    }
    // 3) Untagged titles: fine when there's one for every visit left, or when it can
    //    only be one kind of visit; else the booking record says whose they are.
    const left = visits.filter((x) => !out.has(x));
    const plain = here().filter((e) => !tagsIn(e).length);
    if (left.length && plain.length) {
      const kinds = new Set(left.map(booking));
      const recorded = left.filter((a) => ledger.has(keyOf(a)));
      const theirs = plain.length >= left.length ? left
        : recorded.length === plain.length ? recorded
        : kinds.size === 1 ? left.slice(0, plain.length) : null;
      if (theirs) theirs.forEach((a, i) => { take(plain[i]); out.set(a, 'already'); });
      else {
        for (const a of left) out.set(a, { unclear: plain.slice(), hold: `${visits[0].patientName} has ${left.length} visits that day (${left.map((x) => `${x.therapist}${x.discipline ? ` ${x.discipline}` : ''}`).join(', ')}) and SimplePractice already has ${plain.length} under ${a.mainDoctor}. The app opened it but couldn't tell which visit it is, so it booked none of them. Open it in SimplePractice, see whose it is, and book the other ${left.length - plain.length} by hand.` });
        plain.forEach(take);
      }
    }
    // 4) A private visit, and only a PT/OT/SLP-tagged entry nobody claimed.
    for (const a of visits.filter((x) => !out.has(x) && !tagOf(x))) {
      const e = here()[0];
      if (e) out.set(a, { hold: `“${entryTitle(e)}” is already on ${a.mainDoctor}'s column that day and may be this visit, so it wasn't booked. Check the calendar.` });
    }
  }
  return out;
}

/** An opened appointment the app couldn't read: its picture and page layout go to
 *  a "Hope Booking Check" folder on the Desktop, to fix the reading from. */
let bookingDebug = false;
async function bookingSnapshot(page) {
  const { setDebugDir, snapshot } = require('./notesFollowUp');
  if (!bookingDebug) { setDebugDir(require('path').join(require('os').homedir(), 'Desktop', 'Hope Booking Check')); bookingDebug = true; }
  await snapshot(page, 'booked-appointment').catch(() => {});
}

/** "Toby Fakename — Nardeen Abdelsayed (PT)" */
function visitLabel(o) {
  const who = [o.therapist, o.discipline && `(${o.discipline})`].filter(Boolean).join(' ');
  return `${o.patientName}${who ? ` — ${who}` : ''}`;
}

// The calendar may show a client as "Jane OT Doe" or "Jane Self Pay Doe"; those
// words aren't part of the name Practice Fusion shows.
function plainTitle(t) { return String(t || '').replace(/\bself[\s-]?pay\b/ig, ' '); }

/**
 * Does the day's calendar already hold this visit? Takes (removes) the matching
 * entry from `pool` — each calendar entry accounts for ONE visit. Names match in
 * any order or format; a title's PT/OT/SLP tag must fit the visit's discipline
 * ("Toby PT/OT Fakename" is one record for both PT and OT); an untagged title
 * fits any visit, as before.
 */
function takeExistingFrom(pool, name, disc, billing = '') {
  const want = String(disc || '').toLowerCase();
  const tagsOf = (n) => (entryTitle(n).match(/\b(pt|ot|slp)\b/gi) || []).map((t) => t.toLowerCase());
  const same = pool.map((n, i) => ({ n, i }))
    .filter(({ n }) => sameClient(entryTitle(n), name) && !otherColumn(n, billing));
  // An entry in this visit's own billing provider's column is the surest match.
  const pick = same.find(({ n }) => billing && entryClinician(n))
    || same.find(({ n }) => want && tagsOf(n).includes(want))
    || same.find(({ n }) => !tagsOf(n).length)
    || (!want ? same[0] : null);
  if (!pick) return false;
  pool.splice(pick.i, 1);
  return true;
}

/** A calendar entry is a title string, or { title, clinician } when its column is
 *  known. The clinician is the billing provider, so an entry in ANOTHER provider's
 *  column is a different session (Jane's OT with Heather isn't her PT with Caryn). */
const entryTitle = (e) => (e && typeof e === 'object' ? e.title : String(e || ''));
const entryClinician = (e) => (e && typeof e === 'object' ? e.clinician || '' : '');
const otherColumn = (e, billing) => { const c = entryClinician(e); return !!(c && billing && !book.namesPerson(c, billing)); };

/** Same person: the exact name in any order, or the same first and last name with
 *  a middle name/initial on one side only ("Mary E Moran" = "Mary PT/OT/SLP Moran"). */
function sameClient(title, name) {
  if (sameName(plainTitle(title), name)) return true;
  // The same name written another way: Peña/Pena, O'Brien/OBrien, Mac Donald/MacDonald.
  const x = spelled(title), y = spelled(name);
  if (x.length > 1 && y.length > 1 && (x.join('') === y.join('') || x.slice().sort().join(' ') === y.slice().sort().join(' '))) return true;
  const a = nameTokens(title), b = nameTokens(name);
  if (a.length < 2 || b.length < 2 || a.length === b.length) return false;
  return a[0] === b[0] && a[a.length - 1] === b[b.length - 1];
}

/** Name tokens without accents or apostrophes. */
const spelled = (n) => nameTokens(String(n || '').normalize('NFD').replace(/[\u0300-\u036f'’‘`]/g, ''));
/** One record for two people ("Ann Doe & Bob Doe", "Ann & Bob Doe"), one of them this client. */
function jointWith(title, name) {
  const parts = String(title || '').split(/\s*(?:&|\+|\band\b)\s*/i).filter(Boolean);
  if (parts.length < 2) return false;
  const last = nameTokens(title).pop() || '';
  return parts.some((p) => sameClient(p, name) || (nameTokens(p).length === 1 && sameClient(`${p} ${last}`, name)));
}
const sameSurname = (title, name) => { const a = spelled(title), b = spelled(name); return a.length > 1 && b.length > 1 && a[a.length - 1] === b[b.length - 1]; };

/** An entry for this client in a column that no visit of theirs today bills under. */
function strayEntry(pool, name, group) {
  const billings = group.filter((a) => sameClient(a.patientName, name)).flatMap((a) => [a.mainDoctor, a.rosterDoctor]).filter(Boolean);
  return pool.find((e) => {
    const c = entryClinician(e);
    return c && sameClient(entryTitle(e), name) && !billings.some((b) => book.namesPerson(c, b));
  }) || null;
}

/** Name tokens, lowercased, without discipline / self-pay tags. */
function nameTokens(n) {
  return normalizeName(plainTitle(n)).split(' ').filter((t) => t && !/^(pt|ot|slp)$/.test(t));
}
/**
 * A looser "same client?" for the duplicate check: same last name and first
 * names that agree on their first 3 letters or where one starts the other
 * ("Sam Placeholder" ~ "Samuel Placeholder", "Liz Testerly" is NOT "Elizabeth
 * Testerly" but "Eliza Testerly" is). Used only to HOLD a booking for review — never to book.
 */
function looseSameClient(title, name) {
  const a = nameTokens(title), b = nameTokens(name);
  if (a.length < 2 || b.length < 2) return false;
  const lastA = a[a.length - 1], lastB = b[b.length - 1];
  const surname = lastA === lastB || a.includes(lastB) || b.includes(lastA);
  if (!surname) return false;
  const fa = a[0] === lastB ? a[1] : a[0], fb = b[0] === lastA ? b[1] : b[0];
  if (!fa || !fb) return false;
  return fa.startsWith(fb) || fb.startsWith(fa) || (fa.length >= 3 && fb.length >= 3 && fa.slice(0, 3) === fb.slice(0, 3));
}
/**
 * A calendar entry that may be this visit under a different spelling. NOT one
 * that's the same exact name (that person's other session — the PT/OT/SLP check
 * already decided it isn't this visit), and NOT one tagged for another
 * discipline ("Jane PT Doe" is her PT session, not her OT one): a patient can
 * have several sessions a day, and every Practice Fusion visit is a real one.
 */
function findLooseExisting(pool, name, disc, billing = '') {
  const want = String(disc || '').toLowerCase();
  const tagsOf = (n) => (String(n).match(/\b(pt|ot|slp)\b/gi) || []).map((t) => t.toLowerCase());
  const hit = pool.find((e) => {
    const t = entryTitle(e);
    if (sameClient(t, name) || otherColumn(e, billing)) return false;
    const tags = tagsOf(t);
    if (tags.length && want && !tags.includes(want)) return false;
    return looseSameClient(t, name);
  });
  return hit ? entryTitle(hit) : '';
}

/**
 * The local booking record: every visit this Mac has saved in SimplePractice.
 * A visit already in it is never booked again, even if the calendar read misses
 * it. `n` numbers a patient's repeat visits with the same therapist on one day,
 * so a genuine second visit still gets its own entry.
 */
function ledgerKey(appt, n = 1) {
  const sortTokens = (x) => normalizeName(x).split(' ').filter(Boolean).sort().join(' ');
  return [appt.date || '', sortTokens(appt.patientName), String(appt.discipline || '').toLowerCase(), sortTokens(appt.therapist || appt.doctorName || ''), n].join('|');
}

const CALENDAR_DAYS = 110; // most days a check reads from the calendar, one by one, without the report
const BY_APP = 'this app booked it earlier';

/** Give each of a day's visits its record key (repeat visits are numbered). */
function numberVisits(group) {
  const seen = {};
  for (const a of group) { const b = ledgerKey(a, 0); seen[b] = (seen[b] || 0) + 1; a.bookKey = ledgerKey(a, seen[b]); }
}

/** Walk the Practice Fusion day arrows (visible cursor) until the heading matches. `quick`: a far
 *  day is walked to as fast as the heading follows (only where the list is checked on arrival). */
async function pfNavigateToDate(page, target, onStep, { quick = 0, crowded = null } = {}) {
  const want = parseTargetDay(target); if (!want) return false;
  const heading = async () => { const el = await page.$(presets.PF.nav.dateHeading); return el ? (await el.textContent()) || '' : ''; };
  // However far the day is: only 200 tries that bring it no closer end the walk.
  let nearest = Infinity;
  for (let stuck = 0; stuck < 200; stuck++) {
    const shown = await heading();
    const cur = parseHeadingDay(shown);
    if (!cur) { await sleep(400); continue; }
    const gap = Math.abs(Math.round((want - cur) / 86400000));
    if (gap === 0) return true;
    if (gap < nearest) { nearest = gap; stuck = 0; }
    const btn = want > cur ? presets.PF.nav.nextDay : presets.PF.nav.prevDay;
    if (quick && gap > quick) {
      for (let i = 0; i < 40 && crowded && crowded(); i++) await sleep(75);
      await page.click(btn, { timeout: 4000 }).catch(() => {});
      let moved = false;
      for (let i = 0; i < 10 && !moved; i++) { await sleep(60); moved = (await heading()) !== shown; }
      if (moved) continue;
    } else {
      liveEngine.stage(page, 'moveTo', btn).catch(() => {}); // for show: not waited for
      await page.click(btn, { timeout: 4000 }).catch(() => {});
    }
    await sleep(450); await login.dismissPopups(page);
  }
  return false;
}

/** Wait for a day's appointment rows to load (up to 15 s): until there are as many
 *  rows as the "35 Appointments" count above the schedule, or — with no count
 *  shown — until rows appear and stop changing. While a day loads Practice Fusion
 *  shows "0 Appointments" and a spinner, so an empty day is only believed once it
 *  has stayed empty, with no spinner, for about two seconds. (Stopping at the first
 *  steady count read a still-loading day as empty.) */
async function waitForDayRows(page) {
  let last = -1, steady = 0;
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    await sleep(300);
    const { n, expected, loading } = await page.evaluate((sel) => {
      const m = /(\d+)\s+Appointments?\b/i.exec(document.body ? document.body.innerText : '');
      const spinner = [...document.querySelectorAll('[class*="spinner" i], [class*="loading" i], [class*="loader" i]')].some((e) => e.offsetParent);
      return { n: document.querySelectorAll(sel).length, expected: m ? Number(m[1]) : null, loading: spinner };
    }, presets.PF.selectors.rowSelector).catch(() => ({ n: 0, expected: null, loading: true }));
    steady = n === last && !loading ? steady + 1 : 0;
    last = n;
    if (expected === 0 && n === 0 && steady >= 6) return;
    if (expected > 0 && n >= expected && steady >= 1) return;
    if (expected == null && n > 0 && steady >= 2) return;
  }
}

/**
 * Reads days from the Practice Fusion schedule in one tab, one after another, remembering the
 * day before to spot a list that hasn't changed over yet. read(date) → its rows, or null when
 * the day couldn't be opened or kept showing another day's visits.
 * `like(rows)`: does this look like that day? (known from Practice Fusion's own report): the
 * list is then waited for until it does.
 */
function pfDays(page, onStep) {
  let on = false; // on the schedule, so it can be walked on from
  let lastDate = '';
  let lastRows = ''; // the day read before
  const list = (rows) => rows.map((v) => `${v.time}|${v.patientName}|${v.doctorName}`).join('\n');
  const sig = (rows) => (rows.length > 2 ? list(rows) : '');
  // Lists still on their way: a quick walk lets them come in, so they never pile up behind it.
  let coming = null;
  const watch = () => {
    if (coming || typeof page.on !== 'function') return;
    coming = new Map();
    page.on('request', (r) => { if (/^(xhr|fetch)$/.test(r.resourceType())) coming.set(r, Date.now()); });
    for (const e of ['requestfinished', 'requestfailed']) page.on(e, (r) => coming.delete(r));
  };
  const onTheWay = () => (coming ? [...coming.values()].filter((t) => Date.now() - t < 8000).length : 0);
  const crowded = () => onTheWay() > 3;
  const open = async () => {
    await page.goto(presets.PF.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await login.dismissPopups(page);
    await liveEngine.ensureStage(page).catch(() => {});
  };
  const rowsNow = async (date) => extractVisits(new JSDOM(await page.content()).window.document, presets.PF.selectors, 300)
    .map((v) => ({ ...v, patientName: (v.patientName || '').trim(), doctorName: (v.doctorName || '').trim(), date }));
  const again = async (date) => { await sleep(1500); await waitForDayRows(page); return rowsNow(date); };
  const wrongDay = (date) => { on = false; say(onStep, `⚠︎ Practice Fusion kept showing another day's visits on ${date} — this day wasn't checked.`); return null; };
  // `like`: is this list the day that was meant? (compared with the report) `far`: a long way
  // to walk first. Both go quickly, except for the last steps.
  async function read(date, { like = null, far = false } = {}) {
    // Many past days: walk on from the last one, and never read a day that wasn't reached.
    if (like || far) watch();
    if (!on) await open();
    on = await pfNavigateToDate(page, date, onStep, { quick: like ? 1 : far ? 3 : 0, crowded });
    if (!on) { await open(); on = await pfNavigateToDate(page, date, onStep); }
    if (!on) { say(onStep, `⚠︎ Couldn't open the Practice Fusion schedule on ${date} — this day wasn't checked.`); return null; }
    await waitForDayRows(page);
    await login.dismissPopups(page);
    let rows = await rowsNow(date);
    if (like) {
      // Not what the report has: the answer for a day walked past may have come in last. So the
      // day is asked for again, coming back to it from either side: a list that stays the same
      // is its own, whatever the report says.
      let same = 0;
      for (let i = 0; i < 6 && !like(rows) && same < 2; i++) {
        if (i === 3) await open();
        else { await page.click(i % 2 ? presets.PF.nav.prevDay : presets.PF.nav.nextDay, { timeout: 4000 }).catch(() => {}); await sleep(450); }
        on = await pfNavigateToDate(page, date, onStep);
        if (!on) return wrongDay(date);
        for (let j = 0; j < 40 && (onTheWay() || j < 4); j++) await sleep(75);
        await waitForDayRows(page);
        const now = await rowsNow(date);
        same = list(now) === list(rows) ? same + 1 : 0;
        rows = now;
      }
      // (An empty one isn't believed when the report has visits.)
      if (!like(rows) && (same < 2 || !rows.length)) return wrongDay(date);
      // Too short to tell by its likeness.
      if (like(rows) && rows.length <= 2 && list(await again(date)) !== list(rows)) return wrongDay(date);
      lastRows = sig(rows); lastDate = date;
      return rows;
    }
    // The first day read, or a short one, has nothing to compare with: it must read the same twice.
    if (!lastRows || rows.length <= 2) {
      let same = false;
      for (let i = 0; i < 4 && !same; i++) {
        const next = await again(date);
        same = list(next) === list(rows);
        rows = next;
      }
    }
    // The heading changes before the list does: the same list as the day before is that day's.
    for (let i = 0; i < 4 && sig(rows) && sig(rows) === lastRows; i++) {
      if (i === 2) { await open(); if (!(await pfNavigateToDate(page, date, onStep))) break; }
      rows = await again(date);
    }
    // Weeks apart, two days can really have the same list; days in a row don't.
    const near = lastDate && Math.abs(parseTargetDay(date) - parseTargetDay(lastDate)) / 86400000 < 5;
    if (near && sig(rows) && sig(rows) === lastRows) return wrongDay(date);
    lastRows = sig(rows);
    lastDate = date;
    return rows;
  }
  return { read, at: () => lastDate };
}

/** "about 12 minutes left", once there's enough to go by. */
function timeLeft(began, done, total) {
  const left = done >= 10 ? Math.ceil(((Date.now() - began) / done) * (total - done) / 60000) : 0;
  return left ? `, about ${left} minute${left === 1 ? '' : 's'} left` : '';
}

/**
 * Read the Practice Fusion schedule for each day, for the chart review: every
 * visit with its patient, therapist and the patient's chart link (the name is a
 * link to the chart). A day whose heading can't be reached is skipped and said.
 */
async function readPfSchedule(page, dates, onStep) {
  const out = [];
  // Open the schedule ONCE and walk forward a day at a time (the dates are
  // consecutive) — reopening it from today for every day was the slow part.
  await page.goto(presets.PF.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await login.dismissPopups(page);
  for (const date of dates) {
    if (!(await pfNavigateToDate(page, date, onStep))) {
      // Lost the schedule (a popup, a reload) — reopen it once and try again.
      await page.goto(presets.PF.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await login.dismissPopups(page);
      if (!(await pfNavigateToDate(page, date, onStep))) { say(onStep, `  ⚠︎ Couldn't open the Practice Fusion schedule on ${date} — skipped.`); continue; }
    }
    await waitForDayRows(page);
    const html = await page.content();
    const doc = new JSDOM(html).window.document;
    const rows = extractVisits(doc, presets.PF.selectors, 400);
    const rowEls = [...doc.querySelectorAll(presets.PF.selectors.rowSelector)];
    const links = rowEls.map((row) => {
      const a = row.querySelector(presets.PF.selectors.patientSelector);
      return (a && (a.getAttribute('href') || '')) || '';
    });
    rows.forEach((v, i) => out.push({
      patientName: (v.patientName || '').trim(), doctorName: (v.doctorName || '').trim(), date, href: links[i] || '',
      time: v.time || '', status: v.status || '',
      // "View in encounter" / "Start Encounter" — whether the visit has a note (notes follow-up).
      encounter: rowEls[i] ? encounterState(rowEls[i].textContent) : '',
    }));
    say(onStep, `  ${date}: ${rows.length} visit${rows.length === 1 ? '' : 's'}`);
  }
  return out;
}

/**
 * @param {object} opts
 * @param {object} opts.secrets   { practiceFusion:{username,password}, simplePractice:{email,password} }
 * @param {string[]} opts.dates   MM/DD/YYYY days to sync (use expandDates for a range)
 * @param {Array}  opts.providers roster
 * @param {Array}  opts.mainDoctors
 * @param {boolean} opts.save     true = actually book; false = dry run (fill only)
 * @param {boolean} opts.findOnly  book nothing and open no form: a visit that isn't on
 *   SimplePractice is reported 'unbilled' (it happened) or 'not_seen' (not marked Seen)
 * @param {Set} opts.only   book only the visits with these keys (from a findOnly run); the
 *   whole day is still read and checked, so the duplicate rules see every visit
 * @param {Array} opts.extras   visits the office added by hand: [{ id, date, patientName,
 *   therapist }]. One that Practice Fusion does show that day IS that visit, never a second one
 * @param {string} opts.patient   only this client (findOnly): adds result.visits (their Practice
 *   Fusion visits), result.calendar (their SimplePractice appointments) and unreadCalendar
 * @param {object} opts.days      { pf: Map, sp: Map } what each day showed: filled as days are
 *   read, and used instead of reading when `offline` (no browser at all is opened)
 * @param {Map} opts.pfRows   Practice Fusion days read a moment ago (date → rows): not read again
 * @param {Set} opts.unreadPf  days Practice Fusion wouldn't open a moment ago: not tried again
 * @param {object} opts.page   the tab to work in (default: the window's first)
 * @param {function} opts.onStep
 * @param {function} opts.onMissingPatient  called with a patient name the SimplePractice
 *   search couldn't find (never called for agency/org rows — those are dropped earlier)
 */
async function runFullSync({ secrets, dates, providers, mainDoctors, selfPayClients = [], clientPayers = [], bookedVisits = [], onBooked = null, singleBilling = null, save = false, onStep, onMissingPatient, overrides = null, findOnly = false, only = null, extras = [], patient = '', days = null, offline = false, pfRows = null, unreadPf = null, attendance = null, page: tab = null, context: existing } = {}) {
  const result = { ok: true, planned: [], booked: 0, skipped: 0, failed: 0, unmatched: 0, missingPatients: [], outcomes: [], dryRun: !save, unreadDays: [], emptyDays: [], dayCounts: {}, unreadCalendar: [], visits: [], calendar: [] };
  const unbilledRun = findOnly || !!only;
  // The Unbilled visits page also needs the visit's key, its real time and whether it happened.
  const outcomeOf = (appt, ...rest) => (unbilledRun ? { ...outcome(appt, ...rest), bookKey: appt.extraId || appt.bookKey || '', time: appt.pfTime || '', billable: !!appt.billable, lateCancel: !!(appt.cancel && appt.cancel.kind === 'under24'), what: appt.selfPay ? `Private pay${appt.privateService ? `: ${appt.privateService}` : ''}` : formatCodes(appt.services || []) } : outcome(appt, ...rest));
  const own = !existing && !offline;
  let context = existing;
  if (!context && !offline) {
    const r = await liveEngine.openAutomationContext({ headless: false });
    if (r.error) return { ok: false, error: r.error.error || r.error };
    context = r.context;
  }
  const page = offline ? null : tab || context.pages()[0] || (await context.newPage());
  // Finding walks back from today, reading as it goes; booking goes forward.
  const order = findOnly ? dates.slice().reverse() : dates;
  try {
    // 1) Practice Fusion login (may pause for 2FA).
    const kept = (d) => (offline ? days.pf.get(d) : (pfRows && pfRows.get(d)) || null);
    const pf = dates.every((d) => kept(d) || (unreadPf && unreadPf.has(d))) ? { ok: true } : await login.loginPracticeFusion(page, secrets.practiceFusion, { onStep });
    if (!pf.ok) return { ok: false, error: pf.error };

    // 2) Read + plan each date.
    const all = [];
    const cancelledByDate = {};
    const remindedClients = new Set();
    const schedule = pfDays(page, onStep);
    let lost = 0; // days in a row Practice Fusion wouldn't open
    const toRead = order.filter((d) => !kept(d)).length;
    const began = Date.now();
    let readSoFar = 0;
    const seenThatDay = {}; // everyone whose visit happened, to check the calendar read against
    const happened = (v) => isSeen(v.status) && !isNonPatient(v.patientName) && payerStatusFor(v.patientName, clientPayers) !== 'contracted';
    for (const date of order) {
      const had = kept(date);
      if ((unreadPf && unreadPf.has(date)) || (!had && (offline || lost >= 3))) { result.unreadDays.push(date); continue; }
      if (!had) say(onStep, `Reading Practice Fusion for ${date}…${toRead > 14 ? ` (${readSoFar + 1} of ${toRead}${timeLeft(began, readSoFar, toRead)})` : ''}`);
      let allRows;
      if (had) allRows = had.map((v) => ({ ...v }));
      else if (unbilledRun) {
        readSoFar += 1;
        allRows = await schedule.read(date);
        if (!allRows) {
          result.unreadDays.push(date);
          if (++lost === 3) say(onStep, '⚠︎ Practice Fusion stopped opening days, so the rest of them are left for the next check.');
          continue;
        }
        lost = 0;
      } else {
        await page.goto(presets.PF.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await login.dismissPopups(page);
        await liveEngine.ensureStage(page).catch(() => {});
        await pfNavigateToDate(page, date, onStep);
        try { await page.waitForSelector(presets.PF.selectors.rowSelector, { timeout: 15000 }); } catch {}
        await sleep(1000);
        await login.dismissPopups(page);
        allRows = extractVisits(new JSDOM(await page.content()).window.document, presets.PF.selectors, 300)
          .map((v) => ({ ...v, patientName: (v.patientName || '').trim(), doctorName: (v.doctorName || '').trim(), date }));
      }
      if (!offline) seenThatDay[date] = allRows.filter(happened).map((v) => v.patientName);
      if (days && !offline) days.pf.set(date, allRows.map((v) => ({ ...v })));
      if (patient) {
        allRows = allRows.filter((v) => sameClient(v.patientName, patient));
        for (const v of allRows) v.visitNo = result.visits.push({ date, patientName: v.patientName, doctorName: v.doctorName, time: v.time || '', status: v.status || '', type: v.type || '' }) - 1;
      }
      for (const x of extras.filter((e) => e.date === date)) {
        const mate = allRows.find((v) => !v.extraId && sameClient(v.patientName, x.patientName) && ((matchProvider(v.doctorName, providers).provider || {}).name === x.therapist));
        if (mate) mate.extraId = x.id;
        else allRows.push({ patientName: x.patientName, doctorName: x.therapist, date, time: '', type: '', status: 'Seen', note: '', confirmation: '', extraId: x.id });
      }
      // Drop organization rows (e.g. "…Contract Agency") — they aren't patients and
      // have no SimplePractice client, so they must never be booked.
      const visits = allRows.filter((v) => {
        if (isNonPatient(v.patientName)) { result.skipped += 1; result.outcomes.push(outcome({ ...v, therapist: v.doctorName }, 'agency', 'not a patient (agency/contract entry)')); say(onStep, `Skip ${v.patientName} — not a patient (agency/contract entry)`); return false; }
        // Contracted clients are billed through their contract — never added to SimplePractice.
        if (payerStatusFor(v.patientName, clientPayers) === 'contracted') { result.skipped += 1; result.outcomes.push(outcome({ ...v, therapist: v.doctorName }, 'contracted', 'contracted — billed through the contract')); say(onStep, `Skip ${v.patientName} — contracted (not added to SimplePractice)`); return false; }
        return true;
      });
      const plannedAll = planAppointments(visits, providers, mainDoctors, selfPayClients, clientPayers, singleBilling);
      plannedAll.forEach((p, i) => {
        p.date = date;
        p.pfTime = visits[i].time || '';
        if (visits[i].extraId) p.extraId = visits[i].extraId;
        if (visits[i].visitNo != null) p.visitNo = visits[i].visitNo;
        p.billable = isSeen(visits[i].status) || !!(p.cancel && p.cancel.kind === 'under24');
      });
      // Cancellations first: CX>24 / Therapist CX are never added, a cancellation
      // with no term is held, CX<24 goes on like any visit.
      const sorted = sortCancellations(plannedAll);
      for (const o of sorted.outcomes) {
        result.outcomes.push(o);
        if (o.status === 'cancelled') { result.skipped += 1; say(onStep, `Skip ${o.patientName}${o.therapist ? ` (${o.therapist})` : ''} on ${date} — ${o.reason}`); }
        else { result.failed += 1; say(onStep, `Not booked: ${visitLabel(o)} on ${date} — ${o.reason}`); }
      }
      for (const p of plannedAll.filter((x) => x.extraId && !sorted.keep.includes(x))) {
        result.outcomes.push(outcomeOf(p, 'cancel_unclear', 'Practice Fusion shows this visit as cancelled that day, so it wasn\'t added. If it did happen, fix it in Practice Fusion first.'));
      }
      if (sorted.cancelled.length) cancelledByDate[date] = sorted.cancelled.filter((p) => p.matched);
      const planned = sorted.keep;
      result.outcomes.push(...newClientReminders(planned, remindedClients));
      const matched = planned.filter((p) => p.matched);
      result.unmatched += planned.length - matched.length;
      matched.forEach((p) => { all.push(p); });
      if (!had || plannedAll.length) say(onStep, `  ${date}: ${plannedAll.length} visit${plannedAll.length === 1 ? '' : 's'} read${sorted.outcomes.length ? ` (${sorted.outcomes.length} cancelled)` : ''}, ${matched.length} matched to a therapist`);
      // Name every visit whose therapist isn't recognized — never just a count.
      for (const p of planned.filter((x) => !x.matched)) {
        p.date = date;
        const o = outcomeOf(p, 'unmatched', unmatchedReason(p));
        result.outcomes.push(o);
        say(onStep, `Not booked: ${visitLabel(o)} on ${date} — ${o.reason}`);
      }
    }
    result.planned = all;
    const hasCancelled = Object.values(cancelledByDate).some((l) => l.length);
    if (!all.length && !hasCancelled && !patient) { say(onStep, 'No matched appointments to book.'); reportProblems(result, onStep); return result; }

    // 3) SimplePractice login.
    const sp = offline ? { ok: true } : await login.loginSimplePractice(page, secrets.simplePractice, { onStep });
    if (!sp.ok) return { ok: false, error: sp.error };

    // 4) Book per date, skipping clients already on that day's calendar.
    const byDate = {};
    for (const p of all) (byDate[p.date] = byDate[p.date] || []).push(p);
    // Days with only cancelled visits are still opened, to catch one already on the calendar.
    for (const d of Object.keys(cancelledByDate)) if (cancelledByDate[d].length && !byDate[d]) byDate[d] = [];
    // One client's check looks at every day, for appointments Practice Fusion has no visit for.
    if (patient) for (const d of dates) if (!byDate[d]) byDate[d] = [];
    const ledger = new Set((bookedVisits || []).map((b) => (typeof b === 'string' ? b : b && b.key)).filter(Boolean));
    // Every appointment of the period from one report, instead of the calendar day by day.
    // It only has appointments whose time has passed, so today and later need the calendar.
    let report = null;
    const isPast = (d) => parseTargetDay(d) < new Date().setHours(0, 0, 0, 0);
    const wanted = offline ? [] : dates.filter((d) => byDate[d] && isPast(d));
    if (!offline && !wanted.length) result.fromReport = true; // nothing for it to say
    if (wanted.length) {
      if (!attendance) say(onStep, `Reading SimplePractice's Attendance report, ${wanted.length} day${wanted.length === 1 ? '' : 's'} at once…`);
      const { byDate: listed, count, why } = attendance || (await spReport.readPeriod(page, wanted, { onStep: (t) => say(onStep, t) }));
      if (listed.size) report = listed;
      const without = wanted.filter((d) => !report || !report.has(d));
      result.fromReport = !without.length;
      if (report) say(onStep, `SimplePractice has ${count} appointment${count === 1 ? '' : 's'} in ${without.length ? 'the days the report could be read for' : 'this period'}.`);
      if (without.length > CALENDAR_DAYS && findOnly) return { ...result, ok: false, error: `SimplePractice's Attendance report couldn't be read (${why}), and this many days need it. Press Check visits again: what was read in Practice Fusion is kept for an hour.` };
      if (without.length) say(onStep, `Couldn't use the report${report ? ` for ${without.length} day${without.length === 1 ? '' : 's'}` : ''} (${why}) — reading the calendar day by day instead, which takes longer.`);
    }
    // Before booking, a quick look at the calendar too, all the days in one walk: something
    // added a minute ago may not be in the report. It can only add to what the report has.
    if (report && !findOnly) {
      let on = false;
      for (const d of wanted.filter((x) => report.has(x)).reverse()) {
        on = await book.spNavigateToDate(page, d, null, { stay: on });
        const seen = on ? await book.spReadDay(page, d, { quick: true }) : { ok: false };
        if (seen.ok) report.set(d, spReport.mergeTitles(report.get(d), seen.titles));
      }
      say(onStep, 'Checked the calendar for anything added since. Now booking what\'s missing.');
    }
    let openedOne = false; // an appointment was opened: the next day starts from a fresh calendar
    for (const date of order.filter((d) => byDate[d])) {
      // Never book a day we couldn't check: if the calendar won't open on this
      // date, or its appointments can't be read, book NOTHING for the day — an
      // unread calendar looks empty, and that is how a visit gets billed twice.
      const readDay = async (stay, away = false) => ((await book.spNavigateToDate(page, date, onStep, { stay, away })) ? { onDay: true, ...(await book.spReadDay(page, date)) } : { onDay: false, ok: false, titles: [] });
      if (unbilledRun) numberVisits(byDate[date]);
      const listed = report && report.get(date);
      let day = listed ? { onDay: true, ok: true, titles: listed } : offline ? (days.sp.has(date) ? { onDay: true, ok: true, titles: days.sp.get(date).titles.map((t) => ({ ...t })), columns: days.sp.get(date).columns } : { onDay: true, ok: false, titles: [] }) : await readDay(findOnly && !openedOne);
      openedOne = false;
      // A visit is only missing if the calendar says so TWICE: one read can catch a day
      // that's still loading. Two reads in a row must agree, or the day isn't known.
      const expected = [...(seenThatDay[date] || []), ...byDate[date].map((a) => a.patientName)];
      if (!offline && !listed && day.ok && expected.some((n) => !day.titles.some((t) => sameClient(t.title, n)))) {
        say(onStep, `Some visits on ${date} aren't on the calendar — reading that day once more to be sure…`);
        const sig = (d) => (d.ok ? d.titles.map((t) => `${t.title}@${t.clinician}`).sort().join('\n') : null);
        let agreed = false;
        for (let i = 0; i < 2 && !agreed; i++) {
          const again = await readDay(true, true); // off the day and back: never the whole walk again
          agreed = again.ok && sig(again) === sig(day);
          day = again;
        }
        if (!agreed) day = { ...day, ok: false };
      }
      if (offline) { if (day.ok && !day.titles.length && byDate[date].length && (days.sp.get(date).empty ?? days.pf.get(date).some(happened))) result.emptyDays.push(date); }
      else if (unbilledRun && day.ok && !day.titles.length && byDate[date].some((a) => a.billable || (only && only.has(a.bookKey)))) result.emptyDays.push(date);
      if (day.ok) result.dayCounts[date] = day.titles.length;
      const onDay = day.onDay;
      if (days && !offline && day.ok) days.sp.set(date, { report: !!listed, columns: day.columns, titles: day.titles.map((t) => ({ ...t })), empty: !day.titles.length && (seenThatDay[date] || []).length > 0 });
      if (patient && !day.ok) result.unreadCalendar.push(date);
      if (!day.ok) {
        const why = onDay ? `couldn't read the SimplePractice calendar for this day${day.why ? ` (${day.why})` : ''}` : 'couldn\'t open the SimplePractice calendar on this day';
        say(onStep, `⚠︎ ${date}: ${why} — not booking this day, so nothing is booked twice.`);
        for (const appt of byDate[date]) {
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'unverified', `${why}, so it wasn't booked (to avoid a double booking). Run the sync again, or check the calendar and book by hand.`));
        }
        continue;
      }
      // Only a column headed by one of the billing providers counts as "whose column"
      // (a Week view's columns are headed by dates, not people).
      // Shared column: the one-provider rule, or therapists moved to another main doctor.
      const moved = [...byDate[date], ...(cancelledByDate[date] || [])].some((a) => a.rosterDoctor && a.rosterDoctor !== a.mainDoctor);
      const shared = moved || singleBillingOn(date, singleBilling);
      const isBilling = (c) => (mainDoctors || []).some((m) => book.namesPerson(c, m.name || m)) || (shared && [...DEMO_MAIN_DOCTORS.map((m) => m.name), singleBilling && singleBilling.provider].some((n) => n && book.namesPerson(c, n)));
      const existingClients = day.titles.map((t, index) => ({ index, title: t.title, clinician: isBilling(t.clinician) ? t.clinician : '', ...(t.therapy ? { therapy: t.therapy } : {}) }));
      const ledgerToday = (key) => ledger.has(key) && !existingClients.length;
      if (!patient || byDate[date].length) say(onStep, `SimplePractice already has ${existingClients.length} appointment${existingClients.length === 1 ? '' : 's'} on ${date} — checking each visit against them.`);
      // A mutable pool of the names already on today's calendar: each entry can
      // only account for ONE of this patient's visits, and is matched word-order/
      // format independent (sameName — "Doe, Jane" on the calendar still matches
      // a "Jane Doe" visit from Practice Fusion) so a formatting difference never
      // causes the same visit to be re-booked as a duplicate.
      // When the calendar title carries a discipline ("Jane OT Doe"), an OT entry
      // only accounts for the OT visit — never for the same patient's PT visit, or
      // the PT gets skipped as "already booked" while the OT is booked twice.
      const existingPool = existingClients.slice();
      const takeExisting = (name, disc, billing) => takeExistingFrom(existingPool, name, disc, billing);
      const group = byDate[date];
      // Give each of the day's appointments its own time across 9am–5pm, so they
      // don't all land on the same slot (the same-time stacking the user saw).
      // A patient's 2nd/3rd session that day goes after everyone's 1st, so the same
      // patient's sessions are hours apart instead of back-to-back 10 minutes apart.
      group.splice(0, group.length, ...spreadSessions(group));
      // Visits that happened are matched to the calendar before any that weren't marked Seen.
      if (unbilledRun) group.sort((x, y) => Number(y.billable) - Number(x.billable));
      group.forEach((appt, i) => { appt.time = staggeredTime(i, group.length); });

      // Everyone under one provider: settle the whole day against the calendar first.
      numberVisits(group);
      const keys = new Map(group.map((a) => [a, a.bookKey]));
      // A client with several therapies and only some on the calendar: open what's
      // there and read which therapy it is, so the missing ones can be booked.
      if (shared) {
        const trial = shareOut(existingPool.slice(), group, (a) => keys.get(a), ledger, { past: parseTargetDay(date) < new Date().setHours(0, 0, 0, 0) });
        const unclear = new Map();
        for (const [a, v] of trial) for (const e of (v && v.unclear) || []) unclear.set(e, a.patientName);
        // Found from the report: not opened to see which therapy it is, but checked by hand.
        if ((listed && unbilledRun) || (offline && days.sp.get(date).report)) unclear.clear();
        if (unclear.size && offline) return { ...result, needsBrowser: true };
        for (const [e, name] of unclear) {
          openedOne = true;
          say(onStep, `${name} has several therapies on ${date} — opening “${entryTitle(e)}” to see which one is already booked…`);
          // A fresh calendar each time: any open appointment is left unsaved.
          await page.goto('about:blank').catch(() => {});
          const again = (await book.spNavigateToDate(page, date, onStep)) ? await book.spReadDay(page, date) : { ok: false, titles: [] };
          // From the report, the calendar's own order differs: the entry is found by its title.
          const nth = day.titles.slice(0, e.index).filter((t) => t.title === e.title).length;
          const alike = again.titles.map((t, i) => ({ t: t.title, i })).filter((x) => x.t === e.title);
          const sameList = again.ok && (listed ? alike.length === day.titles.filter((t) => t.title === e.title).length
            : again.titles.length === day.titles.length && again.titles.every((t, i) => t.title === day.titles[i].title));
          e.therapy = sameList ? await book.readEntryTherapy(page, listed ? alike[nth].i : e.index, name, date).catch(() => null) : null;
          if (e.therapy && days && !offline && days.sp.has(date)) days.sp.get(date).titles[e.index].therapy = e.therapy;
          say(onStep, e.therapy ? `  It's the ${e.therapy === 'private' ? 'private-pay' : e.therapy.toUpperCase()} visit.` : '  Couldn\'t tell which visit it is.');
          if (!e.therapy && sameList) await bookingSnapshot(page);
        }
      }
      const settled = shared ? shareOut(existingPool, group, (a) => keys.get(a), ledger, { past: parseTargetDay(date) < new Date().setHours(0, 0, 0, 0) }) : new Map();

      // Entries no visit accounts for (nor a cancelled one still on the calendar).
      let spares = null;
      if (unbilledRun) {
        spares = existingPool.slice();
        if (!shared) for (const a of group) { const d = a.selfPay ? '' : String(a.discipline || '').toLowerCase(); takeExistingFrom(spares, a.patientName, /^(pt|ot|slp)$/.test(d) ? d : '', a.mainDoctor || ''); }
        cancelledStillBooked(spares, cancelledByDate[date] || [], shared);
      }
      // The providers whose columns are on screen: someone left out of the calendar's team
      // list has appointments that can't be seen.
      const onScreen = listed ? [] : (day.columns || []).filter(isBilling);
      if (unbilledRun && !listed && !offline && day.titles.length && !onScreen.length) result.noColumns = true;

      const repeat = {};
      for (const appt of group) {
        const disc = appt.selfPay ? '' : String(appt.discipline || '').toLowerCase();
        const base = ledgerKey(appt, 0);
        repeat[base] = (repeat[base] || 0) + 1;
        const key = ledgerKey(appt, repeat[base]);
        const billing = appt.mainDoctor || '';
        const verdict = settled.get(appt);
        const picked = !only || only.has(key) || (!!appt.extraId && only.has(appt.extraId));
        // Booked by this app before: it's booked, however SimplePractice shows it now.
        if (unbilledRun && !appt.extraId && ledger.has(key)) {
          if (!picked) continue;
          result.skipped += 1; result.outcomes.push(outcomeOf(appt, 'already', verdict === 'already' ? 'already on the SimplePractice calendar' : BY_APP)); continue;
        }
        if (verdict && verdict.hold) {
          if (!picked) continue;
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'possible_duplicate', verdict.hold));
          say(onStep, `⚠︎ Holding ${appt.patientName} (${appt.therapist}) on ${date} — ${verdict.hold}`); continue;
        }
        if (shared ? verdict === 'already' : takeExisting(appt.patientName, disc === 'slp' || disc === 'ot' || disc === 'pt' ? disc : '', billing)) {
          if (!picked) continue;
          result.skipped += 1; result.outcomes.push(outcomeOf(appt, 'already', 'already on the SimplePractice calendar'));
          say(onStep, `Skip ${appt.patientName} (${appt.therapist}) on ${date} — already booked`); continue;
        }
        if (!picked) continue;
        // SimplePractice's calendar is the truth: if a visit isn't on it, it isn't
        // billed, so it's booked — even if this app booked it before (someone removed
        // it). The record only speaks up when the calendar shows NOTHING at all that
        // day though visits were booked: that looks like a calendar that didn't load.
        if (ledgerToday(key)) {
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'unverified', 'SimplePractice shows no appointments this day, but this app booked this visit earlier, so it wasn\'t booked again. If they were deleted on purpose, use "Forget earlier bookings" on the Alerts screen and sync again.'));
          say(onStep, `⚠︎ Holding ${appt.patientName} (${appt.therapist}) on ${date} — booked earlier, but the calendar shows nothing this day.`); continue;
        }
        if (ledger.has(key) && !findOnly) say(onStep, `${appt.patientName} (${appt.therapist}) was booked earlier but is no longer on the calendar — booking it again.`);
        // Same client in a column none of their visits today bill under: it may be
        // THIS visit booked under another provider — hold it rather than risk a
        // second charge. (A column one of their visits bills under is that session.)
        const stray = strayEntry(existingPool, appt.patientName, group);
        if (stray) {
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'possible_duplicate', `“${entryTitle(stray)}” is already on ${entryClinician(stray)}'s column that day, which isn't this visit's billing provider (${billing}). It may be this visit under the wrong provider, so it wasn't booked. Check the calendar: move or delete that entry, then sync again, or book it by hand.`));
          say(onStep, `⚠︎ Holding ${appt.patientName} (${appt.therapist}) on ${date} — “${entryTitle(stray)}” is on ${entryClinician(stray)}'s column.`); continue;
        }
        const similar = findLooseExisting(existingPool, appt.patientName, disc === 'slp' || disc === 'ot' || disc === 'pt' ? disc : '', shared ? '' : billing);
        if (similar) {
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'possible_duplicate', `“${similar}” is already on the calendar that day and looks like the same client, so it wasn't booked. If it's a different person, book it by hand.`));
          say(onStep, `⚠︎ Holding ${appt.patientName} (${appt.therapist}) on ${date} — “${similar}” is already on the calendar; looks like the same client.`); continue;
        }
        // Something on the calendar that day that no visit accounts for, and that may be this one:
        // saved as another therapy, or under another first name (Liz for Elizabeth). Never listed
        // as missing (a visit the office adds by hand is).
        const joint = unbilledRun && !appt.extraId && existingClients.find((e) => jointWith(entryTitle(e), appt.patientName));
        if (joint) {
          result.failed += 1;
          result.outcomes.push(outcomeOf(appt, 'possible_duplicate', `“${entryTitle(joint)}” is one appointment for both of them that day, so it wasn't booked again. If this visit needs its own appointment, add it by hand.`));
          continue;
        }
        if (spares && !appt.extraId) {
          const spare = spares.find((e) => sameClient(entryTitle(e), appt.patientName)) || spares.find((e) => sameSurname(entryTitle(e), appt.patientName));
          if (spare) {
            result.failed += 1;
            result.outcomes.push(outcomeOf(appt, 'possible_duplicate', sameClient(entryTitle(spare), appt.patientName)
              ? `“${entryTitle(spare)}” is already on the calendar that day and doesn't go with any other visit, so it may be this one saved as another therapy. It wasn't booked. Check it in SimplePractice.`
              : `“${entryTitle(spare)}” is on the calendar that day and doesn't go with any other visit. Same last name, so it may be this client under another first name. It wasn't booked. Check it in SimplePractice.`));
            continue;
          }
        }
        if (findOnly) {
          const newClient = appt.newClient ? ['Not on the Clients list yet, so it would get the therapist\'s standard codes'] : [];
          // It can be under today's provider or, from before the change, the therapist's own.
          const unseen = onScreen.length ? [...new Set([appt.mainDoctor, appt.rosterDoctor].filter(Boolean))].filter((who) => !onScreen.some((c) => book.namesPerson(c, who))) : [];
          const doubts = [
            unseen.length && `${unseen.join(' and ')} wasn't showing on the SimplePractice calendar, so it may be booked there`,
          ].filter(Boolean);
          result.outcomes.push({ ...outcomeOf(appt, appt.billable ? 'unbilled' : 'not_seen', '', [...doubts, ...(appt.warnings || []), ...newClient]), doubt: doubts.length > 0 });
          if (appt.billable) say(onStep, `Not in SimplePractice: ${appt.patientName} (${appt.therapist}) on ${date}`);
          continue;
        }
        let r;
        try { r = await book.bookAppointment(page, appt, { onStep, dryRun: !save, overrides }); }
        catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
        const warnings = [...(appt.warnings || []), ...((r && r.warnings) || [])];
        if (r.ok) {
          result.booked += 1;
          if (save) {
            ledger.add(key);
            if (typeof onBooked === 'function') { try { onBooked(key); } catch {} }
          }
          result.outcomes.push(outcomeOf(appt, save ? 'booked' : 'would-book', '', warnings));
          for (const w of warnings) say(onStep, `⚠︎ Check ${appt.patientName}: ${w}`);
        } else {
          result.failed += 1;
          const status = BOOK_REASONS.has(r.reason) ? r.reason : 'failed';
          const why = status === 'client_not_found' ? `“${appt.patientName}” wasn't found in SimplePractice's client search.${/search showed/.test(r.error || '') ? ` ${String(r.error).replace(/^.*?(SimplePractice's search showed)/, '$1')}` : ''}` : r.error;
          result.outcomes.push(outcomeOf(appt, status, why, warnings));
          say(onStep, `Could not book ${appt.patientName} (${appt.therapist}): ${r.error}`);
          if (status === 'client_not_found') {
            result.missingPatients.push(appt.patientName);
            say(onStep, `Alert: patient "${appt.patientName}" not found in SimplePractice search.`);
            if (typeof onMissingPatient === 'function') { try { onMissingPatient(appt.patientName, appt.date); } catch {} }
          }
        }
      }
      // A visit cancelled CX>24 / Therapist CX that's still on the calendar (it
      // was added before the cancellation): the office deletes it.
      for (const o of cancelledStillBooked(existingPool, cancelledByDate[date] || [], shared)) {
        result.outcomes.push(o);
        say(onStep, `⚠︎ ${visitLabel(o)} on ${date} — ${o.reason}`);
      }
      if (patient) {
        const mine = existingClients.filter((e) => sameClient(e.title, patient)).map((e) => {
          const c = String(day.titles[e.index].clinician || '');
          return { title: e.title, clinician: /\d/.test(c) ? '' : c, therapy: e.therapy || '', claimed: !existingPool.includes(e) };
        });
        if (mine.length) result.calendar.push({ date, entries: mine });
      }
    }
    if (unbilledRun) return result;
    say(onStep, `Done — ${result.booked} booked, ${result.skipped} skipped (already there / not a patient), ${result.failed} failed, ${result.unmatched} unrecognized.`);
    reportProblems(result, onStep);
    return result;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), ...result };
  } finally {
    if (own) { try { await context.close(); } catch {} }
  }
}

/** End of a run: every visit that was NOT booked, and every booking to check, by name. */
function reportProblems(result, onStep) {
  const onCalendar = result.outcomes.filter((o) => o.status === 'cancelled_on_calendar');
  const problems = result.outcomes.filter((o) => PROBLEM.has(o.status) && o.status !== 'cancelled_on_calendar');
  const checks = result.outcomes.filter((o) => (o.status === 'booked' || o.status === 'would-book') && o.warnings.length);
  const newClients = result.outcomes.filter((o) => o.status === 'new_client');
  if (problems.length) {
    say(onStep, `Not booked (${problems.length}) — these need a look:`);
    for (const o of problems) say(onStep, `• ${visitLabel(o)} on ${o.date} — ${o.reason}`);
  }
  if (onCalendar.length) {
    say(onStep, `Cancelled, but on SimplePractice (${onCalendar.length}) — delete these there:`);
    for (const o of onCalendar) say(onStep, `• ${visitLabel(o)} on ${o.date} — ${o.reason}`);
  }
  if (checks.length) {
    say(onStep, `Booked, but check (${checks.length}):`);
    for (const o of checks) say(onStep, `• ${visitLabel(o)} on ${o.date} — ${o.warnings.join(' · ')}`);
  }
  if (newClients.length) {
    say(onStep, `New clients to add on the Clients screen (${newClients.length}):`);
    for (const o of newClients) say(onStep, `• ${o.patientName} (first seen ${o.date})`);
  }
}

module.exports = { sameClient, sameSurname, shareOut, runFullSync, pfDays, timeLeft, readPfSchedule, expandDates, pfNavigateToDate, waitForDayRows, PROBLEM, REMINDER, takeExistingFrom, unmatchedReason, looseSameClient, ledgerKey, findLooseExisting, spreadSessions, strayEntry, sortCancellations, newClientReminders, cancelledStillBooked };
