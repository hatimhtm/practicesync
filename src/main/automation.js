'use strict';

const { matchProvider, therapyOf, billingProviderFor, isSelfPay, isSelfPayClient, clientFor, parseCodeBank, patientCodesFor, formatServices, cancellationOf } = require('./model');
const liveEngine = require('./liveEngine');

/** Trim + drop blanks + drop case-insensitive duplicates, keeping first seen. */
function dedupeMods(list) {
  const seen = new Set(); const out = [];
  for (const m of list) {
    const v = String(m == null ? '' : m).trim();
    const k = v.toUpperCase();
    if (!v || seen.has(k)) continue;
    seen.add(k); out.push(v);
  }
  return out;
}

/**
 * The automation engine: read REAL visits from Practice Fusion (the user's
 * existing browser session), decide each appointment from the doctor roster,
 * then create them in SimplePractice. Live data only — there is no simulated
 * mode. `dryRun` reads-and-plans without booking (used to verify before going).
 */

/* --------------------------- Practice Fusion (read) --------------------------- */
async function readVisits({ count = 6, live = {}, patientNames = [], date = '', onStep }) {
  const r = await liveEngine.pullVisits({
    userDataDir: live.userDataDir,
    profileDir: live.profileDir,
    url: live.pfUrl,
    selectors: live.pfSelectors,
    limit: count,
    patientNames,
    date,
    onStep,
  });
  if (!r.ok) return { ok: false, visits: [], error: r.error };
  // Every appointment read off the day's schedule is booked on the chosen date;
  // fill in the run date for any row that didn't carry its own.
  const visits = (r.visits || []).map((v) => ({ ...v, date: v.date || date }));
  return { ok: true, visits };
}

/* ------------------------- SimplePractice (create) --------------------------- */
async function createAppointment({ appointment, live = {}, onStep }) {
  if (live.spMode === 'enterprise') {
    // API path: drops in once Enterprise API access is confirmed.
    return { ok: false, error: 'SimplePractice Enterprise API is not connected yet.' };
  }
  return liveEngine.createAppointmentLive({
    userDataDir: live.userDataDir,
    profileDir: live.profileDir,
    url: live.spUrl,
    selectors: live.spSelectors,
    appointment,
    onStep,
  });
}

/**
 * Turn raw visits into planned appointments using the roster (doctor → main
 * doctor + codes). Unmatched doctors are flagged for the user, never guessed.
 */
function visitKey(v) {
  return [v.patientName, v.date, v.doctorName].map((s) => String(s || '').trim().toLowerCase()).join('|');
}

/** PT / OT / SLP for a big-doctor code, for messages. */
const DISC_LABEL = { GP: 'PT', GO: 'OT', GN: 'SLP' };

