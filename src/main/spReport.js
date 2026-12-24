'use strict';

/*
 * SimplePractice's Attendance report: every appointment of a period, for every clinician,
 * on one page. Reading it replaces opening the calendar day by day (slow, and it only shows
 * the team members selected there). Looks only: the page is opened by its address, and
 * nothing but "rows per page", "next page" and the report's own CSV download is pressed.
 *
 * The report says how many appointments it holds. Unless every one of them was read, the
 * answer is "couldn't read it", never a short list: a missing row would look unbilled.
 */

const presets = require('./presets');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPORT = `${new URL(presets.SP.calendarUrl).origin}/reports/client-attendance`;
const iso = (mdy) => `${mdy.slice(6)}-${mdy.slice(0, 2)}-${mdy.slice(3, 5)}`;
const timing = { loadMs: 45000, step: 400, csvMs: 120000, againMs: 6000 };
/** Nothing more to wait for once the window is closed. */
const stillOpen = (page) => { if (typeof page.isClosed === 'function' && page.isClosed()) throw new Error('The page has been closed'); };

/** In the page: the report's rows, its own total, and its pager. */
function readTable() {
  const clean = (e) => String((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const shown = (e) => e.getClientRects().length > 0;
  const body = clean(document.body);
  let best = null;
  for (const t of document.querySelectorAll('table, [role="table"], [role="grid"]')) {
    if (!shown(t)) continue;
    const lines = [...t.querySelectorAll('tr, [role="row"]')].map((r) => [...r.querySelectorAll('th, td, [role="columnheader"], [role="cell"], [role="gridcell"]')]);
    const at = lines.findIndex((c) => c.some((x) => /^client\b/i.test(clean(x))) && c.some((x) => /^date\b/i.test(clean(x))));
    if (at < 0) continue;
    const head = lines[at].map(clean);
    const col = (re) => head.findIndex((h) => re.test(h));
    const c = { client: col(/^client\b/i), date: col(/^date\b/i), who: col(/^clinician\b/i) };
    const rows = [];
    let total = null;
    for (const cells of lines.slice(at + 1)) {
      if (cells.length < head.length) continue;
      const when = clean(cells[c.date]);
      const n = /^([\d,]+)\s+appointments?$/i.exec(when);
      if (n) { total = Number(n[1].replace(/,/g, '')); continue; }
      const d = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(when);
      const link = cells[c.client].querySelector('a');
      const title = clean(link) || clean(cells[c.client]);
      if (!title && !when) continue;
      rows.push({ date: d ? `${d[1].padStart(2, '0')}/${d[2].padStart(2, '0')}/${d[3]}` : '', title, clinician: c.who >= 0 ? clean(cells[c.who]) : '' });
    }
    if (!best || rows.length > best.rows.length) best = { rows, total };
  }
  if (best && best.total == null) { const m = /\b([\d,]+)\s+appointments?\b/i.exec(body); if (m) best.total = Number(m[1].replace(/,/g, '')); }
  // "1–50 of 191"
  if (best && best.total == null) { const m = /\b\d[\d,]*\s*[-–—]\s*\d[\d,]*\s+of\s+([\d,]+)\b/i.exec(body); if (m) best.total = Number(m[1].replace(/,/g, '')); }
  const busy = [...document.querySelectorAll('[class*="spinner" i], [class*="loading" i], [class*="skeleton" i], [aria-busy="true"]')].some(shown);
  return { table: !!best, rows: best ? best.rows : [], total: best ? best.total : null, busy, sig: best ? best.rows.map((r) => `${r.date}|${r.title}|${r.clinician}`).join('\n') : '' };
}

/** In the page: mark the pager's Next button. 'ready' | 'off' (last page) | 'none' */
function markNext() {
  for (const x of document.querySelectorAll('[data-hope-next]')) x.removeAttribute('data-hope-next');
  const label = (e) => `${e.getAttribute('aria-label') || e.getAttribute('title') || (e.innerText || '')}`.replace(/\s+/g, ' ').trim();
  const el = [...document.querySelectorAll('button, a, [role="button"]')].find((e) => e.getClientRects().length && /^(go to )?next( page)?\s*[›»>→]?$/i.test(label(e)));
  if (!el) return 'none';
  if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /\bdisabled\b/.test(String(el.className || '')) || (el.closest('li') && /\bdisabled\b/.test(el.closest('li').className))) return 'off';
  el.setAttribute('data-hope-next', '1');
  return 'ready';
}

/** In the page: mark the "rows per page" menu if a bigger page can be picked. → its label */
function markPageSize() {
  for (const s of document.querySelectorAll('select')) {
    const o = [...s.options].map((x) => x.text.trim());
    if (o.length < 2 || !s.getClientRects().length || !o.every((x) => /^\d+$/.test(x))) continue;
    const most = String(Math.max(...o.map(Number)));
    if (s.options[s.selectedIndex] && s.options[s.selectedIndex].text.trim() === most) return '';
    s.setAttribute('data-hope-size', '1');
    return most;
  }
  return '';
}

/** Read again until two reads in a row agree and nothing is loading. null = it never settled. */
async function settled(page, { not = null, ms = timing.loadMs } = {}) {
  let last = null;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(timing.step);
    stillOpen(page);
    const r = await page.evaluate(readTable).catch(() => null);
    const ok = r && r.table && !r.busy && (r.rows.length || r.total === 0) && (not == null || r.sig !== not);
    if (ok && last === `${r.total}\n${r.sig}`) return r;
    last = ok ? `${r.total}\n${r.sig}` : null;
  }
  return null;
}

