'use strict';

/*
 * Patient Check's reading. A few days are read one by one, like everywhere else. A longer period
 * comes from the two websites' own reports, both at the same time, a year in one go. Only the
 * days where this client's visits don't simply match are then opened in the Practice Fusion
 * schedule: the report doesn't say why a visit was cancelled, and a visit the page calls
 * missing has to be certain.
 *
 * The report is checked as it goes: the latest days, and every day opened, have to list the
 * same visits. If it leaves some out, or can't be read, every day is read from the schedule
 * instead, in several tabs. Reads only.
 */

const sync = require('./sync');
const login = require('./login');
const liveEngine = require('./liveEngine');
const pfReport = require('./pfReport');
const spReport = require('./spReport');
const { compare, newDayCache, keptPf, keptSp, absorb } = require('./patientCheck');
const { isNonPatient, normalizeName, matchProvider } = require('./model');

const FEW = 10;    // days left to read, up to which they're simply read one by one
const LATEST = 2;  // past days always read from the schedule too, to check the report against
const BUSY_DAY = 10; // visits that make a day worth comparing
const TABS = 3;    // for many days to open…
const MANY = 8;    // …more than these

const dayOf = (mdy) => new Date(+mdy.slice(6), +mdy.slice(0, 2) - 1, +mdy.slice(3, 5));
const shift = (mdy, n) => { const d = dayOf(mdy); d.setDate(d.getDate() + n); return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`; };
const isPast = (d) => dayOf(d) < new Date().setHours(0, 0, 0, 0);
const s = (n) => (n === 1 ? '' : 's');

/* ------------------------ the report and the schedule ------------------------ */

const clock = (t) => { const m = /(\d{1,2}):(\d{2})\s*([ap])/i.exec(t || ''); return m ? `${Number(m[1])}:${m[2]}${m[3].toLowerCase()}` : ''; };
const real = (rows) => rows.filter((v) => v.patientName && !isNonPatient(v.patientName));

/** How much of the two lists is the same client at the same time, 0 to 1. */
function share(schedule, report) {
  const a = real(schedule), b = real(report);
  if (!a.length || !b.length) return a.length === b.length ? 1 : 0;
  const timed = a.some((v) => clock(v.time));
  const rest = b.slice();
  let same = 0;
  for (const v of a) {
    const i = rest.findIndex((r) => (!timed || clock(r.time) === clock(v.time)) && sync.sameClient(r.patientName, v.patientName));
    if (i >= 0) { rest.splice(i, 1); same += 1; }
  }
  return same / Math.max(a.length, b.length);
}
/** Is this the schedule of that day? Mostly the same visits, and more so than the days around it. */
function alike(schedule, report, around = []) {
  const own = share(schedule, report);
  return own >= 0.6 && around.every((x) => share(schedule, x) < own);
}

/** The schedule's visits that the report doesn't have, however it spells the name. */
function leftOut(schedule, report) {
  const rest = real(report);
  const at = (r, v) => clock(r.time) && clock(r.time) === clock(v.time);
  let left = real(schedule);
  for (const same of [
    (r, v) => at(r, v) && sync.sameClient(r.patientName, v.patientName),
    (r, v) => sync.sameClient(r.patientName, v.patientName),
    (r, v) => at(r, v) && (sync.sameSurname(r.patientName, v.patientName) || normalizeName(r.doctorName) === normalizeName(v.doctorName)),
  ]) {
    left = left.filter((v) => { const i = rest.findIndex((r) => same(r, v)); if (i >= 0) rest.splice(i, 1); return i < 0; });
  }
  return left;
}

/** Days known from the report only, where the schedule may say something else for this client. */
function daysToOpen(rows, { pf, sp, report, known }) {
  const out = new Set(), asked = new Set();
  for (const r of rows) {
    if (!report.has(r.date) || r.kind === 'both' || r.kind === 'contracted') continue;
    if (r.kind === 'look') {
      // The same therapist's name on one opened day tells for all of them.
      const who = r.pf ? r.pf.therapist : '';
      if (r.why === 'unmatched') { if (known.has(who) || asked.has(who)) continue; asked.add(who); } else if (r.why !== 'cancel_unclear') continue;
    }
    out.add(r.date);
  }
  // SimplePractice has several clients on a day the report shows nobody: two such days tell.
  if (!known.has('quiet days')) for (const d of [...report].filter((x) => !pf.get(x).length && sp.has(x) && sp.get(x).titles.length >= 3).slice(0, 2)) out.add(d);
  return [...out];
}

/** Days, newest first, → one stretch for each tab. A later stretch is walked to first, so it's shorter. */
function stretches(dates, tabs) {
  const walk = 0.06; // walking past a day, against reading it
  let share = 0;
  for (let i = 0; i < tabs; i++) share += (1 - walk) ** i;
  const out = [];
  let at = 0;
  for (let i = 0; i < tabs; i++) {
    const n = i === tabs - 1 ? dates.length : Math.round((dates.length / share) * (1 - walk) ** i);
    out.push(dates.slice(at, at + n));
    at += n;
  }
  return out.filter((x) => x.length);
}

/* ---------------------------------- the run ---------------------------------- */

/**
 * @param {string} name, {string[]} dates (oldest first), {boolean} fresh (use nothing read before)
 * @param {object} cache     what earlier checks read (patientCheck.newDayCache): added to
 * @param {function} moreTabs (context, page, count, onStep) → more signed-in Practice Fusion tabs
 * @param {object} base      runFullSync's own options (logins, therapists, clients…)
 * @returns { ok, res } (res: runFullSync's result, for patientCheck.compare) | { ok: false, error }
 */
async function run({ name, dates, fresh = false, cache, moreTabs = null, onStep, ...base }) {
  const say = (t) => { try { if (typeof onStep === 'function') onStep(t); } catch {} };
  const opts = { ...base, dates, findOnly: true, save: false, patient: name };
  const stopped = (e) => (/closed|crashed/i.test(String(e)) ? 'The Chrome window was closed before it finished. Press Check visits again: what was read is kept for an hour.' : String(e || 'The check stopped.'));
  const done = (res) => (!res.ok || res.error ? { ok: false, error: stopped(res.error) } : { ok: true, res });
  const had = fresh ? new Map() : keptPf(cache);
  const hadSp = fresh ? new Map() : keptSp(cache);
  const missing = dates.filter((d) => !had.has(d));
  // What this check goes by: filled below.
  const days = { pf: new Map(dates.filter((d) => had.has(d)).map((d) => [d, had.get(d)])), sp: hadSp, report: new Set(dates.filter((d) => had.has(d) && cache.report.has(d))), known: cache.known };
  const unread = new Set();
  const match = () => sync.runFullSync({ ...opts, days, unreadPf: unread, offline: true });
  const toOpen = (res) => daysToOpen(compare(res, { patientName: name }).rows, days);

  // Everything was read before: no browser at all, unless a day has to be opened for this client.
  let res = null;
  if (!missing.length && dates.every((d) => hadSp.has(d))) {
    res = await match();
    if (res.error || (!res.needsBrowser && !toOpen(res).length)) return done(res);
  }
  // Few days left, and none known from the report only: day by day, in the run itself.
  const read = newDayCache();
  if (missing.length <= FEW && !days.report.size) {
    const r = await sync.runFullSync({ ...opts, onStep, days: read, pfRows: had });
    absorb(cache, read, had);
    return done(r);
  }

  const opened = await liveEngine.openAutomationContext({ headless: false });
  if (opened.error) return { ok: false, error: opened.error.error || opened.error };
  const { context } = opened;
  try {
    const page = context.pages()[0] || (await context.newPage());
    const pf = await login.loginPracticeFusion(page, base.secrets.practiceFusion, { onStep });
    if (!pf.ok) return { ok: false, error: pf.error };
    const schedule = sync.pfDays(page, onStep);

    const keep = (d, rows, fromReport = false) => {
      if (!rows) { days.pf.delete(d); days.report.delete(d); read.pf.delete(d); unread.add(d); return; }
      unread.delete(d);
      for (const x of [days, read]) { x.pf.set(d, rows); if (fromReport) x.report.add(d); else x.report.delete(d); }
    };
    // How the report compares with the days opened.
    const tally = { shown: 0, left: 0, mine: false };
    const unreliable = () => tally.mine || tally.left > Math.max(1, tally.shown * 0.05);
    const open = async (tab, d) => {
      const report = days.pf.get(d);
      const around = [-3, -2, -1, 1, 2, 3].map((n) => days.pf.get(shift(d, n))).filter(Boolean);
      const rows = await tab.read(d, { like: (x) => alike(x, report, around) });
      keep(d, rows);
      if (!rows) return;
      if (isPast(d)) {
        const left = leftOut(rows, report);
        tally.shown += real(rows).length; tally.left += left.length;
        tally.mine = tally.mine || left.some((v) => sync.sameClient(v.patientName, name));
        if (!report.length && days.sp.has(d) && days.sp.get(d).titles.length >= 3) days.known.add('quiet days');
      }
      // A therapist the report spells in a way the app doesn't know, and the schedule doesn't.
      const known = (n) => !!matchProvider(n, base.providers || []).provider;
      for (const v of rows) {
        const r = report.find((x) => clock(x.time) === clock(v.time) && sync.sameClient(x.patientName, v.patientName));
        if (!r || !r.doctorName || known(r.doctorName)) continue;
        if (known(v.doctorName) && sync.sameSurname(r.doctorName, v.doctorName)) {
          for (const x of days.report) for (const y of days.pf.get(x)) if (y.doctorName === r.doctorName) y.doctorName = v.doctorName;
        } else days.known.add(r.doctorName);
      }
    };
    // Days opened one after the other, or many of them in a few tabs at once.
    const openAll = async (list, worker) => {
      const tabs = [page, ...(list.length > MANY && moreTabs ? await moreTabs(context, page, TABS - 1, say) : [])];
      await Promise.all(stretches(list, tabs.length).map(async (part, i) => {
        const each = worker(i ? sync.pfDays(tabs[i], onStep) : schedule);
        for (const d of part) await each(d);
      }));
      for (const t of tabs.slice(1)) await t.close().catch(() => {});
    };
    // Every day from the schedule itself: what the app did before there was the report.
    const everyDay = async (why) => {
      const list = dates.filter((d) => (why && days.report.has(d)) || (!days.pf.has(d) && !unread.has(d))).reverse();
      if (why) say(`${why} Opening each day in Practice Fusion instead, which takes longer.`);
      const began = Date.now();
      let n = 0;
      await openAll(list, (tab) => {
        let lost = 0; // days in a row that wouldn't open
        return async (d) => {
          const rows = lost < 3 ? await tab.read(d, { far: true }) : null;
          lost = rows ? 0 : lost + 1;
          keep(d, rows);
          n += 1;
          say(`Reading Practice Fusion day by day… (${n} of ${list.length}${sync.timeLeft(began, n, list.length)})`);
        };
      });
    };

    // SimplePractice's report, in a tab of its own, while Practice Fusion is being read.
    const early = async () => {
      const tab = await context.newPage();
      const sp = await login.loginSimplePractice(tab, base.secrets.simplePractice, { onStep });
      if (!sp.ok) return { error: sp.error };
      const past = dates.filter((d) => isPast(d) && !(hadSp.has(d) && hadSp.get(d).report));
      if (!past.length) return { tab };
      say(`Reading SimplePractice's Attendance report at the same time, ${past.length} day${s(past.length)} at once…`);
      const r = await spReport.readPeriod(tab, past, { onStep: say });
      for (const [d, titles] of r.byDate) for (const x of [days.sp, read.sp]) x.set(d, { report: true, titles });
      return { tab, why: r.why };
    };
    const side = dates.every((d) => hadSp.has(d)) ? null : early().catch((e) => ({ error: (e && e.message) || String(e) }));

    // 1) Practice Fusion.
    if (missing.length > FEW) {
      say(`Reading Practice Fusion's appointment report, ${missing.length} days at once…`);
      const report = await pfReport.readAppointments(page, missing, { onStep: say });
      if (!report.ok) await everyDay(`Practice Fusion's report couldn't be read (${report.why}).`);
      else {
        for (const d of missing) keep(d, report.byDate.get(d), true);
        say(`Practice Fusion's report has ${report.count} visits in this period. Checking it against the schedule…`);
        // Today can still change, so it's always read from the schedule.
        const back = missing.slice().reverse(), past = back.filter(isPast);
        const busy = past.slice(0, 14).filter((d) => days.pf.get(d).length >= BUSY_DAY);
        const latest = [...back.filter((d) => !isPast(d)), ...(busy.length >= LATEST ? busy : past).slice(0, LATEST)];
        for (const d of latest) await open(schedule, d);
        if (latest.every((d) => unread.has(d))) return { ok: false, error: 'Practice Fusion\'s schedule didn\'t open. Press Check visits again.' };
        if (unreliable()) await everyDay('Practice Fusion\'s report leaves some visits out.');
      }
    } else if (missing.length) await everyDay('');

    // 2) SimplePractice: its report is in by now, or nearly. What it can't have (today) and an
    // appointment that has to be opened to tell are looked up in the calendar.
    const sp = side ? await side : {};
    if (sp.error) return { ok: false, error: stopped(sp.error) };
    const live = async () => {
      const listed = new Map(dates.filter((d) => days.sp.has(d) && days.sp.get(d).report).map((d) => [d, days.sp.get(d).titles.map((t) => ({ ...t }))]));
      const tab = sp.tab || (sp.tab = await context.newPage());
      const r = await sync.runFullSync({ ...opts, onStep, days: { pf: new Map(), sp: read.sp }, pfRows: days.pf, unreadPf: unread, context, page: tab, attendance: listed.size || side ? { byDate: listed, count: [...listed.values()].reduce((n, l) => n + l.length, 0), why: sp.why } : null });
      for (const [d, x] of read.sp) days.sp.set(d, x);
      return r;
    };
    if (!res || res.needsBrowser) res = side || res ? await live() : await match();
    if (res.needsBrowser) res = await live();

    // 3) The days that don't simply match, until there's none left to open.
    while (res.ok && !res.error) {
      const list = toOpen(res).sort((a, b) => dayOf(b) - dayOf(a));
      if (!list.length) break;
      await page.bringToFront().catch(() => {});
      // From the end that's nearest to the day it's on.
      const here = schedule.at() ? dayOf(schedule.at()) : new Date();
      if (Math.abs(here - dayOf(list[list.length - 1])) < Math.abs(here - dayOf(list[0]))) list.reverse();
      say(`Opening ${list.length === 1 ? 'the day' : `the ${list.length} days`} in Practice Fusion where ${name}'s visits don't simply match…`);
      let n = 0;
      await openAll(list, (tab) => async (d) => { await open(tab, d); n += 1; say(`Opened ${d} in Practice Fusion (${n} of ${list.length})`); });
      if (unreliable()) await everyDay('Practice Fusion\'s report leaves some visits out.');
      res = await match();
      if (res.needsBrowser) res = await live();
    }
    return done(res);
  } catch (e) {
    return { ok: false, error: stopped((e && e.message) || e) };
  } finally {
    absorb(cache, read);
    try { await context.close(); } catch {}
  }
}

module.exports = { run, alike, leftOut, daysToOpen, stretches };
