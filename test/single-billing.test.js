'use strict';

/*
 * Everyone booked under one provider from a date: the clinician changes, the
 * discipline (GP/GO/GN) doesn't, and nothing is booked twice.
 *
 *   node test/single-billing.test.js
 */

const path = require('path');
const { planAppointments } = require(path.join(__dirname, '..', 'src', 'main', 'automation'));
const { DEMO_PROVIDERS, DEMO_MAIN_DOCTORS, mainCodeFor, therapyOf } = require(path.join(__dirname, '..', 'src', 'main', 'model'));
const { shareOut, cancelledStillBooked } = require(path.join(__dirname, '..', 'src', 'main', 'sync'));

let pass = 0; const fails = [];
const check = (n, ok) => { console.log(`${ok ? '  ok  ' : '  FAIL'}  ${n}`); ok ? pass++ : fails.push(n); };

const RULE = { enabled: true, provider: 'Caryn McAllister', from: '2026-12-28' };
const CL = [{ name: 'Jane Fakename', status: 'insurance' }];
const plan = (doctorName, date, rule = RULE, clients = CL) => planAppointments([{ patientName: 'Jane Fakename', doctorName, date, type: 'Follow-Up Visit' }], DEMO_PROVIDERS, DEMO_MAIN_DOCTORS, [], clients, rule)[0];
const mods = (a) => [...new Set(a.services.flatMap((s) => s.modifiers))];

console.log('# who it is booked under');
const ot = plan('Jessica Trujillo', '12/28/2026');
const slp = plan('Eileen McGonegal', '12/29/2026');
const pt = plan('Nardeen Abdelsayed', '01/04/2027');
check('OT, speech and PT are all under Caryn from the start date', [ot, slp, pt].every((a) => a.mainDoctor === 'Caryn McAllister'));
check('OT keeps GO, speech keeps GN, PT keeps GP', mods(ot).includes('GO') && !mods(ot).includes('GP') && mods(slp).includes('GN') && !mods(slp).includes('GP') && mods(pt).includes('GP'));
check('the discipline (which client record) is unchanged', ot.discipline === 'OT' && slp.discipline === 'SLP' && pt.discipline === 'PT');
const before = plan('Jessica Trujillo', '12/27/2026');
check('the day before still goes to Heather', before.mainDoctor === 'Heather Vines-Dubose');
check('the codes are exactly the same before and after', JSON.stringify(before.services) === JSON.stringify(ot.services));
check('switched off → the main doctors, as before', plan('Eileen McGonegal', '12/29/2026', { ...RULE, enabled: false }).mainDoctor === 'Karine Rocha de Benedicto');
check('no rule, or an unreadable date → the main doctors', plan('Jessica Trujillo', '12/28/2026', null).mainDoctor === 'Heather Vines-Dubose' && plan('Jessica Trujillo', 'soon').mainDoctor === 'Heather Vines-Dubose');
const priv = plan('Jessica Trujillo', '12/28/2026', RULE, [{ name: 'Jane Fakename', status: 'private' }]);
check('a private client: under Caryn, still no codes', priv.mainDoctor === 'Caryn McAllister' && priv.services.length === 0);

console.log('# always (no start date)');
const ALWAYS = { enabled: true, provider: 'Caryn McAllister', from: '' };
const all = ['Jessica Trujillo', 'Eileen McGonegal', 'Nardeen Abdelsayed'].map((t) => [plan(t, '12/17/2026', ALWAYS), plan(t, '12/17/2026', null)]);
check('an earlier day (12/17) is under Caryn for OT, speech and PT', all.every(([a]) => a.mainDoctor === 'Caryn McAllister'));
check('every therapist on the roster: Caryn, and nothing else about the visit changes', DEMO_PROVIDERS.every((p) => {
  const a = plan(p.name, '12/17/2026', ALWAYS), b = plan(p.name, '12/17/2026', null);
  return a.mainDoctor === 'Caryn McAllister' && JSON.stringify({ ...a, mainDoctor: '' }) === JSON.stringify({ ...b, mainDoctor: '' });
}));

