'use strict';

/*
 * Opening a booked appointment to see which therapy it is, in real Chrome on a
 * look-alike SimplePractice day. It must only look: never save, never guess.
 *
 *   node test/entry-read.test.js
 */

const path = require('path');
const { chromium } = require('playwright-core');
const { spReadDay, readEntryTherapy } = require(path.join(__dirname, '..', 'src', 'main', 'book'));

let pass = 0; const fails = [];
const check = (n, ok) => { console.log(`${ok ? '  ok  ' : '  FAIL'}  ${n}`); ok ? pass++ : fails.push(n); };

const NAMES = ['Jane Fakename', 'Mary Placeholder', 'Jane Fakename'];
/** `open` = the html the panel shows for each entry, after `wait` ms. */
const html = (open, wait = 300) => `<style>.fc-col-header-cell{width:300px;display:inline-block}[data-appt-title]{width:200px;height:30px;background:#cfc}</style>
<div class="fc-toolbar-title">Wed, Dec 23, 2026</div>
<div class="fc-view-harness"><div class="fc-col-header-cell">Caryn McAllister</div><div data-date="2026-12-23">
${NAMES.map((n, i) => `<div data-appt-title="${n}" onclick="show(${i})">${n}</div>`).join('')}</div></div><div id="panel"></div>
<script>window.pressed=0;const OPEN=${JSON.stringify(open)};
function show(i){setTimeout(()=>{document.getElementById('panel').innerHTML=OPEN[i]||'';},${wait});}
document.addEventListener('click',(e)=>{if(e.target.closest('button'))window.pressed++;},true);</script>`;
const line = (label, mods) => `<div><select name="code"><option disabled>Select service</option><option value="9" selected>${label}</option></select><input name="numberOfUnits" value="2">${[0, 1, 2, 3].map((i) => `<input name="modifier${i}" placeholder="AA" value="${mods[i] || ''}">`).join('')}</div>`;
const form = (client, lines) => `<form><h2>${client}</h2><div>Clinician Caryn McAllister</div>${lines.join('')}<button type="button" class="submit-form">Save</button><button type="button">Delete</button></form>`;
const PT = [line('97112 Neuromuscular re-education', ['GP']), line('97530 Therapeutic activities', ['GP', '59'])];
const OT = [line('97112 Neuromuscular re-education', ['GO']), line('97530 Therapeutic activities', ['GO', '59'])];

(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  const read = async (index, open, wait, name = 'Jane Fakename') => {
    const p = await b.newPage({ viewport: { width: 1100, height: 700 } });
    await p.setContent(html(open, wait));
    const r = await readEntryTherapy(p, index, name, '12/23/2026');
    const pressed = await p.evaluate(() => window.pressed);
    await p.close();
    return { r, pressed };
  };
  try {
    const p = await b.newPage(); await p.setContent(html([]));
    const day = await spReadDay(p, '12/23/2026'); await p.close();
    check('the day lists its three appointments under Caryn', day.ok && day.titles.length === 3 && day.titles.every((t) => t.clinician === 'Caryn McAllister'));
    const both = [form('Jane Fakename', PT), form('Mary Placeholder', PT), form('Jane Fakename', OT)];
    const [first, third, slow, speech, priv, other, bare, nothing, summary] = await Promise.all([
      read(0, both), read(2, both), read(0, both, 2500),
      read(0, [form('JANE FAKENAME', [line('92507 Speech treatment', ['GN'])])]),
      read(0, [form('Jane Fakename', [line('Home Visit', [])])]),
      read(0, [form('Mary Placeholder', PT)]),
      read(0, [form('Jane Fakename', [line('97112 Neuromuscular re-education', [])])]),
      read(0, ['']),
      read(0, ['<div role="dialog">Jane Fakename · 97112 (GO) x2 · 97530 (GO, 59) x2 <button>Edit</button></div>']),
    ]);
    check('GP on its lines → PT', first.r === 'pt');
    check('two entries with the same name: the one asked for is opened (GO → OT)', third.r === 'ot');
    check('a panel that loads slowly is still read', slow.r === 'pt');
    check('GN → speech, name in capitals', speech.r === 'slp');
    check('a service with no code or modifier → private', priv.r === 'private');
    check('a panel showing ANOTHER client is never believed', other.r === null);
    check('PT/OT codes with no modifier → can\'t tell', bare.r === null);
    check('nothing opens → can\'t tell', nothing.r === null);
    check('a read-only summary listing GO → OT', summary.r === 'ot');
    check('no button was ever pressed (Save, Delete, Edit)', [first, third, slow, speech, priv, other, bare, nothing, summary].every((x) => x.pressed === 0));
  } finally { await b.close(); }
  console.log(`\n${pass} passed, ${fails.length} failed`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