/** CSV text → rows of cells ("a ""quoted"" cell, with a comma"). */
function parseCsv(text) {
  const out = [];
  let row = [], cell = '', quoted = false;
  const t = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quoted) { if (c !== '"') cell += c; else if (t[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false; continue; }
    if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); out.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out;
}

/** The downloaded report → { rows, total }, or null when it isn't this report. */
function fromCsv(text) {
  const lines = parseCsv(text);
  const at = lines.findIndex((c) => c.some((x) => /^client\b/i.test(x.trim())) && c.some((x) => /^date\b/i.test(x.trim())));
  if (at < 0) return null;
  const col = (re) => lines[at].findIndex((h) => re.test(h.trim()));
  const c = { client: col(/^client\b/i), date: col(/^date\b/i), who: col(/^clinician\b/i) };
  const rows = [];
  let total = null;
  for (const l of lines.slice(at + 1)) {
    const when = String(l[c.date] || '').trim();
    const title = String(l[c.client] || '').replace(/\s+/g, ' ').trim();
    const n = /^([\d,]+)\s+appointments?$/i.exec(when);
    if (n) { total = Number(n[1].replace(/,/g, '')); continue; }
    if (!when && !title) continue;
    const d = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(when);
    rows.push({ date: d ? `${d[1].padStart(2, '0')}/${d[2].padStart(2, '0')}/${d[3]}` : '', title, clinician: String(l[c.who] || '').trim() });
  }
  return { rows, total };
}

/** Press the first visible control that says exactly this. */
async function press(page, re) {
  for (const role of ['button', 'menuitem', 'link']) {
    const all = page.getByRole(role, { name: re });
    const n = Math.min(await all.count().catch(() => 0), 6);
    for (let i = 0; i < n; i++) if (await all.nth(i).isVisible().catch(() => false)) { try { await all.nth(i).click({ timeout: 3000 }); return true; } catch {} }
  }
  return false;
}

/**
 * The report's own file: Manage report → Download CSV. SimplePractice builds it first, then
 * shows "ready to download" with a link for a few seconds; when it doesn't, the same buttons
 * are pressed again. → the file's text, or null.
 */
async function downloadCsv(page) {
  let text = null;
  const file = async (d) => { try { const p = await d.path(); if (p) text = text || require('fs').readFileSync(p, 'utf8'); d.delete().catch(() => {}); } catch {} };
  page.on('download', file);
  try {
    const end = Date.now() + timing.csvMs;
    while (text == null && Date.now() < end) {
      stillOpen(page);
      if (!(await press(page, /^\s*(manage report|export)\s*$/i))) return null;
      await sleep(600);
      if (!(await press(page, /^\s*download (as )?csv\s*$/i))) { await page.keyboard.press('Escape').catch(() => {}); return null; }
      const again = Date.now() + timing.againMs;
      while (text == null && Date.now() < Math.min(again, end)) {
        await sleep(300);
        const link = page.getByRole('link', { name: /^\s*download (report|file)\s*$/i }).first();
        if (!(await link.isVisible().catch(() => false))) { await press(page, /^\s*download (report|file)\s*$/i); continue; }
        const href = await link.evaluate((a) => a.href).catch(() => '');
        const got = /^https?:/i.test(href) ? await page.context().request.get(href, { timeout: 30000 }).catch(() => null) : null;
        const body = got && got.ok() ? await got.text().catch(() => '') : '';
        if (fromCsv(body)) text = body;
        else { await link.click({ timeout: 2000 }).catch(() => {}); await sleep(3000); }
      }
    }
  } finally { page.off('download', file); }
  return text;
}

/**
 * Every appointment on these days. → { ok, byDate: Map(date → [{ title, clinician }]), count }
 * or { ok: false, why }.
 */
async function readAttendance(page, dates) {
  const seen = await readOnScreen(page, dates);
  if (seen.ok) return seen;
  // The page couldn't be read: the same report as a file.
  const file = fromCsv(await downloadCsv(page).catch(() => null));
  if (!file) return seen;
  return complete(file.rows, file.total, dates);
}