function planAppointments(visits, providers, mainDoctors = [], selfPayClients = [], clientPayers = [], singleBilling = null) {
  return visits.map((v) => {
    // A patient we searched for but couldn't open / had nothing to read — surface
    // it clearly, never guess.
    if (v.notFound || v.noVisits) {
      return {
        patientName: v.patientName, date: v.date || '', doctorName: v.doctorName || '',
        matched: false, mainDoctor: null, mainCode: '', codes: [], services: [],
        confidence: 0, cancel: { kind: 'none', term: '', status: '' },
        reason: v.noVisits ? 'found, but no visits could be read (check the Practice Fusion screen was taught right)' : 'patient not found in Practice Fusion',
        key: visitKey(v),
      };
    }
    const { provider, confidence, reason } = matchProvider(v.doctorName, providers);
    const therapy = provider ? therapyOf(provider, mainDoctors) : { code: '', doctor: null };
    const mainCode = therapy.code;
    // The therapist's standard lines = code + units + modifiers (the big doctor's
    // 2-letter code first, then any per-code modifier like 59).
    const standard = provider ? (provider.codes || []).map((c) => ({
      code: c.code,
      units: c.units || 1,
      // Doctor code (GP/GO/GN) first, then the code's own modifiers — but DEDUPED
      // (case-insensitively) so a modifier the mapping repeats, or that equals the
      // doctor code, is written to ONE box, not several.
      modifiers: dedupeMods([...(mainCode ? [mainCode] : []), ...((c.modifiers) || [])]),
    })) : [];
    // The client payer list decides first: Private → self-pay, Insurance → codes.
    // Unlisted clients: self-pay if the appointment TYPE says so, OR the patient is
    // on the "always self-pay" override list. (Contracted clients are dropped
    // before planning — see sync.js.)
    const client = clientFor(v.patientName, clientPayers);
    const payer = client ? normPayerLocal(client.status) : '';
    let selfPay = payer === 'private' ? true
      : payer === 'insurance' ? false
      : (isSelfPay(v.type) || isSelfPayClient(v.patientName, selfPayClients));
    // Private pay the office SAID (client list or a private line), not a guess
    // from the appointment type: such a visit never takes an insurance record or code.
    let privateDefinite = payer === 'private';
    // The patient's own code list (from the practice's payer sheet) beats the
    // therapist's standard codes; a "$" line or a service name ("Jade: Massage")
    // makes that therapist's visits private, with that service.
    let services = standard;
    let codeSource = 'standard';
    let privateService = '';
    let serviceFrom = '';
    const warnings = [];
    const bank = client && client.codes ? parseCodeBank(client.codes) : [];
    if (provider && bank.length) {
      const pick = patientCodesFor(bank, provider, mainCode);
      const disc = DISC_LABEL[mainCode] || provider.discipline || '';
      if (pick.entry && pick.entry.private) {
        selfPay = true;
        privateDefinite = true;
        codeSource = 'patient';
        if (pick.entry.service) { privateService = pick.entry.service; serviceFrom = 'client'; }
      } else if (payer === 'private') {
        // A private client's codes are never used; their lines only name services.
      } else if (pick.entry) {
        services = pick.entry.codes.map((c) => ({ code: c.code, units: c.units || 1, modifiers: c.modifiers.slice() }));
        codeSource = pick.source;
        if (pick.source === 'discipline') warnings.push(`${provider.name} isn't on ${v.patientName}'s code list — used the ${disc} codes listed for ${pick.entry.names.join('/')} (${formatServices(pick.entry.codes)})`);
      } else if (!selfPay) {
        warnings.push(`${provider.name} isn't on ${v.patientName}'s code list — used ${provider.name}'s standard codes (${formatServices(standard) || 'none'})`);
      }
    }
    // A therapist who never bills insurance (trainers, massage, stretch): private pay,
    // even for an insured client — unless the client's own list gives them codes.
    if (provider && provider.privateOnly && codeSource !== 'patient') {
      selfPay = true;
      privateDefinite = true;
      services = [];
      codeSource = 'standard';
      warnings.length = 0;
    }
    // Private pay with no service on the client's line: the therapist's own
    // private-pay service (Doctors & Codes), e.g. Jade → Massage.
    if (selfPay && !privateService && provider && provider.privateService) { privateService = provider.privateService; serviceFrom = 'therapist'; }
    return {
      patientName: v.patientName,
      date: v.date,
      time: v.time || '',
      doctorName: v.doctorName,
      type: v.type || '',
      // Cancelled in Practice Fusion? (CX>24 / Therapist CX are never added, CX<24 is.)
      cancel: cancellationOf(v),
      // A client who isn't on the Clients list yet (only once there IS a list):
      // the office is reminded to add them with their codes.
      newClient: !client && Array.isArray(clientPayers) && clientPayers.length > 0,
      // Self-pay (private pay): no CPT codes; the service is the client line's or
      // the therapist's private-pay service, else the client's preset in SimplePractice.
      selfPay,
      privateDefinite,
      privateService,
      serviceFrom,
      // The therapist's own private-pay service, for a visit SimplePractice's
      // preset turns out to be private (a client who isn't on the list).
      therapistService: provider ? (provider.privateService || '') : '',
      payer,
      patientId: client && client.id ? String(client.id) : '',
      therapist: provider ? provider.name : (v.doctorName || ''),
      discipline: provider ? (DISC_LABEL[mainCode] || provider.discipline || '') : '',
      codeSource,
      warnings,
      matched: Boolean(provider),
      // Booked under this provider; rosterDoctor is the main doctor for their therapy,
      // where their visits were booked before everyone moved to one provider.
      mainDoctor: provider ? billingProviderFor(v.date, provider.mainDoctor, singleBilling) : null,
      rosterDoctor: therapy.doctor,
      mainCode,
      codes: provider ? provider.codes : [],
      // Self-pay lines are preset in SimplePractice, so we never impose CPT services.
      services: selfPay ? [] : services,
      // The codes this visit would carry if SimplePractice shows it's insurance
      // (preset service with a code) — used only when the plan guessed private.
      insuranceServices: provider && payer !== 'private' && !(provider.privateOnly && privateDefinite) ? services : [],
      confidence,
      reason: provider ? undefined : (reason || 'not recognized'),
      key: visitKey(v),
    };
  });
}

