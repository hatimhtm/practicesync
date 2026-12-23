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
check('unchanged roster: every therapist has the same code as before', DEMO_PROVIDERS.filter((p) => !/SW/.test(p.discipline)).every((p) => therapyOf(p, DEMO_MAIN_DOCTORS).code === mainCodeFor(p.mainDoctor, DEMO_MAIN_DOCTORS)));
check('everyone switched: codes, modifiers and discipline as they were', DEMO_PROVIDERS.every((p) => same(planWith(moved, DEMO_MAIN_DOCTORS, ALWAYS)(p), asWas(p))));
check('…with the one-provider rule off too', DEMO_PROVIDERS.every((p) => same(planWith(moved, DEMO_MAIN_DOCTORS, null)(p), asWas(p))));
check('…and with Heather and Karine removed as main doctors', DEMO_PROVIDERS.every((p) => same(planWith(moved, [DEMO_MAIN_DOCTORS[0]], ALWAYS)(p), asWas(p))));
check('a new OT added under Caryn is OT', therapyOf({ name: 'New Person', discipline: 'OT', mainDoctor: 'Caryn McAllister' }, DEMO_MAIN_DOCTORS).code === 'GO');
check('a code the office made up is left alone', therapyOf({ name: 'New Person', discipline: 'OT', mainDoctor: 'X Y' }, [{ name: 'X Y', code: 'ZZ' }]).code === 'ZZ');