/** All of them, on the days asked for, or not at all. */
function complete(rows, total, dates) {
  const days = dates.map(iso).sort();
  if (total == null) return { ok: false, why: 'the report didn\'t say how many appointments it has' };
  if (rows.length !== total) return { ok: false, why: `only ${rows.length} of its ${total} appointments could be read` };
  if (rows.some((r) => !r.date || !r.title || iso(r.date) < days[0] || iso(r.date) > days[days.length - 1])) return { ok: false, why: 'it showed other dates' };
  const byDate = new Map(dates.map((d) => [d, []]));
  for (const r of rows) if (byDate.has(r.date)) byDate.get(r.date).push({ title: r.title, clinician: r.clinician });
  return { ok: true, byDate, count: total };
}

async function openReport(page, dates) {
  const days = dates.map(iso).sort();
  await page.goto(`${REPORT}?startsAt=${days[0]}&endsAt=${days[days.length - 1]}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  return settled(page);
}

/** The same, from the report's own file: a year has far too many pages to turn. */
async function readFile(page, dates) {
  const now = await openReport(page, dates);
  if (!now) return { ok: false, why: 'the report didn\'t load' };
  if (now.total === now.rows.length) return complete(now.rows, now.total, dates);
  const file = fromCsv(await downloadCsv(page).catch(() => null));
  return file ? complete(file.rows, file.total, dates) : { ok: false, why: 'its file didn\'t come' };
}

/**
 * Any period: up to a month on screen, a longer one as a file, a year at a time. A year whose
 * file doesn't come is read a month at a time on screen, each tried twice. → { byDate, count,
 * why }: the days in `byDate` were read whole, the others not at all.
 */
async function readPeriod(page, dates, { onStep = () => {} } = {}) {
  const me = module.exports;
  const byDate = new Map();
  let count = 0, why = '', failed = 0;
  const take = (r) => { if (!r.ok) { why = r.why; return false; } count += r.count; for (const [d, l] of r.byDate) byDate.set(d, l); return true; };
  if (periods(dates).length <= 1) { take(await me.readAttendance(page, dates)); return { byDate, count, why }; }
  for (const year of periods(dates, 366)) {
    onStep(`  Attendance report, ${year[0]} to ${year[year.length - 1]}…`);
    if (take(await me.readFile(page, year))) continue;
    for (const month of periods(year)) {
      if (failed >= 2) break; // twice in a row: the report isn't working today
      onStep(`  Attendance report, ${month[0]} to ${month[month.length - 1]}…`);
      failed = take(await me.readAttendance(page, month)) || take(await me.readAttendance(page, month)) ? 0 : failed + 1;
    }
  }
  return { byDate, count, why };
}

async function readOnScreen(page, dates) {
  let now = await openReport(page, dates);
  if (!now) return { ok: false, why: 'the report didn\'t load' };
  const size = await page.evaluate(markPageSize).catch(() => '');
  if (size && now.total !== now.rows.length) {
    await page.selectOption('[data-hope-size]', { label: size }, { timeout: 5000 }).catch(() => {});
    now = (await settled(page, { not: now.sig, ms: 15000 })) || (await settled(page, { ms: 5000 }));
    if (!now) return { ok: false, why: 'the report stopped loading' };
  }
  const total = now.total;
  if (total == null) return { ok: false, why: 'the report didn\'t say how many appointments it has' };
  const rows = now.rows.slice();
  for (let i = 0; i < 400 && rows.length < total; i++) {
    if ((await page.evaluate(markNext).catch(() => 'none')) !== 'ready') break;
    await page.click('[data-hope-next]', { timeout: 4000 }).catch(() => {});
    now = await settled(page, { not: now.sig, ms: 20000 });
    if (!now) break;
    rows.push(...now.rows);
  }
  return complete(rows, total, dates);
}

/** Days → groups to ask the report for, newest first, none spanning more than `span` days. */
function periods(dates, span = 31) {
  const num = (d) => Math.round(Date.UTC(+d.slice(6), +d.slice(0, 2) - 1, +d.slice(3, 5)) / 86400000);
  const out = [];
  for (const d of dates.slice().sort((a, b) => num(b) - num(a))) {
    const last = out[out.length - 1];
    if (last && num(last[last.length - 1]) - num(d) < span) last.unshift(d); else out.push([d]);
  }
  return out;
}

/** Two lists of one day's appointments → everything either one shows, nothing twice. */
function mergeTitles(a, b) {
  const plain = (t) => String(t.title).normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort().join(' ');
  const rest = b.slice();
  for (const t of a) { const i = rest.findIndex((x) => plain(x) === plain(t)); if (i >= 0) rest.splice(i, 1); }
  return [...a, ...rest];
}

module.exports = { stillOpen, fromCsv, parseCsv, readAttendance, readFile, readPeriod, periods, mergeTitles, readTable, timing, REPORT };
