'use strict';

const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

/**
 * Settings store for the PracticeFusion → SimplePractice automation.
 *
 * No login passwords are stored: the automation reuses the user's EXISTING
 * browser session, so there's nothing secret to keep here except an optional
 * cloud-AI key (encrypted via Keychain) for the non-default providers.
 */

const DEFAULTS = {
  mainDoctors: [],          // the 3 main doctors (display names)
  providers: [],            // roster: [{ name, mainDoctor, codes:[] }]
  rosterText: '',           // raw text the user typed (kept so they can re-edit)
  aiProvider: 'auto',       // 'auto' (smartest available) | 'apple' | 'ollama' | 'none'
  setupVersion: 0,          // bumped to force re-setup after an update
  // Live connection (the only mode — validated on the client's Mac):
  pfUrl: '',                // Practice Fusion dashboard URL
  pfSelectors: null,        // taught via Teach Mode: { rowSelector, nameSelector, dateSelector, doctorSelector }
  spUrl: '',                // SimplePractice appointment page URL
  spSelectors: null,        // taught: { newApptButton, mainDoctorField, dateField, codeField, saveButton }
  spMode: 'standard',       // 'standard' (screen automation) | 'enterprise' (API)
  chromeProfileDir: 'Default',
  chromeUserDataDir: '',    // blank → liveEngine uses its own dedicated automation profile (runs alongside the user's Chrome; no force-quit)
  patientNames: [],         // legacy search model only: patients looked up by NAME
  runDate: '',              // the day to read off the Practice Fusion schedule (YYYY-MM-DD)
  syncDaysAhead: 7,         // automatic runs sync a rolling window: today … today+N-1
  spFieldOverrides: null,   // first-run capture: SimplePractice field selectors not present in the demo
  selfPayClients: [],       // patients that are ALWAYS self-pay, regardless of appointment type
  clientPayers: [],         // [{ name, status: 'private'|'insurance'|'contracted', id?, codes? }] — decides billing + codes per client (codes = one "Therapist: codes" line each)
  billingVersion: 0,        // one-time billing migrations applied (2 = Oct 2026 codes + payer list)
  rosterSeeded: false,      // whether the built-in doctor roster was pre-loaded on first run
  // Every visit is booked under one provider in SimplePractice (from: a start date, or '' = always); each
  // therapist keeps their main doctor in the roster (it decides PT/OT/speech codes).
  singleBilling: { enabled: true, provider: 'Caryn McAllister', from: '' },
  singleBillingVersion: 0,  // one-time updates applied (1 = always, no start date)
  codeSheetVersion: 0,      // the practice's "Therapist general codes" sheet applied (1 = Dec 2026)
  rosterVersion: 0,         // the practice's roster sheet merged in (3 = Oct 2026 "Billing Providers")
  bookedKeys: [],           // visit keys already booked, so live runs never double-book
  chartReview: null,        // last chart review: { at, results:[{ patientName, items:[9 checks] }] }
  chartFollowUps: [],       // chart-review follow-ups, tracked until resolved
  // Notes follow-up: Seen visits need a note within 24 hours; reminders go to each
  // therapist (to notesTestTo while notesTestMode is on).
  notesCheck: null,         // last check: { at, start, end, trigger, notes:[{ date, time, patientName, therapist, note, dueAt, overdue }] }
  unbilled: null,           // last Unbilled visits check: { at, start, end, rows:[missing visits], look:[to check], checked, billed, … }
  unbilledRemoved: [],      // visits the office took off that list: they stay off in later checks
  patientCheck: null,       // last Patient Check: { patientName, start, end, rows:[visit by visit, both systems], counts, … }
  notesDaily: false,        // run the check automatically every day at notesDailyTime
  notesDailyTime: '17:30',
  notesLookbackDays: 7,     // the daily check covers today and the days before it
  notesTestMode: true,
  notesTestTo: 'nabil@highqualityhometherapy.com',
  therapistEmails: {},      // { 'Therapist name': 'email' }
  chartIds: {},             // notes check: a client's Practice Fusion chart id (by a hashed name), learned once, so later runs open the chart directly
  staff: [],                // [{ id, name, role, email, enabled }] — who the reminders go to; enabled = send to them automatically
  notesCc: '',              // copied (CC) on every reminder — e.g. the office manager
  notesEmailLog: [],        // reminders sent (newest first)
  notesLastDailyRun: '',    // YYYY-MM-DD the daily check last finished
  notesLastDailyError: null,
  bookedVisits: [],         // [{ key, at }] every visit saved in SimplePractice by this Mac — never booked twice
  workflows: [],            // recorded workflows: [{ id, name, steps:[...], createdAt }]
  schedule: 'off',          // 'off' | '6h' | 'daily'
  lastRun: null,
  lastResult: null,
  setupComplete: false,
  alertOnMissingPatient: true, // desktop notification when a patient can't be found in SimplePractice (agency/org rows never trigger this)
  alerts: [],               // visits a sync couldn't book (or booked to check): [{ id, kind, patientName, therapist, discipline, billingProvider, date, reason, at }], newest first
  // Email alerts — same approach as the practice's Hope Reminder app: sends
  // through the agency's OWN mailbox (no third-party email service). The SMTP
  // username + app password live only in creds.bin (see setCreds); everything
  // here is non-secret.
  emailAlertsEnabled: false,
  alertEmailRecipients: '', // free-typed: comma/semicolon/space/newline separated
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  emailLastSentAt: null,
  emailLastError: null,
  emailLastErrorAt: null,
};

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}
function aiKeyPath() {
  return path.join(app.getPath('userData'), 'ai-key.bin');
}
function credsPath() {
  return path.join(app.getPath('userData'), 'creds.bin');
}

