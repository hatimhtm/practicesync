'use strict';

/*
 * Practice Fusion's own appointment report: every visit of a period, a year in one file,
 * instead of opening the schedule day by day. Looks only: the two dates, "Run report" and
 * its menu's "Export" are all that's touched.
 *
 * It doesn't say why a visit was cancelled (CX>24, CX<24, Therapist CX), so the days that
 * need it are still opened in the schedule. That is also how the report is checked: see
 * patientRun.js. When it can't be read, the answer is "couldn't read it", never a short list.
 */

const presets = require('./presets');
const { parseCsv, periods, stillOpen } = require('./spReport');
const { dismissPopups } = require('./login');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timing = { loadMs: 30000, runMs: 20000, fileMs: 45000, step: 300, againMs: 3500 };
const YEAR = 366;      // days asked for at a time
const QUIET_DAYS = 4;  // a longer stretch with nobody, at either end, is asked for again

const dayNo = (mdy) => Math.round(Date.UTC(+mdy.slice(6), +mdy.slice(0, 2) - 1, +mdy.slice(3, 5)) / 86400000);
const fromNo = (n) => { const d = new Date(n * 86400000); return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`; };

/* ------------------------------ in the page ------------------------------ */

/** Keep the file Export makes, instead of letting Chrome download it: Chrome's own handling
 *  of a file a page built can close a window that is driven by an app. */
function keepFiles() {
  if (window.__hopeFiles) { window.__hopeFiles.length = 0; return; }
  const files = [];
  window.__hopeFiles = files;
  const made = new Map();
  const create = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (what) => { const url = create(what); if (what instanceof Blob) made.set(url, what); return url; };
  // A link that saves a file: its content is kept and the click goes no further.
  const kept = (el) => {
    if (!(el instanceof HTMLAnchorElement) || !el.hasAttribute('download')) return false;
    const blob = made.get(el.href);
    if (!blob && !/^data:/i.test(el.href)) return false;
    (blob ? blob.text() : fetch(el.href).then((r) => r.text())).then((text) => files.push(text), () => {});
    return true;
  };
  const press = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function click() { if (!kept(this)) press.call(this); };
  const send = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function dispatchEvent(event) { return event && event.type === 'click' && kept(this) ? false : send.call(this, event); };
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[download]') : null;
    if (link && kept(link)) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
}

/** Mark the report's controls: its two date boxes, "Run report", and the small arrow beside
 *  that button (it has no name, so it's found by where it sits). */
function markControls() {
  for (const n of ['from', 'to', 'run', 'more']) for (const x of document.querySelectorAll(`[data-hope-${n}]`)) x.removeAttribute(`data-hope-${n}`);
  const box = (e) => e.getBoundingClientRect();
  const shown = (e) => { const r = box(e); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const words = (e) => String(e.innerText || e.value || '').replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase();
  const dates = [...document.querySelectorAll('input')].filter((e) => shown(e) && /^\s*\d{1,2}\/\d{1,2}\/\d{4}\s*$/.test(e.value));
  if (dates.length >= 2) { dates[0].setAttribute('data-hope-from', '1'); dates[1].setAttribute('data-hope-to', '1'); }
  const run = [...document.querySelectorAll('button, a, input[type="button"], input[type="submit"], [role="button"]')]
    .find((e) => shown(e) && words(e) === 'run report' && !e.closest('[role="menu"], [class*="dropdown-menu"]'));
  if (!run) return { dates: dates.length >= 2, run: false, more: false };
  run.setAttribute('data-hope-run', '1');
  const a = box(run);
  const beside = [...document.querySelectorAll('button, a, [role="button"], [aria-haspopup], [class*="caret" i], [class*="toggle" i], [class*="arrow" i]')]
    .filter((e) => e !== run && !e.contains(run) && !run.contains(e) && shown(e) && /^((toggle|open|show|more) ?)*(dropdown|menu|options)?$/.test(words(e)))
    .filter((e) => { const r = box(e); return r.left >= a.right - 6 && r.left - a.right < 40 && r.top < a.bottom && r.bottom > a.top; })
    .sort((x, y) => box(x).left - box(y).left)[0];
  if (beside) (beside.closest('button, a, [role="button"]') || beside).setAttribute('data-hope-more', '1');
  return { dates: dates.length >= 2, run: true, more: !!beside, x: a.right + 12, y: a.top + a.height / 2 };
}

/** Mark "Export" (the one nearest to Run report). → is it there? */
function markExport() {
  for (const x of document.querySelectorAll('[data-hope-export]')) x.removeAttribute('data-hope-export');
  const run = document.querySelector('[data-hope-run]');
  const at = run ? run.getBoundingClientRect() : { left: 0, top: 0 };
  const found = [...document.querySelectorAll('a, button, li, span, div, [role="menuitem"], [role="button"], [role="option"]')].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && /^export( (as|to))?( csv)?$/i.test(String(e.innerText || '').replace(/\s+/g, ' ').trim());
  });
  const far = (e) => { const r = e.getBoundingClientRect(); return Math.hypot(r.left - at.left, r.top - at.top); };
  // The innermost of the elements that say it, nearest to the button.
  const el = found.filter((e) => !found.some((x) => x !== e && e.contains(x))).sort((x, y) => far(x) - far(y))[0];
  if (el) el.setAttribute('data-hope-export', '1');
  return !!el;
}

const isBusy = () => [...document.querySelectorAll('[class*="spinner" i], [class*="loading" i], [class*="loader" i], [aria-busy="true"]')].some((e) => e.getClientRects().length)
  || /\b(updating|loading)\s*(…|\.\.\.)/i.test(document.body ? document.body.innerText : '');

/* ------------------------------- the report ------------------------------- */

/** The exported file → its visits, or null when it isn't this report. Only what the check
 *  needs is kept (never phone numbers or birth dates). */
function fromCsv(text) {
  const lines = parseCsv(text);
  const at = lines.findIndex((c) => c.some((x) => /^appointment ?time$/i.test(x.trim())) && c.some((x) => /^patient( name)?$/i.test(x.trim())));
  if (at < 0) return null;
  const col = (re) => lines[at].findIndex((h) => re.test(h.trim()));
  const c = { when: col(/^appointment ?time$/i), patient: col(/^patient( name)?$/i), type: col(/^appointment ?type$/i), status: col(/^(appointment ?)?status$/i), who: col(/^seen ?by$/i) };
  if (Object.values(c).some((i) => i < 0)) return null;
  const clean = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const rows = [];
  for (const l of lines.slice(at + 1)) {
    if (l.every((x) => !x.trim())) continue;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::\d{2})? ?([ap])m$/i.exec(clean(l[c.when]));
    if (!m) return null; // a visit that can't be placed: not a report we can rely on
    rows.push({
      date: `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`, time: `${Number(m[4])}:${m[5]} ${m[6].toUpperCase()}M`,
      patientName: clean(l[c.patient]), doctorName: clean(l[c.who]), type: clean(l[c.type]), status: clean(l[c.status]), note: '', confirmation: '',
    });
  }
  return rows;
}

async function until(page, ms, fn) {
  const end = Date.now() + ms;
  do { stillOpen(page); const r = await fn(); if (r) return r; await sleep(timing.step); } while (Date.now() < end);
  return null;
}
const look = (page) => page.evaluate(markControls).catch(() => ({ dates: false, run: false, more: false }));
const datesAre = async (page, from, to) => {
  await look(page);
  const v = await page.evaluate(() => ['from', 'to'].map((n) => { const e = document.querySelector(`[data-hope-${n}]`); return e ? e.value.trim() : ''; })).catch(() => []);
  return v[0] === from && v[1] === to;
};
/** Wait until nothing says it's loading, twice in a row. */
async function settle(page, ms) {
  let calm = 0;
  await until(page, ms, async () => { calm = (await page.evaluate(isBusy).catch(() => true)) ? 0 : calm + 1; return calm >= 2; });
}

async function setDates(page, from, to) {
  for (let i = 0; i < 3; i++) {
    if (await datesAre(page, from, to)) return true;
    // The second time in the other order: a box may refuse a date past the other one.
    for (const [n, v] of i === 1 ? [['to', to], ['from', from]] : [['from', from], ['to', to]]) {
      await look(page);
      const sel = `[data-hope-${n}]`;
      await page.click(sel, { clickCount: 3, timeout: 8000 }).catch(() => {});
      await page.fill(sel, v, { timeout: 8000 }).catch(() => {});
      await page.press(sel, 'Tab', { timeout: 4000 }).catch(() => {});
      await sleep(timing.step);
    }
  }
  return datesAre(page, from, to);
}

/** Open the arrow's menu, press Export, and take the file. → its text, or null. */
async function exportFile(page) {
  await page.evaluate(keepFiles).catch(() => {});
  let there = await page.evaluate(markExport).catch(() => false);
  for (let i = 0; i < 3 && !there; i++) {
    const c = await look(page);
    if (!c.run) return null;
    if (c.more && i < 2) await page.click('[data-hope-more]', { timeout: 6000 }).catch(() => {});
    else await page.mouse.click(c.x, c.y).catch(() => {});
    there = await until(page, 1800, () => page.evaluate(markExport).catch(() => false));
  }
  if (!there) return null;
  await page.click('[data-hope-export]', { timeout: 6000 }).catch(() => {});
  return until(page, timing.fileMs, () => page.evaluate(() => (window.__hopeFiles || []).shift() || '').catch(() => ''));
}

/** Run the report for these two dates. → { ok, rows } | { ok: false, why } */
async function runRange(page, from, to) {
  if (!(await setDates(page, from, to))) return { ok: false, why: 'its dates couldn\'t be set' };
  // A date that was just changed can cover the button for a moment ("Updating…").
  await settle(page, timing.runMs);
  if (!(await page.click('[data-hope-run]', { timeout: 20000 }).then(() => true, () => false))) return { ok: false, why: 'Run report couldn\'t be pressed' };
  await sleep(timing.step * 5);
  await settle(page, timing.runMs);
  if (!(await datesAre(page, from, to))) return { ok: false, why: 'its dates didn\'t stay' };
  const a = dayNo(from), b = dayNo(to);
  let why = 'its Export gave no file', before = -1;
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(timing.againMs);
    const text = await exportFile(page);
    if (!text) continue;
    const rows = fromCsv(text);
    if (!rows) return { ok: false, why: 'its file isn\'t the one expected' };
    // Days that weren't asked for: it's still the run before this one.
    if (rows.some((r) => dayNo(r.date) < a || dayNo(r.date) > b)) { why = 'it kept giving other dates'; continue; }
    // Nobody at one end may mean it hasn't finished: believed once it says the same twice.
    if (ends(rows, a, b).length && rows.length !== before) { before = rows.length; why = 'it kept changing'; continue; }
    return { ok: true, rows };
  }
  return { ok: false, why };
}

/** Longer stretches with nobody at the start or the end of a range: [[from, to], …] as day numbers. */
function ends(rows, a, b) {
  if (!rows.length) return [[a, b]];
  const n = rows.map((r) => dayNo(r.date));
  const first = Math.min(...n), last = Math.max(...n);
  return [[a, first - 1], [last + 1, b]].filter(([x, y]) => y - x + 1 > QUIET_DAYS);
}

/**
 * Every visit on these days. → { ok, byDate: Map(date → rows), count } | { ok: false, why }
 */
async function readAppointments(page, dates, { onStep = () => {} } = {}) {
  await page.goto(presets.PF.appointmentsUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
  const there = await until(page, timing.loadMs, async () => { const c = await look(page); return c.run && c.dates; });
  if (!there) return { ok: false, why: 'the page didn\'t open' };
  await dismissPopups(page);
  await settle(page, timing.runMs);
  const byDate = new Map(dates.map((d) => [d, []]));
  let count = 0;
  const add = (rows) => { for (const r of rows) if (byDate.has(r.date)) { byDate.get(r.date).push(r); count += 1; } };
  for (const part of periods(dates, YEAR)) {
    const from = part[0], to = part[part.length - 1];
    onStep(`  Practice Fusion's appointment report, ${from} to ${to}…`);
    const r = await runRange(page, from, to);
    if (!r.ok) return r;
    add(r.rows);
    // Nobody for days at one end of it: that stretch is asked for on its own, to be sure.
    if (!r.rows.length) continue;
    for (const [x, y] of ends(r.rows, dayNo(from), dayNo(to))) {
      const more = await runRange(page, fromNo(x), fromNo(y));
      if (!more.ok) return more;
      add(more.rows);
    }
  }
  const mins = (t) => { const m = /(\d+):(\d+) ([AP])/.exec(t); return (Number(m[1]) % 12 + (m[3] === 'P' ? 12 : 0)) * 60 + Number(m[2]); };
  for (const l of byDate.values()) l.sort((x, y) => mins(x.time) - mins(y.time));
  return { ok: true, byDate, count };
}

module.exports = { readAppointments, fromCsv, timing };
