'use strict';

/*
 * Auto-login for the dedicated browser, with a hands-off pause for Practice
 * Fusion's phone 2FA. The app types the saved username + password; if Practice
 * Fusion shows its "security check" page, we put a banner in the window and WAIT
 * for the user to enter the code, then continue automatically once they're in.
 * SimplePractice has no 2FA, so it logs straight in.
 *
 * Selectors come from src/main/presets.js (captured + verified from the real
 * accounts). Everything is best-effort and logged via onStep.
 */

const presets = require('./presets');
const liveEngine = require('./liveEngine');

const say = (onStep, m) => { try { if (typeof onStep === 'function') onStep(m); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Type into a field the "watch it work" way: the visible cursor glides to the
 * field and the value is typed character by character (same stage the test drive
 * uses). VERIFIES the value actually landed (reads it back) and falls back to a
 * direct fill — returns true only if the field really holds the value. */
async function typeVisibly(page, sel, value, visual) {
  const el = await page.$(sel);
  if (!el) return false; // selector didn't match — caller logs + screenshots
  if (visual) { try { await liveEngine.ensureStage(page); await liveEngine.stage(page, 'moveTo', sel); } catch {} }
  try { await el.click({ timeout: 5000 }).catch(() => {}); } catch {}
  try { await el.fill(''); await el.type(String(value), { delay: visual ? 55 : 0 }); } catch {}
  let got = String((await el.inputValue().catch(() => '')) || '').trim();
  if (got !== String(value).trim()) { try { await el.fill(String(value)); got = String((await el.inputValue().catch(() => '')) || '').trim(); } catch {} }
  if (visual) { try { await liveEngine.stage(page, 'press'); } catch {} }
  return got === String(value).trim();
}
async function clickVisibly(page, sel, visual) {
  const el = await page.$(sel);
  if (!el) return false;
  if (visual) { try { await liveEngine.ensureStage(page); await liveEngine.stage(page, 'moveTo', sel); } catch {} }
  try { await el.click({ timeout: 8000 }); } catch {}
  if (visual) { try { await liveEngine.stage(page, 'press'); } catch {} }
  return true;
}

/* Close promo / upgrade overlays so a run is never blocked by a popup. */
async function dismissPopups(page) {
  let closed = 0;
  for (const sel of presets.POPUPS.closers) {
    try {
      const els = await page.$$(sel);
      for (const el of els) { if (await el.isVisible().catch(() => false)) { await el.click({ timeout: 800 }).catch(() => {}); closed += 1; } }
    } catch {}
  }
  // A stray modal with no obvious close button → Escape.
  try {
    for (const c of presets.POPUPS.containers) {
      const el = await page.$(c);
      if (el && await el.isVisible().catch(() => false)) { await page.keyboard.press('Escape').catch(() => {}); break; }
    }
  } catch {}
  return closed;
}

/* Is a selector present + visible right now? */
async function visible(page, sel) {
  try { const el = await page.$(sel); return !!el && (await el.isVisible().catch(() => false)); } catch { return false; }
}

/* Wait (up to timeoutMs) for ANY of the candidate selectors to be present +
 * visible, and return the one that matched (or null, also as soon as `enough`
 * says there's no need to wait). Handles both page
 * variants and the Ember app rendering the form a beat after navigation. */
async function firstSelector(page, candidates, timeoutMs = 12000, enough = null) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const s of list) {
      try { const el = await page.$(s); if (el && await el.isVisible().catch(() => false)) return s; } catch {}
    }
    if (enough && (await enough())) return null;
    await sleep(300);
  }
  return null;
}

/* Banner shown in the controlled window while we wait for the user's 2FA code. */
function twoFactorBannerSource() {
  return () => {
    try {
      if (document.getElementById('__ps_2fa')) return;
      const b = document.createElement('div'); b.id = '__ps_2fa';
      b.innerHTML = '📲 <b>Enter the verification code Practice Fusion just sent you</b>, right here in this window. I’ll continue automatically once you’re in.';
      Object.assign(b.style, { position: 'fixed', top: '0', left: '0', right: '0', zIndex: '2147483647', background: 'rgba(17,24,40,.97)', color: '#eaf0fb', font: '600 14px/1.45 -apple-system,system-ui,sans-serif', padding: '13px 18px', textAlign: 'center', boxShadow: '0 3px 14px rgba(0,0,0,.4)', pointerEvents: 'none' });
      document.documentElement.appendChild(b);
    } catch {}
  };
}
const removeBanner = (page) => page.evaluate(() => { const e = document.getElementById('__ps_2fa'); if (e) e.remove(); }).catch(() => {});

/**
 * Log in to Practice Fusion. Pauses (up to maxWaitMs) on the phone-2FA page.
 * Returns { ok } once the EHR is reached, or { ok:false, error }.
 */