function load() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(patch) {
  const next = { ...load(), ...patch };
  const dir = path.dirname(settingsPath());
  fs.mkdirSync(dir, { recursive: true });
  const tmp = settingsPath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8'); // atomic write
  fs.renameSync(tmp, settingsPath());
  return next;
}

/** Optional cloud-AI key (encrypted at rest via macOS Keychain). */
function setAIKey(plaintext) {
  if (!plaintext) { try { fs.unlinkSync(aiKeyPath()); } catch {} return; }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage unavailable.');
  fs.writeFileSync(aiKeyPath(), safeStorage.encryptString(plaintext), { mode: 0o600 });
}
function getAIKey() {
  try {
    const buf = fs.readFileSync(aiKeyPath());
    return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : '';
  } catch { return ''; }
}
function hasAIKey() {
  try { return fs.statSync(aiKeyPath()).size > 0; } catch { return false; }
}

/**
 * Site logins, encrypted at rest via the macOS Keychain (safeStorage). Stored as
 * one JSON blob: { practiceFusion:{username,password}, simplePractice:{email,password},
 * smtp:{username,password} }. `smtp` is the sending mailbox for missing-patient
 * email alerts (same approach as the practice's Hope Reminder app: the agency's
 * own Gmail/iCloud/SMTP mailbox, app password only ever kept here — never in
 * settings.json, never sent anywhere but that one SMTP server).
 * Only the engine ever reads the plaintext; the UI only learns whether each is set.
 */
function setCreds(obj) {
  const cur = getCreds();
  // Only what was typed replaces what's saved: the password boxes are empty after
  // every save, and saving again with them empty used to erase the password.
  const typed = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => typeof v === 'string' && v.trim() !== ''));
  const next = {
    practiceFusion: { ...cur.practiceFusion, ...typed(obj.practiceFusion) },
    simplePractice: { ...cur.simplePractice, ...typed(obj.simplePractice) },
    smtp: { ...cur.smtp, ...typed(obj.smtp) },
  };
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('This Mac\'s Keychain didn\'t let the app save it. Quit Hope Billing Assistant, open it again, and click "Always Allow" when macOS asks about "Hope Assistant Safe Storage".');
  }
  fs.writeFileSync(credsPath(), safeStorage.encryptString(JSON.stringify(next)), { mode: 0o600 });
  return next;
}
function getCreds() {
  try {
    const buf = fs.readFileSync(credsPath());
    const obj = JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : '{}');
    return { practiceFusion: obj.practiceFusion || {}, simplePractice: obj.simplePractice || {}, smtp: obj.smtp || {} };
  } catch { return { practiceFusion: {}, simplePractice: {}, smtp: {} }; }
}
/** What the UI is allowed to know: which logins are filled (never the secrets). */
function credsStatus() {
  const c = getCreds();
  return {
    pf: !!(c.practiceFusion.username && c.practiceFusion.password),
    sp: !!(c.simplePractice.email && c.simplePractice.password),
    pfUsername: c.practiceFusion.username || '',
    spEmail: c.simplePractice.email || '',
    smtp: !!(c.smtp.username && c.smtp.password),
    smtpUsername: c.smtp.username || '',
    smtpPasswordSaved: !!c.smtp.password,
    pfPasswordSaved: !!c.practiceFusion.password,
    spPasswordSaved: !!c.simplePractice.password,
  };
}

module.exports = { load, save, setAIKey, getAIKey, hasAIKey, setCreds, getCreds, credsStatus, DEFAULTS };
