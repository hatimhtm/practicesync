// People who left: hidden from Doctors & Codes, still recognized for old visits.
const m = require('../src/main/model');
const { planAppointments } = require('../src/main/automation');
let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) pass += 1; else fail += 1; console.log(`  ${ok ? '✓' : '✗'} ${name}`); };
const mk = (name, codes, mainDoctor = 'Main One') => m.makeProvider({ name, discipline: 'PT', mainDoctor, codes });
const mains = [{ name: 'Main One', code: 'GP' }];
const staff = [mk('Main One', '97112 x2'), mk('Nora Stay-Here', '97112 x2'), mk('Nora Gone', '97530 x1'), mk('Pat Left', '97110 x1')];

check('deleting someone lets a similar name take their visit (why we hide instead)', (m.matchProvider('Nora Gone', staff.filter((p) => p.name !== 'Nora Gone')).provider || {}).name === 'Nora Stay-Here');
const r = m.setInactive(staff, ['nora gone', 'Pat Left', 'Main One'], true, mains);
check('marks the people named', r.changed.join() === 'Nora Gone,Pat Left');
check('a main doctor is never hidden', !r.providers[0].inactive);
check('the list passed in is not changed', !staff.some((p) => p.inactive));
check('their visit still matches them, not the similar name', m.matchProvider('Nora Gone', r.providers).provider.name === 'Nora Gone');
const visit = [{ patientName: 'Test Client', doctorName: 'Nora Gone', date: '01/05/2027', time: '10:00 AM' }];
check('an old visit is planned exactly as before', JSON.stringify(planAppointments(visit, r.providers, mains)) === JSON.stringify(planAppointments(visit, staff, mains)));

const shown = r.providers.filter((p) => !p.inactive);
const saved = m.withInactive(shown.map(m.makeProvider), r.providers);
check('saving the page keeps the hidden people and their codes', saved.length === 4 && saved.filter((p) => p.inactive).length === 2 && m.formatCodes(saved.find((p) => p.name === 'Pat Left').codes) === m.formatCodes(staff[3].codes));
const typed = m.withInactive([...shown, mk('Pat Left', '97112 x1')], r.providers);
check('someone typed in again is active, once', typed.filter((p) => p.name === 'Pat Left').length === 1 && !typed.find((p) => p.name === 'Pat Left').inactive);
const back = m.setInactive(r.providers, ['Pat Left'], false);
check('bringing someone back restores them unchanged', JSON.stringify(back.providers[3]) === JSON.stringify(staff[3]));
check('the flag survives being normalized', m.makeProvider(r.providers[2]).inactive === true);
check('merging a new built-in roster keeps them hidden', m.mergeRoster(r.providers, staff).providers.filter((p) => p.inactive).length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