console.log('# main doctor switched to Caryn by hand, on Doctors & Codes');
const moved = DEMO_PROVIDERS.map((p) => ({ ...p, mainDoctor: 'Caryn McAllister' }));
const planWith = (roster, mains, rule) => (p) => planAppointments([{ patientName: 'Jane Fakename', doctorName: p.name, date: '12/17/2026', type: 'Follow-Up Visit' }], roster, mains, [], CL, rule)[0];
const same = (a, b) => a.mainDoctor === 'Caryn McAllister' && JSON.stringify({ ...a, mainDoctor: '' }) === JSON.stringify({ ...b, mainDoctor: '' });
const asWas = planWith(DEMO_PROVIDERS, DEMO_MAIN_DOCTORS, null);
check('unchanged roster: every therapist has the same code as before', DEMO_PROVIDERS.every((p) => therapyOf(p, DEMO_MAIN_DOCTORS).code === mainCodeFor(p.mainDoctor, DEMO_MAIN_DOCTORS)));
check('everyone switched: codes, modifiers and discipline as they were', DEMO_PROVIDERS.every((p) => same(planWith(moved, DEMO_MAIN_DOCTORS, ALWAYS)(p), asWas(p))));
check('…with the one-provider rule off too', DEMO_PROVIDERS.every((p) => same(planWith(moved, DEMO_MAIN_DOCTORS, null)(p), asWas(p))));
check('…and with Heather and Karine removed as main doctors', DEMO_PROVIDERS.every((p) => same(planWith(moved, [DEMO_MAIN_DOCTORS[0]], ALWAYS)(p), asWas(p))));
check('a new OT added under Caryn is OT', therapyOf({ name: 'New Person', discipline: 'OT', mainDoctor: 'Caryn McAllister' }, DEMO_MAIN_DOCTORS).code === 'GO');
check('a code the office made up is left alone', therapyOf({ name: 'New Person', discipline: 'OT', mainDoctor: 'X Y' }, [{ name: 'X Y', code: 'ZZ' }]).code === 'ZZ');

console.log('# never booked twice');
const caryn = (title) => ({ title, clinician: 'Caryn McAllister' });
const heather = (title) => ({ title, clinician: 'Heather Vines-Dubose' });
const pt28 = plan('Nardeen Abdelsayed', '12/28/2026');
const run = (pool, visits, booked = []) => { const m = shareOut(pool, visits, (a) => a.therapist, new Set(booked)); return visits.map((v) => { const r = m.get(v); return r ? (r.hold ? 'hold' : r) : 'book'; }).join(); };
check('empty calendar → book both', run([], [pt28, ot]) === 'book,book');
check('both there → neither is booked', run([caryn('Jane Fakename'), caryn('Jane Fakename')], [pt28, ot]) === 'already,already');
check('only her OT there (tagged) → PT is booked, OT is not', run([caryn('Jane OT Fakename')], [pt28, ot]) === 'book,already');
check('only her PT there (tagged) → OT is booked, PT is not', run([caryn('Jane PT Fakename')], [pt28, ot]) === 'already,book');
check('one untagged entry, two therapies, no record → both held', run([caryn('Jane Fakename')], [pt28, ot]) === 'hold,hold');
check('…the booking record says it was the OT → PT is booked', run([caryn('Jane Fakename')], [pt28, ot], [ot.therapist]) === 'book,already');
check('…and when it was the PT → OT is booked', run([caryn('Jane Fakename')], [pt28, ot], [pt28.therapist]) === 'already,book');
check('OT already under Heather → held, not booked again under Caryn', run([heather('Jane Fakename')], [ot]) === 'hold');
const past = (pool, visits) => { const m = shareOut(pool, visits, () => '', new Set(), { past: true }); return visits.map((v) => { const r = m.get(v); return r ? (r.hold ? 'hold' : r) : 'book'; }).join(); };
check('a past day: OT already under Heather → already booked, no alert', past([heather('Jane Fakename')], [ot]) === 'already');
check('…her PT that same past day, missing → booked', past([heather('Jane Fakename')], [pt28, ot]) === 'book,already');
check('…two OT visits, one under Heather → only the other is booked', past([heather('Jane Fakename')], [ot, { ...ot }]) === 'already,book');
check('…and her PT that day still goes ahead', run([heather('Jane Fakename')], [pt28, ot]) === 'book,hold');
check('one visit, one untagged entry → already there', run([caryn('Fakename, Jane')], [ot]) === 'already');
check('a private visit with only a tagged entry there → held', run([caryn('Jane PT Fakename')], [priv]) === 'hold');
check('someone else on the calendar changes nothing', run([caryn('Mary Placeholder')], [ot]) === 'book');

console.log('# cancelled but still on the calendar');
const cx = { ...ot, cancel: { term: 'CX>24' } };
check('found under Caryn', cancelledStillBooked([caryn('Jane OT Fakename')], [cx], true).length === 1);
check('found under Heather, from before the change', cancelledStillBooked([heather('Jane Fakename')], [cx], true).length === 1);
check('her PT is never reported as the cancelled OT', cancelledStillBooked([caryn('Jane PT Fakename')], [cx], true).length === 0);

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
