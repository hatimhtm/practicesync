'use strict';
/* Signing in to SimplePractice, in real Chrome on a look-alike: signed in already is seen at once,
 * and a page that is only slow to show its form is never taken for signed in. Made-up login. */
const path = require('path');
const { chromium } = require('playwright-core');
const { loginSimplePractice } = require(path.join(__dirname, '..', 'src', 'main', 'login'));
let pass = 0, fail = 0;
const check = (n, ok, got) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${n}${!ok && got !== undefined ? ` — got ${JSON.stringify(got)}` : ''}`); };
const CAL = '<button class="fc-prev-button">&lt;</button><h2 class="fc-toolbar-title">Thu, Dec 24, 2026</h2>';
const FORM = '<form id="f"><input id="user_email" type="email"><input id="user_password" type="password"><button id="submitBtn" type="submit">Sign in</button></form><script>f.onsubmit=(e)=>{e.preventDefault();window.typed=user_email.value+"/"+user_password.value;location.href="https://secure.simplepractice.com/calendar/appointments?in"}</script>';
async function go(b, first) {
  const ctx = await b.newContext(), page = await ctx.newPage(), steps = [];
  await ctx.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${/\?in/.test(r.request().url()) ? CAL : first}` }));
  const t = Date.now();
  const r = await loginSimplePractice(page, { email: 'someone@example.com', password: 'made-up' }, { onStep: (s) => steps.push(s), visual: false });
  const out = { r, s: (Date.now() - t) / 1000, steps, url: page.url() };
  await ctx.close();
  return out;
}
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  try {
    const [inAlready, out, slowForm, slowCal] = await Promise.all([
      go(b, CAL), go(b, FORM),
      go(b, `<h2 class="fc-toolbar-title"></h2><div id="x"></div><script>setTimeout(()=>{x.innerHTML=${JSON.stringify(FORM.split('<script>')[0])};f.onsubmit=(e)=>{e.preventDefault();location.href="https://secure.simplepractice.com/calendar/appointments?in"}},3000)</script>`),
      go(b, `<div id="x"></div><script>setTimeout(()=>{x.innerHTML=${JSON.stringify(CAL)}},2500)</script>`),
    ]);
    check('signed in already → goes on within seconds, not after a wait for a form', inAlready.r.ok && inAlready.s < 4 && inAlready.steps.some((s) => /Already signed in/.test(s)), inAlready);
    check('signed out → signs in', out.r.ok && /\?in/.test(out.url) && out.steps.some((s) => /Signed in to SimplePractice/.test(s)), out);
    check('a form that comes late is still filled in', slowForm.r.ok && /\?in/.test(slowForm.url), slowForm);
    check('a calendar that comes late → signed in, no form needed', slowCal.r.ok && slowCal.s < 7 && !/\?in/.test(slowCal.url), slowCal);
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