/**
 * One full sync. In `dryRun` (the Test Mode default), it plans everything and
 * reports what it WOULD create without writing — the safety check before the
 * fully-automatic live runs.
 *
 * @returns {Promise<{ok:boolean, dryRun:boolean, planned:Array, created:number, unmatched:number, error?:string}>}
 */
async function runSync({ providers = [], mainDoctors = [], count = 6, dryRun = true, live = {}, bookedKeys = [], patientNames = [], date = '', singleBilling = null, onStep } = {}) {
  const say = (m) => { try { if (typeof onStep === 'function') onStep(m); } catch {} };
  const read = await readVisits({ count, live, patientNames, date, onStep });
  if (!read.ok) return { ok: false, dryRun, planned: [], created: 0, unmatched: 0, skipped: 0, error: read.error, bookedKeys };

  // De-duplication applies to real bookings (not a dry run): never book a visit
  // we've already booked on a previous/scheduled run.
  const dedup = !dryRun;
  const already = new Set(bookedKeys);
  const newlyBooked = [];

  const planned = planAppointments(read.visits, providers, mainDoctors, [], [], singleBilling);
  const bookable = planned.filter((p) => p.matched).length;
  if (!dryRun && bookable) say(`Booking ${bookable} appointment${bookable === 1 ? '' : 's'} in SimplePractice…`);
  let created = 0;
  let skipped = 0;
  let failed = 0;
  for (const appt of planned) {
    if (!appt.matched) { say(`Skipped ${appt.patientName || 'a visit'} — ${appt.reason || 'doctor not recognized'}`); continue; }
    if (dedup && already.has(appt.key)) { appt.status = 'duplicate'; skipped += 1; say(`${appt.patientName} on ${appt.date} — already booked, skipping`); continue; }
    if (dryRun) { appt.status = 'would-book'; created += 1; continue; }

    const res = await createAppointment({ appointment: appt, live, onStep });
    appt.createdOk = res.ok;
    if (res.ok) {
      appt.status = 'booked';
      if (res.warning) { appt.warning = res.warning; say(`⚠ ${appt.patientName}: ${res.warning}`); }
      created += 1;
      if (dedup) { already.add(appt.key); newlyBooked.push(appt.key); }
    } else {
      appt.status = 'failed';
      appt.error = res.error;
      failed += 1;
    }
  }
  const unmatched = planned.filter((p) => !p.matched).length;
  return { ok: true, dryRun, planned, created, unmatched, skipped, failed, bookedKeys: dedup ? [...already] : bookedKeys, newlyBooked };
}

function normPayerLocal(t) {
  const x = String(t || '').trim().toLowerCase();
  return /^contract/.test(x) ? 'contracted' : /^insur/.test(x) ? 'insurance' : /^(private|self)/.test(x) ? 'private' : '';
}

module.exports = { runSync, planAppointments, readVisits, createAppointment, DISC_LABEL };