async function loginPracticeFusion(page, creds, { onStep, maxWaitMs = 5 * 60 * 1000, visual = true, shot = null } = {}) {
  const { PF } = presets;
  const snap = async (n) => { try { if (shot) await shot(n); } catch {} };
  if (!creds || !creds.username || !creds.password) return { ok: false, error: 'Practice Fusion username/password not set.' };
  say(onStep, 'Opening Practice Fusion…');
  try { await page.goto(PF.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch {}
  await dismissPopups(page);
  await sleep(1500); // let any "already signed in" redirect / Ember render settle
  await snap('pf-1-login-page');

  // Already signed in? (the dedicated profile may remember the session)
  if (/#\/PF\//.test(page.url())) { say(onStep, 'Already signed in to Practice Fusion.'); return { ok: true }; }

  // Wait for the login form (either page variant), then fill + submit with the cursor.
  const uSel = await firstSelector(page, PF.login.username, 15000);
  const pSel = uSel ? await firstSelector(page, PF.login.password, 5000) : null;
  if (uSel && pSel) {
    say(onStep, 'Signing in to Practice Fusion…');
    if (visual) { try { await liveEngine.ensureStage(page); await liveEngine.stage(page, 'status', 'Signing in to Practice Fusion…'); } catch {} }
    const okU = await typeVisibly(page, uSel, creds.username, visual);
    const okP = await typeVisibly(page, pSel, creds.password, visual);
    await snap('pf-2-filled');
    if (!okU || !okP) { await snap('pf-2-fill-FAILED'); return { ok: false, error: `Could not fill the ${!okU ? 'username' : 'password'} field (it rendered but the value didn’t take).` }; }
    say(onStep, 'Filled username + password ✓ — clicking Log in…');
    const sSel = await firstSelector(page, PF.login.submit, 4000);
    if (sSel) await clickVisibly(page, sSel, visual);
    await page.waitForTimeout(2500);
    await snap('pf-3-after-login');
  } else if (!/#\/PF\//.test(page.url())) {
    await snap('pf-no-form'); return { ok: false, error: 'Could not find the Practice Fusion login form.' };
  }

  // Wait for: the EHR (success), or the 2FA security-check page (pause).
  const deadline = Date.now() + maxWaitMs;
  let warned = false;
  while (Date.now() < deadline) {
    const url = page.url();
    if (/#\/PF\//.test(url)) { await removeBanner(page); await snap('pf-4-signed-in'); say(onStep, 'Signed in to Practice Fusion ✓'); return { ok: true }; }
    if (url.includes(PF.twoFactorUrlMatch)) {
      if (!warned) { say(onStep, 'Practice Fusion needs your phone code — enter it in the window.'); await snap('pf-3b-2fa'); warned = true; }
      await page.evaluate(`(${twoFactorBannerSource().toString()})()`).catch(() => {});
    }
    await sleep(1000);
  }
  await snap('pf-timeout');
  return { ok: false, error: 'Timed out waiting for Practice Fusion sign-in / verification — see inspect-output/run-*.png.' };
}

/**
 * Log in to SimplePractice (no 2FA). Returns { ok } once the calendar is reached.
 */
async function loginSimplePractice(page, creds, { onStep, maxWaitMs = 90 * 1000, visual = true } = {}) {
  const { SP } = presets;
  if (!creds || !creds.email || !creds.password) return { ok: false, error: 'SimplePractice email/password not set.' };
  say(onStep, 'Opening SimplePractice…');
  try { await page.goto(SP.calendarUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch {}
  await dismissPopups(page);

  await sleep(1200);
  // The calendar itself, with its date, is only there when signed in: no need to wait for a form.
  const onCalendar = async () => /secure\.simplepractice\.com\/calendar/.test(page.url()) && (await visible(page, SP.calendar.title)) && /\d/.test((await page.textContent(SP.calendar.title, { timeout: 500 }).catch(() => '')) || '');
  const eSel = await firstSelector(page, SP.login.email, 8000, onCalendar);
  if (/secure\.simplepractice\.com\/calendar/.test(page.url()) && !eSel) {
    say(onStep, 'Already signed in to SimplePractice.'); return { ok: true };
  }
  if (eSel) {
    const pSel = await firstSelector(page, SP.login.password, 5000);
    say(onStep, 'Signing in to SimplePractice…');
    if (visual) { try { await liveEngine.ensureStage(page); await liveEngine.stage(page, 'status', 'Signing in to SimplePractice…'); } catch {} }
    const okE = await typeVisibly(page, eSel, creds.email, visual);
    const okP = pSel ? await typeVisibly(page, pSel, creds.password, visual) : false;
    if (!okE || !okP) return { ok: false, error: `Could not fill the SimplePractice ${!okE ? 'email' : 'password'} field.` };
    const sSel = await firstSelector(page, SP.login.submit, 4000);
    if (sSel) await clickVisibly(page, sSel, visual);
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (/secure\.simplepractice\.com\/calendar/.test(page.url())) { say(onStep, 'Signed in to SimplePractice ✓'); return { ok: true }; }
    await dismissPopups(page);
    await sleep(1000);
  }
  return { ok: false, error: 'Timed out waiting for SimplePractice sign-in.' };
}

/** Extra Practice Fusion tabs that share the signed-in session (several charts
 *  at once). A tab only counts once it shows the signed-in schedule; one that
 *  lands on the login page is closed, and no more are tried — the run goes on in
 *  the signed-in tab instead of waiting on a login screen. */
const PF_SIGNED_OUT = /#\/login|securitycheck/i;
async function extraPfTabs(context, page, count, step) {
  const tabs = [];
  for (let i = 0; i < count; i++) {
    // Opened FROM the signed-in tab (like a click), so the new tab carries its
    // sign-in — a blank new tab lands on Practice Fusion's login page.
    const popup = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
    await page.evaluate((u) => { window.open(u, '_blank'); }, presets.PF.scheduleUrl).catch(() => {});
    const t = (await popup) || (await context.newPage().catch(() => null));
    if (!t) break;
    if (!/#\/PF\//.test(t.url())) await t.goto(presets.PF.scheduleUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const ok = await t.waitForSelector(presets.PF.nav.dateHeading, { timeout: 15000 }).then(() => true).catch(() => false);
    if (!ok || PF_SIGNED_OUT.test(t.url())) {
      await t.close().catch(() => {});
      step('  Extra tabs aren\'t signed in to Practice Fusion — continuing in one tab.');
      break;
    }
    tabs.push(t);
  }
  return tabs;
}

module.exports = { loginPracticeFusion, loginSimplePractice, dismissPopups, extraPfTabs, PF_SIGNED_OUT };