console.log('# the "Therapist general codes" sheet (Dec 2026)');
const m = require(path.join(__dirname, '..', 'src', 'main', 'model'));
const { decideBilling } = require(path.join(__dirname, '..', 'src', 'main', 'book'));
const lines = (who, clients = CL) => plan(who, '12/28/2026', RULE, clients).services.map((s) => `${s.code}x${s.units}:${s.modifiers.join('+')}`).join(' ');
check('PT and OT', lines('Gianna Hernandez') === '97112x2:GP 97530x2:GP+59' && lines('Keysa Nieves') === '97112x2:GO 97530x2:GO+59' && lines('Linda Yingling') === '97112x2:GP 97530x2:GP+59');
check('speech: 92526, and 59 on 97535', lines('Evelyn Marin') === '92523x1:GN 92507x1:GN 92526x1:GN 97535x2:GN+59');
check('speech assistants: no 92523', lines('Paul Bertuglia') === '92507x1:GN 92526x1:GN 97535x2:GN+59');
check('Karine: 97535 without 59, as on the sheet', lines('Karine Rocha de Benedicto') === '92523x1:GN 92507x1:GN 92526x1:GN 97535x2:GN');
check('social work: 90837 x1, no GP', lines('Marcie Carlson') === '90837x1:' && lines('Nathalia (Lesly) Fajardo') === '90837x1:');
const coded = { found: true, hasCode: true, label: '97530 Therapeutic activities' };
const bill = (who, clients = CL) => decideBilling(plan(who, '12/28/2026', RULE, clients), coded);
check('a trainer with an INSURED client: private pay, Personal Training, no codes', ['Ernie Bojorquez', 'Delicatina Osipow', 'Richard Boehmcke'].every((w) => { const b = bill(w); return b.mode === 'private' && b.services.length === 0 && b.wantService === 'Personal Training'; }));
check('John Pender with no private service, insurance preset → held, never billed', bill('John Pender').mode === 'hold');
check('a PT line on the client list is never lent to a trainer', bill('Ernie Bojorquez', [{ name: 'Jane Fakename', status: 'insurance', codes: 'Gianna: 97112 x2 (GP), 97530 x2 (GP,59)' }]).mode === 'private');
const old = [{ name: 'Joan Black', discipline: 'SLP', mainDoctor: 'Caryn McAllister', codes: m.parseCodes('92626 x1'), privateService: 'Speech' }, { name: 'Abby Ramage', discipline: 'PT', mainDoctor: 'Caryn McAllister', codes: m.parseCodes('97110 x1') }];
const up = m.applyCodeSheet(old);
check('an existing roster: codes replaced, main doctor and private service kept', m.formatCodes(up.providers[0].codes) === '92523, 92507, 92526, 97535 x2 (59)' && up.providers[0].mainDoctor === 'Caryn McAllister' && up.providers[0].privateService === 'Speech');
check('someone not on the sheet is untouched', JSON.stringify(up.providers[1]) === JSON.stringify(old[1]));
check('nobody is listed twice', new Set(up.providers.map((p) => m.normalizeName(p.name))).size === up.providers.length);
check('"Private" typed in the codes box is kept when the roster is saved', m.makeProvider({ name: 'A B', codes: 'Private' }).privateOnly === true && !m.makeProvider({ name: 'A B', codes: '97112 x2' }).privateOnly);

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
// Three providers that day, one already on the calendar.
const three = [pt28, ot, plan('Eileen McGonegal', '12/28/2026')];
const read = (therapy) => ({ ...caryn('Jane Fakename'), therapy });
check('three therapies, one there, not read → all held', run([caryn('Jane Fakename')], three) === 'hold,hold,hold');
check('…read as PT (GP) → OT and speech are booked', run([read('pt')], three) === 'already,book,book');
check('…read as OT (GO) → PT and speech are booked', run([read('ot')], three) === 'book,already,book');
check('…read as speech (GN) → PT and OT are booked', run([read('slp')], three) === 'book,book,already');
check('two there, both read → only the third is booked', run([read('pt'), read('slp')], three) === 'already,book,already');
check('two there, one unreadable → the readable one is settled, the rest held', run([read('pt'), caryn('Jane Fakename')], three) === 'already,hold,hold');
const PRIV = [{ name: 'Jane Fakename', status: 'private' }];
const threePriv = ['Nardeen Abdelsayed', 'Jessica Trujillo', 'Eileen McGonegal'].map((t) => plan(t, '12/28/2026', RULE, PRIV));
check('a private client: three identical visits, one there → exactly two are booked', run([caryn('Jane Fakename')], threePriv) === 'already,book,book');
const mixed = [pt28, plan('Ernie Bojorquez', '12/28/2026')];
check('PT and personal training, the private one there → PT is booked', run([read('private')], mixed) === 'book,already');
const { therapyOfEntry } = require(path.join(__dirname, '..', 'src', 'main', 'book'));
check('GP / GO / GN name the therapy', therapyOfEntry({ modifiers: ['GP', '', 'GP', '59'] }) === 'pt' && therapyOfEntry({ modifiers: ['go'] }) === 'ot' && therapyOfEntry({ modifiers: ['GN'] }) === 'slp');
check('two therapies on one appointment, or PT/OT codes with no modifier → can\'t tell', therapyOfEntry({ modifiers: ['GP', 'GO'] }) === null && therapyOfEntry({ labels: ['97112 Neuromuscular'] }) === null);
check('no code and no modifier → private; nothing read → can\'t tell', therapyOfEntry({ labels: ['Home Visit'] }) === 'private' && therapyOfEntry({}) === null);
check('a private visit with only a tagged entry there → held', run([caryn('Jane PT Fakename')], [priv]) === 'hold');
check('someone else on the calendar changes nothing', run([caryn('Mary Placeholder')], [ot]) === 'book');

console.log('# cancelled but still on the calendar');
const cx = { ...ot, cancel: { term: 'CX>24' } };
check('found under Caryn', cancelledStillBooked([caryn('Jane OT Fakename')], [cx], true).length === 1);
check('found under Heather, from before the change', cancelledStillBooked([heather('Jane Fakename')], [cx], true).length === 1);
check('her PT is never reported as the cancelled OT', cancelledStillBooked([caryn('Jane PT Fakename')], [cx], true).length === 0);

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
