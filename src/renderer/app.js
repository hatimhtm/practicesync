'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let settings = {};
let draftProviders = []; // providers parsed/edited but not yet saved (codes held as text)
let draftMains = [];     // main doctors [{name, code}]
let clients = [];        // client payer list [{name, status}] (Clients screen)

// Local mirror of model.formatCodes (renderer can't require main-process modules).
function formatCodes(codes) {
  if (typeof codes === 'string') return codes;
  return (codes || []).map((c) => {
    let s = c.code || '';
    if (c.units && c.units !== 1) s += ' x' + c.units;
    if (c.modifiers && c.modifiers.length) s += ' (' + c.modifiers.join(',') + ')';
    return s;
  }).join(', ');
}
function normMain(m) { return typeof m === 'string' ? { name: m, code: '' } : { name: m.name || '', code: m.code || '' }; }

/* ------------------------------ navigation ------------------------------ */
function showView(name) {
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.dataset.view !== name));
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.view === name));
}
$$('.nav-item').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]');
  if (g) showView(g.dataset.goto);
});

/* -------------------------------- helpers ------------------------------- */
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 2800);
}
function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
const SCHEDULE_LABEL = { off: 'Off', '6h': 'Every 6 hours', daily: 'Daily' };

const draftOf = (p) => ({ name: p.name, discipline: p.discipline || '', mainDoctor: p.mainDoctor, codes: p.privateOnly ? 'Private' : formatCodes(p.codes), privateService: p.privateService || '' });

/* ------------------------------ load state ------------------------------ */
async function refresh() {
  settings = await window.api.getSettings();
  if (typeof refreshCreds === 'function') refreshCreds();
  const providers = (settings.providers || []).filter((p) => !p.inactive);

  // Version (so a screenshot always shows which build is running)
  if ($('#appVersion')) $('#appVersion').textContent = 'v' + (settings.appVersion || '?');

  // Overview
  $('#ovDoctors').textContent = String(providers.length);
  $('#ovMode').textContent = (settings.pfSelectors && settings.spSelectors) ? 'Connected ✓' : 'Not set up';
  $('#ovSchedule').textContent = SCHEDULE_LABEL[settings.schedule] || 'Off';

  const r = settings.lastResult;
  if (r && r.ok) {
    $('#statusIcon').textContent = '✅';
    $('#statusTitle').textContent = `${r.created} appointment${r.created === 1 ? '' : 's'} ${r.dryRun ? 'found (read-only)' : 'booked'}`;
    $('#statusSub').textContent = `${fmtTime(r.at)}${r.unmatched ? ` · ${r.unmatched} doctor(s) not recognized` : ''}`;
  } else if (r && !r.ok) {
    $('#statusIcon').textContent = '⚠️';
    $('#statusTitle').textContent = 'Last sync needs attention';
    $('#statusSub').textContent = r.error || 'Something went wrong.';
  } else {
    $('#statusIcon').textContent = '—';
    $('#statusTitle').textContent = 'No sync yet';
    $('#statusSub').textContent = 'Add your doctors, then run a test sync.';
  }

  // Doctors & Codes
  $('#rosterText').value = settings.rosterText || '';
  clients = (settings.clientPayers || []).slice();
  renderClients();
  renderChartReview();
  renderNotes();
  renderUnbilled();
  renderPatient();
  nfRefreshMatch();
  if (!draftMains.length) draftMains = (settings.mainDoctors || []).map(normMain);
  if (!draftProviders.length && providers.length) {
    draftProviders = providers.map(draftOf);
  }
  renderInactive();
  renderSingleBilling();
  renderMains();
  renderProviders();

  // Connection (live only)
  $('#pfUrl').value = settings.pfUrl || '';
  $('#spUrl').value = settings.spUrl || '';
  if ($('#pfDate')) $('#pfDate').value = settings.runDate || '';
  setPill($('#pfTaught'), settings.pfSelectors);
  setPill($('#spTaught'), settings.spSelectors);
  $$('#spModeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.val === (settings.spMode || 'standard')));

  // AI
  $('#aiProvider').value = settings.aiProvider || 'auto';
  renderAIState();
  detectAndShowEngines();

  // Schedule
  const sched = settings.schedule || 'off';
  $$('#scheduleSeg button').forEach((b) => b.classList.toggle('active', b.dataset.val === sched));
  if ($('#syncDaysAhead') && document.activeElement !== $('#syncDaysAhead')) $('#syncDaysAhead').value = settings.syncDaysAhead || 7;
  const alertMissing = settings.alertOnMissingPatient !== false ? 'on' : 'off';
  $$('#alertMissingSeg button').forEach((b) => b.classList.toggle('active', b.dataset.val === alertMissing));
  renderSchedule(sched, r);

  // Email alerts
  const emailOn = settings.emailAlertsEnabled ? 'on' : 'off';
  $$('#emailAlertsSeg button').forEach((b) => b.classList.toggle('active', b.dataset.val === emailOn));
  if ($('#emailRecipients') && document.activeElement !== $('#emailRecipients')) $('#emailRecipients').value = settings.alertEmailRecipients || '';
  if ($('#smtpHost') && document.activeElement !== $('#smtpHost')) $('#smtpHost').value = settings.smtpHost || 'smtp.gmail.com';
  if ($('#smtpPort') && document.activeElement !== $('#smtpPort')) $('#smtpPort').value = settings.smtpPort || 465;
  if ($('#emailStatusSub')) {
    $('#emailStatusSub').textContent = settings.emailLastError
      ? `Last error (${fmtTime(settings.emailLastErrorAt)}): ${settings.emailLastError}`
      : (settings.emailLastSentAt ? `Last sent ${fmtTime(settings.emailLastSentAt)} ✓` : 'No email sent yet.');
  }
}

/* schedule status cards */
const SCHED_NOTE = {
  off: 'Off — Hope Billing Assistant runs only when you press <strong>Sync now</strong>.',
  '6h': 'Runs automatically every 6 hours, plus whenever you press Sync now.',
  daily: 'Runs automatically once a day, plus whenever you press Sync now.',
};
function renderSchedule(sched, lastResult) {
  if ($('#scheduleNote')) $('#scheduleNote').innerHTML = SCHED_NOTE[sched] || SCHED_NOTE.off;
  const last = $('#schedLast'); const lastSub = $('#schedLastSub'); const next = $('#schedNext');
  if (last) {
    if (lastResult && lastResult.at) {
      last.textContent = fmtTime(lastResult.at);
      lastSub.textContent = lastResult.ok
        ? `${lastResult.created || 0} booked${lastResult.unmatched ? ` · ${lastResult.unmatched} unrecognized` : ''}`
        : 'needs attention';
    } else { last.textContent = 'No runs yet'; lastSub.textContent = ''; }
  }
  if (next) {
    if (sched === 'off') next.textContent = 'Only when you press Sync now';
    else {
      const ms = sched === '6h' ? 6 * 3600e3 : 24 * 3600e3;
      const base = settings.lastRun ? Date.parse(settings.lastRun) : Date.now();
      next.textContent = fmtTime(new Date(base + ms).toISOString());
    }
  }
}

/* ----------------------------- doctors & codes -------------------------- */
function mainsFromInput() {
  return draftMains.map((m) => m.name).filter(Boolean);
}
// One provider for everyone, from a date (the roster's main doctors stay as they are).
function renderSingleBilling() {
  const r = settings.singleBilling || {};
  $$('#sbSeg button').forEach((b) => b.classList.toggle('active', (b.dataset.val === 'on') === !!r.enabled));
  const names = [...new Set([r.provider, ...(settings.mainDoctors || []).map((m) => normMain(m).name)].filter(Boolean))];
  $('#sbProvider').innerHTML = names.map((n) => `<option value="${escapeHtml(n)}" ${n === r.provider ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('');
  if (document.activeElement !== $('#sbFrom')) $('#sbFrom').value = r.from || '';
  const day = r.from ? new Date(`${r.from}T00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) : '';
  $('#sbStatus').textContent = r.enabled && r.provider ? (day ? `Visits from ${day} on are booked under ${r.provider}.` : `Every visit is booked under ${r.provider}.`) : 'Off: each visit is booked under its therapist\'s main doctor.';
}
async function saveSingleBilling(patch) {
  settings = await window.api.saveSettings({ singleBilling: { ...(settings.singleBilling || {}), ...patch } });
  renderSingleBilling();
  toast('Saved.');
}
$$('#sbSeg button').forEach((b) => b.addEventListener('click', () => saveSingleBilling({ enabled: b.dataset.val === 'on' })));
$('#sbProvider').addEventListener('change', () => saveSingleBilling({ provider: $('#sbProvider').value }));
$('#sbFrom').addEventListener('change', () => saveSingleBilling({ from: $('#sbFrom').value }));

function renderMains() {
  const wrap = $('#mainList');
  wrap.innerHTML = '';
  $('#mainGridHead').classList.toggle('hidden', !draftMains.length);
  draftMains.forEach((m, i) => {
    const row = document.createElement('div');
    row.className = 'main-row';
    row.innerHTML = `
      <input type="text" class="main-name" data-i="${i}" value="${escapeHtml(m.name)}" placeholder="e.g. Caryn McAllister" />
      <input type="text" class="main-code" data-i="${i}" value="${escapeHtml(m.code)}" maxlength="3" placeholder="GP" />
      <button class="btn prov-del main-del" data-i="${i}" title="Remove">✕</button>`;
    wrap.appendChild(row);
  });
  $$('.main-name').forEach((el) => el.addEventListener('input', () => { draftMains[+el.dataset.i].name = el.value; renderProviders(); }));
  $$('.main-code').forEach((el) => el.addEventListener('input', () => { draftMains[+el.dataset.i].code = el.value.toUpperCase(); }));
  $$('.main-del').forEach((el) => el.addEventListener('click', () => { draftMains.splice(+el.dataset.i, 1); renderMains(); renderProviders(); }));
}
$('#addMainBtn').addEventListener('click', () => { draftMains.push({ name: '', code: '' }); renderMains(); });
function renderProviders() {
  const wrap = $('#providerList');
  wrap.innerHTML = '';
  const mains = mainsFromInput();
  const has = draftProviders.length > 0;
  $('#saveRosterBtn').classList.toggle('hidden', !has);
  $('#rosterGridHead').classList.toggle('hidden', !has);

  draftProviders.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'roster-row';
    const opts = ['', ...mains].map((m) => `<option value="${escapeHtml(m)}"${m === p.mainDoctor ? ' selected' : ''}>${escapeHtml(m || '— choose —')}</option>`).join('');
    row.innerHTML = `
      <input type="text" class="prov-name" data-i="${i}" value="${escapeHtml(p.name)}" placeholder="e.g. Dr. Alan Patel" />
      <input type="text" class="prov-disc" data-i="${i}" value="${escapeHtml(p.discipline || '')}" placeholder="PT / OT / SLP" />
      <select class="prov-main" data-i="${i}">${opts}</select>
      <input type="text" class="prov-codes" data-i="${i}" value="${escapeHtml(formatCodes(p.codes))}" placeholder="${p.codes && p.codes.length ? '' : 'none'}" />
      <input type="text" class="prov-private" data-i="${i}" value="${escapeHtml(p.privateService || '')}" placeholder="keep preset" title="The SimplePractice service this therapist's private-pay visits are booked as. Blank: the client's preset service." />
      <button class="btn prov-del" data-i="${i}" title="Remove this doctor">✕</button>`;
    wrap.appendChild(row);
  });

  $$('.prov-name').forEach((el) => el.addEventListener('input', () => { draftProviders[+el.dataset.i].name = el.value; }));
  $$('.prov-disc').forEach((el) => el.addEventListener('input', () => { draftProviders[+el.dataset.i].discipline = el.value; }));
  $$('.prov-main').forEach((el) => el.addEventListener('change', () => { draftProviders[+el.dataset.i].mainDoctor = el.value; }));
  $$('.prov-codes').forEach((el) => el.addEventListener('input', () => { draftProviders[+el.dataset.i].codes = el.value; }));
  $$('.prov-private').forEach((el) => el.addEventListener('input', () => { draftProviders[+el.dataset.i].privateService = el.value; }));
  $$('.prov-del').forEach((el) => el.addEventListener('click', () => { draftProviders.splice(+el.dataset.i, 1); renderProviders(); }));
}

// People who left: hidden from the grid, kept for their old visits.
function renderInactive() {
  const gone = (settings.providers || []).filter((p) => p.inactive).sort((a, b) => a.name.localeCompare(b.name));
  $('#inactiveBox').classList.toggle('hidden', !gone.length);
  $('#inactiveCount').textContent = `${gone.length} inactive (hidden)`;
  $('#inactiveList').innerHTML = gone.map((p) => `<button class="nf-chip" data-back="${escapeHtml(p.name)}">Bring back ${escapeHtml(p.name)}</button>`).join('');
  $$('#inactiveList [data-back]').forEach((b) => b.addEventListener('click', () => markInactive([b.dataset.back], false)));
}
async function markInactive(names, inactive) {
  const r = await window.api.setInactive(names, inactive);
  // Only these rows change in the grid; edits not saved yet on other rows stay.
  if (inactive) draftProviders = draftProviders.filter((d) => !r.changed.includes(d.name));
  settings = await window.api.getSettings();
  if (!inactive) draftProviders.push(...(settings.providers || []).filter((p) => r.changed.includes(p.name)).map(draftOf));
  await refresh();
  toast(inactive ? `${r.changed.length} taken out of Doctors & Codes.` : `${r.changed.join(', ')} is back on Doctors & Codes.`);
}
$('#addDoctorBtn').addEventListener('click', () => { draftProviders.push({ name: '', discipline: '', mainDoctor: '', codes: '', privateService: '' }); renderProviders(); });


$('#interpretBtn').addEventListener('click', async () => {
  const text = $('#rosterText').value.trim();
  if (!text) { toast('Paste your doctor list first.'); return; }
  $('#interpretBtn').disabled = true;
  $('#interpretBtn').textContent = 'Interpreting…';
  const res = await window.api.parseRoster(text);
  $('#interpretBtn').disabled = false;
  $('#interpretBtn').textContent = 'Interpret with AI';
  draftProviders = (res.providers || []).map((p) => ({ name: p.name, discipline: p.discipline || '', mainDoctor: p.mainDoctor, codes: p.privateOnly ? 'Private' : formatCodes(p.codes), privateService: p.privateService || '' }));
  // Fold in any detected big-doctor 2-letter codes (e.g. "under Heather - GO").
  if (res.mainCodeHints) {
    for (const [name, code] of Object.entries(res.mainCodeHints)) {
      let m = draftMains.find((x) => x.name === name);
      if (!m) { m = { name, code: '' }; draftMains.push(m); }
      if (!m.code) m.code = code;
    }
    renderMains();
  }
  renderProviders();
  $('#parseEngine').textContent = `Read ${draftProviders.length} doctor(s) using ${res.engine}.` + (res.unparsed && res.unparsed.length ? ` Couldn't read: ${res.unparsed.join(' / ')}` : '');
  toast(`Found ${draftProviders.length} doctor(s) — review and save.`);
});

async function loadFullRoster() {
  await window.api.loadDemo();
  draftProviders = [];
  draftMains = [];
  await refresh();
  toast('Full roster loaded — review and press Save doctors.');
}
$('#loadDemoBtn').addEventListener('click', loadFullRoster);
$('#loadRosterBtn').addEventListener('click', loadFullRoster);

/* -------------------------------- clients ------------------------------- */
// Each client's payer type decides booking: insurance → codes, private → Self Pay
// record (just save), contracted → never added to SimplePractice. Saved straight to
// this Mac's settings on every change.
const PAYER_LABEL = { insurance: 'Insurance', private: 'Private', contracted: 'Contracted' };
let clientFilter = 'all';
let clientEditIdx = -1; // -1 = adding a new client

function normPayer(t) {
  t = String(t || '').trim().toLowerCase();
  return /^contract/.test(t) ? 'contracted' : /^insur/.test(t) ? 'insurance' : /^(private|self)/.test(t) ? 'private' : '';
}
// Format-independent name key (mirrors model.sameName): "Doe, Jane" = "jane doe".
function clientKey(n) {
  return String(n || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
}
function parsePayers(text) {
  const ok = [], bad = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const m = /^(.*?)[\s,;:\t-]+(private|self[\s-]?pay|insurance|contracted?)\s*$/i.exec(line);
    if (m && m[1].trim()) ok.push({ name: m[1].trim(), status: normPayer(m[2]) }); else bad.push(line);
  }
  return { ok, bad };
}
// The payer sheet: Patient ID, Patient Name, Payer Type, Insurance Code Bank.
// Comma- or tab-separated (a CSV download, or rows copied from the sheet), with
// quoted cells that may hold several lines (one therapist per line).
function parseDelimited(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : ',';
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}
/** The payer sheet's rows → { ok:[{id,name,status,codes}], bad:[...], sheet:true }, or null if it isn't one. */
/** A file that isn't rows of text (a PDF or Excel file renamed .csv, a printout): what it is and
 *  what to download instead, or '' when it reads as text. */
const SHEET_FIX = 'In Google Sheets, open the patient tab and choose File → Download → Comma Separated Values (.csv), then choose that file here. (Print and PDF don\'t work.)';
function notASheet(text) {
  const s = String(text || '');
  if (s.startsWith('%PDF')) return `This file is a PDF of the sheet, not a CSV, even if its name ends in .csv. ${SHEET_FIX}`;
  if (s.startsWith('PK')) return `This file is an Excel or Numbers file, not a CSV. ${SHEET_FIX}`;
  if (/[\u0000-\u0008\u000e-\u001a�]/.test(s.slice(0, 4000))) return `This file isn't a CSV. ${SHEET_FIX}`;
  return '';
}
function parseSheet(text) {
  const rows = parseDelimited(text);
  if (!rows.length) return null;
  // The header is usually the first row; a title row or two above it is fine.
  let at = -1, head = [], iName = -1, iPayer = -1;
  for (let i = 0; i < Math.min(rows.length, 10) && at < 0; i++) {
    head = rows[i].map((c) => String(c).trim().toLowerCase());
    iName = head.findIndex((h) => /name/.test(h));
    iPayer = head.findIndex((h) => /payer|status/.test(h));
    if (iName >= 0 && iPayer >= 0) at = i;
  }
  if (at < 0) return null;
  const col = (re) => head.findIndex((h) => re.test(h));
  const iId = col(/\bid\b|patient id/), iCodes = col(/code/);
  const ok = [], bad = [];
  for (const r of rows.slice(at + 1)) {
    const name = String(r[iName] || '').trim().replace(/\s+/g, ' ');
    if (!name) continue;
    const status = normPayer(r[iPayer]);
    if (!status) { bad.push(`${name} — payer type "${String(r[iPayer] || '').trim() || 'blank'}"`); continue; }
    const codes = iCodes >= 0 ? String(r[iCodes] || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('\n') : undefined;
    ok.push({ id: iId >= 0 ? String(r[iId] || '').trim() : '', name, status, ...(codes !== undefined ? { codes } : {}) });
  }
  return { ok, bad, sheet: true };
}
/** Who a client's code list names, for the table ("Caryn, Jessica/Danielle"). */
function codeSummary(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const re = /([A-Za-z][A-Za-z'’.-]*(?:\s*\/\s*[A-Za-z][A-Za-z'’.-]*|\s+[A-Za-z][A-Za-z'’.-]*){0,3})\s*:/g;
    let m; while ((m = re.exec(line))) out.push(m[1].replace(/\s*\/\s*/g, '/').trim());
  }
  return out.join(', ');
}

function payerBadge(status) {
  return `<span class="payer-badge payer-${status}">${PAYER_LABEL[status] || status}</span>`;
}
async function saveClients(msg) {
  clients.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  await window.api.saveSettings({ clientPayers: clients });
  renderClients();
  loadAlerts(); // a new client's reminder goes once they're on the list
  if (msg) toast(msg);
}

function renderClients() {
  const n = { insurance: 0, private: 0, contracted: 0 };
  clients.forEach((c) => { if (c.status in n) n[c.status] += 1; });
  $('#statInsurance').textContent = n.insurance;
  $('#statPrivate').textContent = n.private;
  $('#statContracted').textContent = n.contracted;
  $('#clientsCount').textContent = clients.length || '';
  $$('#clientFilter button').forEach((b) => b.classList.toggle('active', b.dataset.filter === clientFilter));
  $$('.payer-stat').forEach((b) => b.classList.toggle('active', b.dataset.filter === clientFilter));

  const q = clientKey($('#clientSearch').value);
  const rows = clients
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => (clientFilter === 'all' || c.status === clientFilter)
      && (!q || q.split(' ').every((t) => clientKey(c.name).includes(t) || String(c.id || '').includes(t))));
  $('#clientRows').innerHTML = rows.map(({ c, i }) => `
    <tr data-i="${i}">
      <td class="client-id">${escapeHtml(c.id || '')}</td>
      <td class="client-name">${escapeHtml(c.name)}</td>
      <td>${payerBadge(c.status)}</td>
      <td class="client-codes" title="${escapeHtml(c.codes || '')}">${c.status === 'contracted' ? '' : escapeHtml(codeSummary(c.codes)) || (c.status === 'insurance' ? '<span class="muted">standard codes</span>' : '')}</td>
      <td class="client-row-actions">
        <button class="btn btn-sm client-edit" data-i="${i}">Edit</button>
        <button class="btn btn-sm client-del" data-i="${i}" title="Remove client">Remove</button>
      </td>
    </tr>`).join('');
  const empty = $('#clientEmpty');
  empty.classList.toggle('hidden', rows.length > 0);
  empty.innerHTML = !clients.length
    ? '<strong>No clients yet</strong><span>Add clients one at a time, or import your whole list at once.</span>'
    : '<strong>No matching clients</strong><span>Try a different name or filter.</span>';
  $('.client-table').classList.toggle('hidden', rows.length === 0);

  $$('.client-edit').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openClientModal(+b.dataset.i); }));
  $$('#clientRows tr').forEach((r) => r.addEventListener('dblclick', () => openClientModal(+r.dataset.i)));
  $$('.client-del').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    const c = clients[+b.dataset.i];
    if (!confirm(`Remove ${c.name} from the client list?\n\nTheir visits will then be booked by appointment type.`)) return;
    clients.splice(+b.dataset.i, 1);
    await saveClients(`Removed ${c.name}.`);
  }));
}

function setClientFilter(f) { clientFilter = (clientFilter === f && f !== 'all') ? 'all' : f; renderClients(); }
$$('#clientFilter button').forEach((b) => b.addEventListener('click', () => setClientFilter(b.dataset.filter)));
$$('.payer-stat').forEach((b) => b.addEventListener('click', () => setClientFilter(b.dataset.filter)));
$('#clientSearch').addEventListener('input', renderClients);

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }
function modalError(id, msg) { const e = $(id); e.textContent = msg || ''; e.classList.toggle('hidden', !msg); }

function openClientModal(i = -1, prefillName = '') {
  clientEditIdx = i;
  const c = i >= 0 ? clients[i] : { name: prefillName, status: '', id: '', codes: '' };
  $('#clientModalTitle').textContent = i >= 0 ? 'Edit Client' : 'Add Client';
  $('#clientSave').textContent = i >= 0 ? 'Save Changes' : 'Add Client';
  $('#clientName').value = c.name;
  $('#clientId').value = c.id || '';
  $('#clientCodes').value = c.codes || '';
  $$('input[name="clientPayer"]').forEach((r) => { r.checked = r.value === c.status; });
  modalError('#clientErr', '');
  openModal('#clientModal');
  setTimeout(() => $('#clientName').focus(), 30);
}
$('#addClientBtn').addEventListener('click', () => openClientModal(-1));
/** From a "new client" reminder on Alerts: the Clients screen, with the Add dialog filled in. */
function addClientFromAlert(name) {
  showView('clients');
  const at = clients.findIndex((c) => clientKey(c.name) === clientKey(name));
  openClientModal(at, at >= 0 ? '' : name);
}
$('#clientCancel').addEventListener('click', () => closeModal('#clientModal'));
$('#clientSave').addEventListener('click', async () => {
  const name = $('#clientName').value.trim().replace(/\s+/g, ' ');
  const picked = $$('input[name="clientPayer"]').find((r) => r.checked);
  if (!name) return modalError('#clientErr', 'Enter the client\'s full name.');
  if (!picked) return modalError('#clientErr', 'Choose a payer type.');
  const dup = clients.findIndex((c, j) => j !== clientEditIdx && clientKey(c.name) === clientKey(name));
  if (dup >= 0) return modalError('#clientErr', `${clients[dup].name} is already on the list. Edit that entry instead.`);
  const id = $('#clientId').value.trim();
  const codes = $('#clientCodes').value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('\n');
  if (id) {
    const sameId = clients.findIndex((c, j) => j !== clientEditIdx && String(c.id || '') === id);
    if (sameId >= 0) return modalError('#clientErr', `Patient ID ${id} already belongs to ${clients[sameId].name}.`);
  }
  const entry = { ...(clientEditIdx >= 0 ? clients[clientEditIdx] : {}), name, status: picked.value, id, codes };
  if (clientEditIdx >= 0) clients[clientEditIdx] = entry; else clients.push(entry);
  closeModal('#clientModal');
  await saveClients(clientEditIdx >= 0 ? `Saved ${name}.` : `Added ${name} as ${PAYER_LABEL[entry.status]}.`);
});

$('#importClientsBtn').addEventListener('click', () => {
  $('#importText').value = '';
  $('#importFileName').textContent = '';
  modalError('#importErr', '');
  openModal('#importModal');
  setTimeout(() => $('#importText').focus(), 30);
});
$('#importCancel').addEventListener('click', () => closeModal('#importModal'));
$('#importFileBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const text = await file.text();
  $('#importFileName').textContent = file.name;
  const wrong = notASheet(text);
  // Never fill the box with a PDF's insides: say what the file is and what to choose instead.
  $('#importText').value = wrong ? '' : text;
  modalError('#importErr', wrong);
});
$('#importSave').addEventListener('click', async () => {
  const text = $('#importText').value;
  const wrong = notASheet(text);
  if (wrong) return modalError('#importErr', wrong);
  const sheet = parseSheet(text);
  const { ok, bad } = sheet || parsePayers(text);
  if (bad.length) {
    return modalError('#importErr', sheet
      ? `${bad.length} row${bad.length === 1 ? '' : 's'} had a payer type that isn't Insurance, Private Pay or Contract Agency. First one: ${bad[0]}`
      : `${bad.length} line${bad.length === 1 ? '' : 's'} couldn't be read. Each line needs a name followed by Private, Insurance or Contracted. First one: "${bad[0]}"`);
  }
  if (!ok.length) return modalError('#importErr', 'Choose a file or paste at least one client.');
  let added = 0, updated = 0;
  for (const e of ok) {
    // Match by Patient ID first (a renamed client keeps their ID), then by name.
    let j = e.id ? clients.findIndex((c) => String(c.id || '') === e.id) : -1;
    if (j < 0) j = clients.findIndex((c) => clientKey(c.name) === clientKey(e.name));
    if (j >= 0) {
      const before = JSON.stringify(clients[j]);
      clients[j] = { ...clients[j], ...e, id: e.id || clients[j].id || '' };
      if (JSON.stringify(clients[j]) !== before) updated += 1;
    } else { clients.push(e); added += 1; }
  }
  closeModal('#importModal');
  await saveClients(`Imported: ${added} added, ${updated} updated.`);
});

// Esc closes, Enter submits (not inside the import textarea), click outside closes.
document.addEventListener('keydown', (e) => {
  const open = ['#clientModal', '#importModal'].find((id) => !$(id).classList.contains('hidden'));
  if (!open) return;
  if (e.key === 'Escape') closeModal(open);
  else if (e.key === 'Enter' && open === '#clientModal') { e.preventDefault(); $('#clientSave').click(); }
});
['#clientModal', '#importModal'].forEach((id) => $(id).addEventListener('mousedown', (e) => { if (e.target === $(id)) closeModal(id); }));

$('#saveRosterBtn').addEventListener('click', async () => {
  const mains = draftMains.filter((m) => m.name.trim());
  await window.api.saveRoster({ mainDoctors: mains, providers: draftProviders, rosterText: $('#rosterText').value });
  await refresh();
  toast('Doctors saved.');
  // If we're mid-setup, snap straight back to the DOCTORS step of the tutorial
  // (role-indexed so it survives step reordering — not a hardcoded number).
  if (inSetup) openOnboarding(OB.indexOf('doctors'));
});

/* -------------------------------- overview ------------------------------ */
$('#syncNowBtn').addEventListener('click', async () => {
  // Guard: never let a real booking run before setup is complete & screens taught.
  if (!settings.pfSelectors || !settings.spSelectors) {
    toast('Finish setup (Teach both screens) first.');
    openOnboarding();
    return;
  }
  if ((settings.providers || []).length === 0) {
    toast('Add your doctors first.');
    showView('doctors');
    return;
  }
  $('#syncNowBtn').disabled = true;
  $('#syncNowBtn').textContent = 'Syncing…';
  const res = await window.api.runNow();
  $('#syncNowBtn').disabled = false;
  $('#syncNowBtn').textContent = 'Sync now';
  if (res && res.ok) toast(`Booked ${res.created} appointment(s)${res.unmatched ? `, ${res.unmatched} unmatched` : ''}.`);
  else toast(res && res.error ? res.error : 'Sync failed.');
  refresh();
});

/* ------------------------------ test mode ------------------------------- */
function renderSyncResult(container, res) {
  container.classList.remove('hidden');
  if (!res || !res.ok) {
    container.innerHTML = `<div class="result"><h3>Couldn't run ⚠️</h3><p class="muted">${escapeHtml(res && res.error ? res.error : 'Unknown error')}</p></div>`;
    return;
  }
  const statusCell = (a) => {
    if (!a.matched) return `<span class="map-review">${escapeHtml(a.reason || 'not recognized')}</span>`;
    if (a.status === 'duplicate') return '↩ already booked';
    if (a.status === 'failed') return `<span class="map-review" title="${escapeHtml(a.error || '')}">failed</span>`;
    if (a.status === 'would-book' || res.dryRun) return 'would book';
    if (a.status === 'booked') return a.warning ? `<span class="map-review" title="${escapeHtml(a.warning)}">✓ booked ⚠</span>` : '✓ booked';
    return '—';
  };
  const svcText = (a) => (a.services && a.services.length)
    ? a.services.map((s) => `${s.code}${s.units && s.units !== 1 ? ' ×' + s.units : ''}${s.modifiers && s.modifiers.length ? ' [' + s.modifiers.join(',') + ']' : ''}`).join(', ')
    : formatCodes(a.codes);
  const mainCell = (a) => a.matched ? `${escapeHtml(a.mainDoctor)}${a.mainCode ? ` <span class="muted">(${escapeHtml(a.mainCode)})</span>` : ''}` : '<span class="map-review">—</span>';
  const rows = (res.planned || []).map((a) => `
    <tr class="${a.matched ? '' : 'row-unmatched'}">
      <td>${escapeHtml(a.date)}</td>
      <td>${escapeHtml(a.patientName)}</td>
      <td>${escapeHtml(a.doctorName)}</td>
      <td>${mainCell(a)}</td>
      <td>${escapeHtml(svcText(a))}</td>
      <td>${statusCell(a)}</td>
    </tr>`).join('');
  const bookedLabel = res.dryRun ? 'Would book' : 'Booked';
  const banner = res.dryRun
    ? '<div class="map-note">Read-only check — these are your <strong>real</strong> visits from Practice Fusion. Nothing was booked.</div>'
    : '<div class="map-note" style="color:var(--good);background:rgba(52,211,153,0.1);border-color:rgba(52,211,153,0.25)">✓ Booked into SimplePractice.</div>';
  container.innerHTML = `
    <div class="result">
      ${banner}
      <div class="stat-row">
        <div class="stat"><div class="stat-num good">${res.created}</div><div class="stat-lbl">${bookedLabel}</div></div>
        <div class="stat"><div class="stat-num muted">${res.unmatched}</div><div class="stat-lbl">Unrecognized</div></div>
        ${res.skipped ? `<div class="stat"><div class="stat-num muted">${res.skipped}</div><div class="stat-lbl">Already booked</div></div>` : ''}
        ${res.failed ? `<div class="stat"><div class="stat-num">${res.failed}</div><div class="stat-lbl">Failed</div></div>` : ''}
        <div class="stat"><div class="stat-num">${(res.planned || []).length}</div><div class="stat-lbl">Visits read</div></div>
      </div>
      <table class="appt-table">
        <thead><tr><th>Date</th><th>Patient</th><th>Diagnosing doctor</th><th>Main doctor</th><th>Codes (units · modifiers)</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ------------------------------ connection ------------------------------ */
let demoCount = 10;
// Split a textarea/line of patient names into a clean list (newline or comma).
function parsePatientNames(raw) {
  return String(raw || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
}
function setPill(el, taught) {
  el.textContent = taught ? 'set up ✓' : 'needs setup';
  el.className = 'pill ' + (taught ? 'pill-good' : 'pill-todo');
}
$$('#spModeSeg button').forEach((b) => b.addEventListener('click', async () => {
  await window.api.saveSettings({ spMode: b.dataset.val });
  await refresh();
  toast(b.dataset.val === 'enterprise' ? 'Enterprise (API) selected.' : 'Standard (screen automation) selected.');
}));
$$('#demoCountSeg button').forEach((b) => b.addEventListener('click', () => {
  demoCount = parseInt(b.dataset.val, 10) || 10;
  $$('#demoCountSeg button').forEach((x) => x.classList.toggle('active', x === b));
}));
async function teachScreen(target, urlSel) {
  const url = $(urlSel).value.trim();
  if (!url) { toast('Enter the page address first.'); return; }
  await window.api.saveSettings(target === 'pf' ? { pfUrl: url } : { spUrl: url });
  toast('Opening the page — click each field as prompted…');
  const res = await window.api.teach(target, url);
  if (res && res.ok) {
    let extra = res.captureCount ? ` · ${res.captureCount} screenshots saved (folder opened)` : '';
    if (target === 'pf' && res.inference) {
      extra += res.inference.ok
        ? ` · found ${res.inference.matched} appointment${res.inference.matched === 1 ? '' : 's'} on the day ✓`
        : ' · ⚠ couldn’t detect the repeating appointments — open the Schedule to a day WITH appointments and teach again';
    }
    toast(`Screen set up ✓${extra}`);
  } else toast(res && res.error ? res.error : 'Teach Mode could not run here.');
  refresh();
}
$('#teachPf').addEventListener('click', () => teachScreen('pf', '#pfUrl'));
$('#teachSp').addEventListener('click', () => teachScreen('sp', '#spUrl'));
/* ---- Demo-account sync: logins (Keychain) + date-range run with live log ---- */
async function refreshCreds() {
  try {
    const st = await window.api.credsStatus();
    if ($('#pfUser') && !$('#pfUser').value) $('#pfUser').value = st.pfUsername || '';
    if ($('#spUser') && !$('#spUser').value) $('#spUser').value = st.spEmail || '';
    setCredPill($('#credsPf'), st.pf, 'PF login saved', 'PF needs login');
    setCredPill($('#credsSp'), st.sp, 'SP login saved', 'SP needs login');
    if ($('#smtpUser') && !$('#smtpUser').value) $('#smtpUser').value = st.smtpUsername || '';
    setCredPill($('#emailStatusPill'), st.smtp, 'Email set up', 'Not set up');
    // Say when a password is saved — an empty box doesn't mean there's none.
    const saved = (id, yes) => { if ($(id)) $(id).placeholder = yes ? 'Saved — type a new one to replace it' : '••••••••'; };
    saved('#smtpPass', st.smtpPasswordSaved);
    saved('#pfPass', st.pfPasswordSaved);
    saved('#spPass', st.spPasswordSaved);
  } catch {}
}
function setCredPill(el, ok, goodText, todoText) {
  if (!el) return;
  el.textContent = ok ? goodText : todoText;
  el.className = 'pill ' + (ok ? 'pill-good' : 'pill-todo');
}
if ($('#saveCredsBtn')) $('#saveCredsBtn').addEventListener('click', async () => {
  const creds = {
    practiceFusion: { username: $('#pfUser').value.trim(), password: $('#pfPass').value },
    simplePractice: { email: $('#spUser').value.trim(), password: $('#spPass').value },
  };
  const r = await window.api.saveCreds(creds);
  if (r && r.ok) { $('#pfPass').value = ''; $('#spPass').value = ''; toast('Logins saved (encrypted) ✓'); refreshCreds(); }
  else toast(r && r.error ? r.error : 'Could not save logins.');
});

/* ----------------------------- email alerts ------------------------------ */
$$('#emailAlertsSeg button').forEach((b) => b.addEventListener('click', async () => {
  await window.api.saveSettings({ emailAlertsEnabled: b.dataset.val === 'on' });
  await refresh();
  toast(b.dataset.val === 'on' ? 'Email alerts enabled.' : 'Email alerts disabled.');
}));
if ($('#saveEmailBtn')) $('#saveEmailBtn').addEventListener('click', async () => {
  await window.api.saveSettings({
    alertEmailRecipients: $('#emailRecipients').value,
    smtpHost: $('#smtpHost').value.trim() || 'smtp.gmail.com',
    smtpPort: parseInt($('#smtpPort').value, 10) || 465,
  });
  const smtpUser = $('#smtpUser').value.trim();
  const smtpPass = $('#smtpPass').value.replace(/\s+/g, '');
  if (smtpUser && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpUser)) { toast('The sending email doesn\'t look right.'); return; }
  if (smtpUser || smtpPass) {
    const r = await window.api.saveCreds({ smtp: { username: smtpUser, password: smtpPass } });
    if (!(r && r.ok)) { toast(r && r.error ? r.error : 'Could not save the email account.'); return; }
    $('#smtpPass').value = '';
  }
  toast(smtpPass ? 'Email settings and the new app password saved ✓ — press Send test email to check.' : 'Email settings saved ✓ (the saved app password was kept)');
  refreshCreds();
  await refresh();
});
if ($('#testEmailBtn')) $('#testEmailBtn').addEventListener('click', async () => {
  const btn = $('#testEmailBtn');
  btn.disabled = true; btn.textContent = 'Sending…';
  const r = await window.api.emailTest();
  btn.disabled = false; btn.textContent = 'Send test email';
  toast(r && r.ok ? 'Test email sent ✓ check your inbox.' : (r && r.error ? r.error : 'Could not send the test email.'));
  await refresh();
});

function appendSyncLog(text) {
  const log = $('#syncLog'); if (!log) return;
  log.classList.remove('hidden');
  const line = document.createElement('div'); line.textContent = text;
  log.appendChild(line); log.scrollTop = log.scrollHeight;
}
if (window.api.onLiveStep) window.api.onLiveStep((s) => { if (s && s.reset) $('#syncLog') && ($('#syncLog').innerHTML = ''); if (s && s.text) appendSyncLog(s.text); });

async function runSyncFlow(save, btn) {
  const start = $('#syncStart') && $('#syncStart').value;
  const end = $('#syncEnd') && $('#syncEnd').value;
  if (!start) { toast('Pick a From date first.'); return; }
  const buttons = [$('#syncDryBtn'), $('#syncBookBtn')];
  buttons.forEach((b) => b && (b.disabled = true));
  const label = btn.textContent; btn.textContent = save ? 'Booking…' : 'Reading…';
  if ($('#syncLog')) $('#syncLog').innerHTML = '';
  const res = await window.api.syncRun({ start, end: end || start, save });
  buttons.forEach((b) => b && (b.disabled = false));
  btn.textContent = label;
  if ($('#syncResult')) {
    $('#syncResult').classList.remove('hidden');
    $('#syncResult').innerHTML = res && res.ok
      ? `<div class="ob-result">${save ? 'Booked' : 'Would book'} <b>${res.booked || 0}</b> · ${res.skipped || 0} already there${res.failed ? ` · <b>${res.failed} couldn’t book</b>` : ''}${res.unmatched ? ` · ${res.unmatched} unrecognized` : ''}</div>`
      : `<div class="ob-note">${(res && res.error) || 'Sync failed.'}</div>`;
  }
}
if ($('#syncDryBtn')) $('#syncDryBtn').addEventListener('click', (e) => runSyncFlow(false, e.target));
if ($('#syncBookBtn')) $('#syncBookBtn').addEventListener('click', (e) => runSyncFlow(true, e.target));

if ($('#captureFieldsBtn')) $('#captureFieldsBtn').addEventListener('click', async (e) => {
  const btn = e.target; const old = btn.textContent;
  btn.disabled = true; btn.textContent = 'Opening SimplePractice…';
  if ($('#syncLog')) $('#syncLog').innerHTML = '';
  const r = await window.api.captureFields();
  btn.disabled = false; btn.textContent = old;
  const pill = $('#captureStatus');
  if (pill) {
    pill.style.display = '';
    pill.textContent = r && r.ok ? `Saved “${r.folder}” to your Desktop ✓` : (r && r.error ? r.error : 'Capture stopped');
    pill.className = 'pill ' + (r && r.ok ? 'pill-good' : 'pill-todo');
  }
  if (r && r.ok) toast(`Saved to your Desktop — send me the “${r.folder}” folder.`);
});

/* ------------------------------- AI engine ------------------------------ */
const PROVIDER_LABEL = { auto: 'Smart (auto)', apple: 'Apple Intelligence', ollama: 'Local Gemma', none: 'Built-in' };
function renderAIState() {
  const p = settings.aiProvider || 'auto';
  const el = $('#aiState');
  el.textContent = PROVIDER_LABEL[p] || 'Smart (auto)';
  el.className = 'pill pill-safe';
}
// Ask the main process what's installed/running and show it, plus a one-line
// summary of what Smart mode will actually use.
function engineRow(name, ok, detail, active) {
  return `<div class="engine-row"><span class="seg-dot ${ok ? 'on' : ''}"></span><b>${escapeHtml(name)}</b>`
    + (active ? ' <span class="pill pill-good" style="padding:1px 8px;font-size:10px">active</span>' : '')
    + ` <span class="muted">— ${escapeHtml(detail)}</span></div>`;
}
async function detectAndShowEngines() {
  const box = $('#engineStatus');
  if (box) box.textContent = 'Checking what’s available on this Mac…';
  const e = await window.api.detectEngines();
  // Mirror ai.js 'auto' order (local model → Apple Intelligence → built-in).
  const active = e.ollama.available ? 'ollama' : (e.apple ? 'apple' : 'builtin');
  const rows = [
    engineRow('Apple Intelligence', e.apple, e.apple ? 'on-device' : 'needs an M-series Mac on macOS 26', active === 'apple'),
    engineRow('Local Gemma 4', e.ollama.available, e.ollama.available ? 'on-device' : 'not detected (install Ollama to enable)', active === 'ollama'),
    engineRow('Built-in matcher', true, 'always available, fully offline', active === 'builtin'),
  ];
  if (box) box.innerHTML = rows.join('');
  const picked = active === 'ollama' ? 'Local Gemma 4 (on-device)'
    : (active === 'apple' ? 'Apple Intelligence (on-device)' : 'the built-in matcher');
  $('#appleNote').textContent = `Smart mode uses the best engine on this Mac — currently ${picked}. Most people never need to change this.`;
}
$('#aiProvider').addEventListener('change', () => { settings.aiProvider = $('#aiProvider').value; renderAIState(); });
$('#saveAI').addEventListener('click', async () => {
  const provider = $('#aiProvider').value;
  const res = await window.api.setAI({ provider });
  toast(res && res.ok === false ? res.error : 'AI engine saved.');
  await refresh();
});

/* ------------------------------- schedule ------------------------------- */
$$('#scheduleSeg button').forEach((b) => b.addEventListener('click', async () => {
  await window.api.saveSettings({ schedule: b.dataset.val });
  await refresh();
  toast('Schedule updated.');
}));
if ($('#syncDaysAhead')) $('#syncDaysAhead').addEventListener('change', async (e) => {
  const n = Math.max(1, Math.min(31, parseInt(e.target.value, 10) || 7));
  e.target.value = n;
  await window.api.saveSettings({ syncDaysAhead: n });
  toast(`Will sync the next ${n} day${n === 1 ? '' : 's'} on each run.`);
});
$$('#alertMissingSeg button').forEach((b) => b.addEventListener('click', async () => {
  await window.api.saveSettings({ alertOnMissingPatient: b.dataset.val === 'on' });
  await refresh();
  toast(b.dataset.val === 'on' ? 'You\'ll be notified when a visit isn\'t booked.' : 'Notifications off — Alerts still lists every visit.');
}));

/* ------------------------------ test drive ------------------------------ */
let demoRunning = false;
async function runTestDrive(sourceUrl, colA, colB) {
  if (demoRunning) return;
  const url = String(sourceUrl || '').trim();
  if (!url) { toast('Paste a web page address or pick a preset.'); return; }
  demoRunning = true;
  const btn = $('#demoRunBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Running… watch Chrome'; }
  $$('#demoPresets button').forEach((b) => (b.disabled = true));
  const res = await window.api.runSiteDemo({ sourceUrl: url, colA: colA || 'Item', colB: colB || 'Detail', rows: 6 });
  if (btn) { btn.disabled = false; btn.textContent = '▶ Run the test drive'; }
  $$('#demoPresets button').forEach((b) => (b.disabled = false));
  demoRunning = false;
  if (!res || !res.ok) toast(res && res.error ? res.error : 'The test drive could not run.');
}
$$('#demoPresets button').forEach((b) => b.addEventListener('click', () => {
  $('#demoUrl').value = b.dataset.url;
  runTestDrive(b.dataset.url, b.dataset.a, b.dataset.b);
}));
$('#demoRunBtn').addEventListener('click', () => runTestDrive($('#demoUrl').value, 'Item', 'Detail'));

window.api.onDemoStep((s) => {
  if (!s) return;
  const log = $('#demoLog'); const card = $('#demoCard');
  if (!log || !card) return;
  if (s.reset) { log.innerHTML = ''; card.classList.remove('hidden'); showView('test'); }
  const prev = log.querySelector('.live-line.cur'); if (prev) prev.classList.remove('cur');
  const line = document.createElement('div');
  line.className = 'live-line' + (s.done ? '' : ' cur');
  line.innerHTML = `<span class="t">${fmtClock(s.at)}</span><span>${escapeHtml(s.text || '')}</span>`;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
});

/* --------------------------- record a workflow -------------------------- */
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }
function recDesc(e) {
  if (e.type === 'navigate') return '🌐 Opened ' + escapeHtml(hostOf(e.url));
  if (e.type === 'click') return '🖱 Clicked ' + escapeHtml(e.label || e.selector || 'something');
  if (e.type === 'input') return '⌨️ Typed “' + escapeHtml(e.value || '') + '” into ' + escapeHtml(e.label || 'a field');
  return escapeHtml(e.type || '');
}
let recReviewItems = []; // events from the last recording (with .keep)

function recLogLine(logSel, text, cls) {
  const log = $(logSel); if (!log) return;
  const prev = log.querySelector('.live-line.cur'); if (prev) prev.classList.remove('cur');
  const line = document.createElement('div');
  line.className = 'live-line' + (cls ? ' ' + cls : '');
  line.innerHTML = `<span class="t">${fmtClock(new Date().toISOString())}</span><span>${text}</span>`;
  log.appendChild(line); log.scrollTop = log.scrollHeight;
}

$('#recStartBtn').addEventListener('click', async () => {
  const res = await window.api.recordStart({ startUrl: $('#recUrl').value.trim() });
  if (!res || !res.ok) { toast(res && res.error ? res.error : 'Could not start recording.'); return; }
  $('#recLog').innerHTML = '';
  $('#recStartCard').classList.add('hidden');
  $('#recReviewCard').classList.add('hidden');
  $('#recLiveCard').classList.remove('hidden');
  toast('Recording — do your task in the Chrome window, then press Stop.');
});

$('#recStopBtn').addEventListener('click', async () => {
  const res = await window.api.recordStop();
  $('#recLiveCard').classList.add('hidden');
  $('#recStartCard').classList.remove('hidden');
  if (!res || !res.ok) { toast(res && res.error ? res.error : 'Nothing was recording.'); return; }
  recReviewItems = (res.events || []).map((e) => ({ ...e, keep: true }));
  renderRecReview();
  $('#recReviewCard').classList.remove('hidden');
  if (!recReviewItems.length) toast('No actions were captured — try again and click/type in the Chrome window.');
});

function renderRecReview() {
  const wrap = $('#recReview'); wrap.innerHTML = '';
  recReviewItems.forEach((e, i) => {
    if (e.type === 'flag') return;
    const row = document.createElement('label');
    row.className = 'rec-row';
    row.innerHTML = `<input type="checkbox" data-i="${i}" ${e.keep ? 'checked' : ''} />`
      + `<span class="rec-desc">${e.flagged ? '<span class="rec-star">★</span> ' : ''}${recDesc(e)}</span>`;
    wrap.appendChild(row);
  });
  $$('#recReview input[type="checkbox"]').forEach((c) => c.addEventListener('change', () => { recReviewItems[+c.dataset.i].keep = c.checked; }));
}

$('#recSaveBtn').addEventListener('click', async () => {
  const steps = recReviewItems.filter((e) => e.keep && e.type !== 'flag').map((e) => ({ type: e.type, selector: e.selector, value: e.value, url: e.url, label: e.label }));
  if (!steps.length) { toast('Keep at least one step first.'); return; }
  const name = $('#recName').value.trim() || 'Untitled workflow';
  const res = await window.api.recordSave({ name, steps });
  if (res && res.ok) {
    toast('Workflow saved ✓');
    $('#recReviewCard').classList.add('hidden');
    $('#recName').value = '';
    renderWorkflowList();
  } else toast('Could not save the workflow.');
});

async function renderWorkflowList() {
  const res = await window.api.recordList();
  const list = $('#recList'); list.innerHTML = '';
  const wfs = (res && res.workflows) || [];
  if (!wfs.length) { list.innerHTML = '<p class="muted" style="font-size:13px;margin:6px 0 0">No workflows yet — record one above.</p>'; return; }
  wfs.forEach((w) => {
    const stepCount = (w.steps || []).filter((s) => s.type !== 'flag').length;
    const row = document.createElement('div');
    row.className = 'wf-row';
    row.innerHTML = `<div class="wf-meta"><b>${escapeHtml(w.name)}</b><span class="muted"> · ${stepCount} step${stepCount === 1 ? '' : 's'}</span></div>`
      + `<div class="wf-actions"><button class="btn btn-primary wf-replay" data-id="${w.id}">▶ Replay</button><button class="btn wf-del" data-id="${w.id}" title="Delete">✕</button></div>`;
    list.appendChild(row);
  });
  $$('.wf-replay').forEach((b) => b.addEventListener('click', async () => {
    $('#recReplayLog').innerHTML = '';
    $('#recReplayCard').classList.remove('hidden');
    b.disabled = true;
    const res2 = await window.api.recordReplay({ id: b.dataset.id });
    b.disabled = false;
    if (!res2 || !res2.ok) toast(res2 && res2.error ? res2.error : 'Replay failed.');
  }));
  $$('.wf-del').forEach((b) => b.addEventListener('click', async () => { await window.api.recordDelete(b.dataset.id); renderWorkflowList(); }));
}

/* ------------------------------ alerts ------------------------------ */
const ALERT_LABEL = {
  unmatched: 'Not booked · therapist not recognized',
  client_not_found: 'Not booked · patient not found in SimplePractice',
  clinician: 'Not booked · billing provider couldn’t be set',
  failed: 'Not booked · couldn’t be saved',
  unverified: 'Not booked · calendar couldn’t be checked',
  possible_duplicate: 'Not booked · may already be on the calendar',
  cancel_unclear: 'Not booked · cancelled without CX>24, CX<24 or Therapist CX',
  cancelled_on_calendar: 'Cancelled · delete it in SimplePractice',
  record: 'Not booked · which SimplePractice record?',
  service: 'Not booked · private-pay service',
  codes: 'Not booked · codes',
  new_client: 'New client · add them with their codes',
  check: 'Booked · check it',
};
// Amber, not red: nothing failed, there's something to do.
const ALERT_TODO = new Set(['check', 'new_client']);
function renderAlertRows(alerts) {
  const list = $('#alertsList');
  const badge = $('#alertsBadge');
  if (badge) {
    badge.textContent = String(alerts.length);
    badge.classList.toggle('hidden', alerts.length === 0);
  }
  if (!list) return;
  if (!alerts.length) { list.innerHTML = '<p class="muted" style="font-size:13px;margin:6px 0 0">Nothing to look at — every visit the syncs read was booked.</p>'; return; }
  list.innerHTML = '';
  alerts.forEach((a) => {
    const kind = a.kind || 'client_not_found';
    const row = document.createElement('div');
    row.className = `alert-row alert-${ALERT_TODO.has(kind) ? 'check' : 'problem'}`;
    const who = [a.therapist, a.discipline && `(${a.discipline})`].filter(Boolean).join(' ');
    row.innerHTML = `<div class="alert-top"><span class="alert-kind">${escapeHtml(ALERT_LABEL[kind] || 'Needs a look')}</span><span class="muted">${a.date ? escapeHtml(a.date) + ' · ' : ''}found ${fmtTime(a.at)}</span></div>
      <div class="alert-who"><b>${escapeHtml(a.patientName || '(unnamed)')}</b>${who ? ` <span class="muted">—</span> ${escapeHtml(who)}` : ''}${a.billingProvider && kind !== 'unmatched' ? ` <span class="muted">· bills under ${escapeHtml(a.billingProvider)}</span>` : ''}</div>
      ${a.reason || kind === 'client_not_found' ? `<div class="alert-why">${escapeHtml(a.reason || 'Not found in SimplePractice\'s client search — nothing was booked.')}</div>` : ''}
      ${kind === 'new_client' ? '<div class="alert-actions"><button class="btn btn-sm alert-add-client">Add to Clients…</button></div>' : ''}`;
    const add = row.querySelector('.alert-add-client');
    if (add) add.addEventListener('click', () => addClientFromAlert(a.patientName || ''));
    list.appendChild(row);
  });
}
async function loadAlerts() {
  const alerts = (await window.api.alertsList()) || [];
  renderAlertRows(alerts);
}
if ($('#forgetBookingsBtn')) $('#forgetBookingsBtn').addEventListener('click', async () => {
  if (!confirm('Forget every booking this app remembers?\n\nOnly do this if appointments were deleted from SimplePractice on purpose. The calendar is still checked before anything is booked.')) return;
  await window.api.forgetBookings();
  toast('Earlier bookings forgotten.');
});
if ($('#alertsClearBtn')) $('#alertsClearBtn').addEventListener('click', async () => {
  await window.api.alertsClear();
  loadAlerts();
  toast('Alerts cleared.');
});
window.api.onAlertAdded(async () => { await loadAlerts(); toast('⚠️ Some visits need a look — see Alerts.'); });

window.api.onRecordEvent((s) => {
  if (!s) return;
  if (s.type === 'replay') {
    if (s.reset) $('#recReplayLog').innerHTML = '';
    recLogLine('#recReplayLog', escapeHtml(s.text || ''), s.done ? '' : 'cur');
    return;
  }
  if (s.type === 'flag') { recLogLine('#recLog', '<b>★ step marked</b>', ''); toast('Step marked ★'); return; }
  recLogLine('#recLog', recDesc(s), 'cur');
});

/* -------------------- onboarding (mandatory, gated) --------------------- */
const SETUP_VERSION = 4; // bump forces everyone through setup again after an update
// Steps by ROLE so inserting/reordering never breaks the gates.
const OB = ['welcome', 'permissions', 'doctors', 'pf', 'sp', 'verify'];
const OB_STEPS = OB.length;
let obStep = 0;
let obVerified = false; // a real read-only pull succeeded in the last step
let inSetup = false;    // true while the mandatory setup is active (can't escape it)

function obDots() {
  const w = $('#obProgress'); w.innerHTML = '';
  for (let i = 0; i < OB_STEPS; i++) { const d = document.createElement('div'); d.className = 'seg-dot' + (i <= obStep ? ' on' : ''); w.appendChild(d); }
}

// Each step's gate: can the user advance from `step`? Returns '' if allowed, else why-not.
function obGate(step) {
  const role = OB[step];
  if (role === 'doctors') {
    if (!(settings.providers || []).length) return 'Load your doctor list and press Save.';
    if (!(settings.mainDoctors || []).some((m) => (m.code || '').trim())) return 'Give each main doctor a 2-letter code (GP/GO/GN).';
    return '';
  }
  if (role === 'pf') return settings.pfSelectors ? '' : 'Show the Practice Fusion fields to continue.';
  if (role === 'sp') return settings.spSelectors ? '' : 'Show the SimplePractice fields to continue.';
  if (role === 'verify') return obVerified ? '' : 'Pull your real visits and confirm they look right.';
  return '';
}

function obShow(n) {
  obStep = Math.max(0, Math.min(OB_STEPS - 1, n));
  $$('.ob-step').forEach((s) => s.classList.toggle('hidden', Number(s.dataset.step) !== obStep));
  obDots();
  $('#obBack').disabled = obStep === 0;
  const last = obStep === OB_STEPS - 1;
  $('#obNext').textContent = last ? 'Finish' : 'Next';
  // gate the Next button
  const why = obGate(obStep);
  $('#obNext').disabled = !!why;
  $('#obGateMsg').textContent = why;
  // reflect taught state on the step pills
  const role = OB[obStep];
  if (role === 'pf') setPill($('#obPfTaught'), settings.pfSelectors);
  if (role === 'sp') setPill($('#obSpTaught'), settings.spSelectors);
}

function openOnboarding(step = 0) {
  inSetup = true;
  $('#obPfUrl').value = settings.pfUrl || '';
  $('#obSpUrl').value = settings.spUrl || '';
  obShow(step);
  $('#onboard').classList.remove('hidden');
}
async function finishOnboarding() {
  const verifyIdx = OB.indexOf('verify');
  if (obGate(verifyIdx)) { obShow(verifyIdx); return; } // safety: can't finish unverified
  await window.api.saveSettings({ setupComplete: true, setupVersion: SETUP_VERSION });
  inSetup = false;
  $('#onboard').classList.add('hidden');
  await refresh();
  toast("All set — Hope Billing Assistant is ready.");
}

$('#obBack').addEventListener('click', () => { $('#obError').classList.add('hidden'); obShow(obStep - 1); });
$('#obNext').addEventListener('click', () => { if (obGate(obStep)) return; $('#obError').classList.add('hidden'); if (obStep === OB_STEPS - 1) finishOnboarding(); else obShow(obStep + 1); });

// Step 1 — doctors
$('#obLoadDemo').addEventListener('click', async () => {
  await window.api.loadDemo();
  draftProviders = []; draftMains = [];
  await refresh();
  $('#obDoctorsOk').classList.remove('hidden');
  $('#obDoctorsOk').textContent = `✓ Loaded ${(settings.providers || []).length} doctors. Review them and press Save on the Doctors & Codes screen.`;
  obShow(obStep);
});
$('#obOpenDoctors').addEventListener('click', () => { $('#onboard').classList.add('hidden'); showView('doctors'); toast('Review your doctors and press Save — setup will continue automatically.'); });

// Step 3/4 — teach screens (inside the tutorial)
async function obTeach(target, urlSel, btn) {
  const url = $(urlSel).value.trim();
  if (!url) { toast('Paste the page address first.'); return; }
  $('#obError').classList.add('hidden');
  $(btn).disabled = true; $(btn).textContent = '→ Switch to Chrome & click each field…';
  toast('Switch to Chrome. Click the field the bar shows, then press “Next step”. You can re-click to fix a choice, or press Back.');
  const res = await window.api.teach(target, url);
  $(btn).disabled = false; $(btn).textContent = 'Open & show the fields';
  if (res && res.ok) {
    toast(`Got it ✓${res.captureCount ? ` · ${res.captureCount} screenshots saved` : ''}`);
  } else {
    // Show the exact reason, persistently, so it's never a silent no-op.
    const err = $('#obError');
    err.classList.remove('hidden');
    err.innerHTML = `<strong>Couldn't open Chrome.</strong> ${escapeHtml(res && res.error ? res.error : 'Unknown error.')}` +
      (res && res.detail ? `<br><span class="muted" style="font-size:11px">Details: ${escapeHtml(res.detail)}</span>` : '');
  }
  await refresh();
  obShow(obStep); // re-evaluate the gate
}
$('#obTeachPf').addEventListener('click', () => obTeach('pf', '#obPfUrl', '#obTeachPf'));
$('#obTeachSp').addEventListener('click', () => obTeach('sp', '#obSpUrl', '#obTeachSp'));

// Step 5 — verify with a real read-only pull
$('#obVerifyBtn').addEventListener('click', async () => {
  const legacy = settings.pfSelectors && settings.pfSelectors.searchBox;
  const date = ($('#obDate') && $('#obDate').value) || '';
  if (!legacy && !date) { toast('Pick the date to read first.'); return; }
  await window.api.saveSettings({ runDate: date });
  $('#obVerifyBtn').disabled = true; $('#obVerifyBtn').textContent = 'Reading…';
  const res = await window.api.runSync({ count: 25, dryRun: true, date });
  $('#obVerifyBtn').disabled = false; $('#obVerifyBtn').textContent = "Read this day’s appointments";
  renderSyncResult($('#obResult'), res);
  obVerified = !!(res && res.ok && (res.planned || []).length > 0);
  obShow(obStep);
});

if ($('#openConnFromHome')) $('#openConnFromHome').addEventListener('click', () => showView('connect'));

/* ----------------------------- Hope easter egg ---------------------------- */
function runHopeEgg() {
  const dog = document.createElement('div');
  dog.className = 'hope-runner'; dog.textContent = '🐕';
  document.body.appendChild(dog);
  let x = 2;
  const trail = setInterval(() => {
    x += 7; if (x > 96) { clearInterval(trail); return; }
    const paw = document.createElement('div');
    paw.className = 'hope-paw'; paw.textContent = '🐾'; paw.style.left = x + '%';
    document.body.appendChild(paw); setTimeout(() => paw.remove(), 1700);
  }, 110);
  setTimeout(() => dog.remove(), 2700);
  toast('🐾 Woof! — Hope says hi');
}
if ($('#logoMark')) {
  let taps = 0; let timer = null;
  $('#logoMark').addEventListener('click', () => {
    taps += 1; clearTimeout(timer); timer = setTimeout(() => { taps = 0; }, 700);
    if (taps >= 3) { taps = 0; clearTimeout(timer); runHopeEgg(); }
  });
}

/* ------------------------------- updates -------------------------------- */
// Updates live entirely in the sidebar button + the auto banner (no duplicate
// controls in the Overview body).
let updateReady = false; // a newer version was found and is ready to install
async function checkUpdates() {
  const sb = $('#sidebarUpdateBtn'); if (sb && !updateReady) sb.textContent = 'Checking…';
  await window.api.checkForUpdates();
}
function startUpdate() { window.api.installUpdate(); }
$('#ubBtn').addEventListener('click', startUpdate);
// Always-visible sidebar button: if an update is ready, install it; else check.
$('#sidebarUpdateBtn').addEventListener('click', () => {
  if (updateReady) { showView('home'); startUpdate(); }
  else { showView('home'); checkUpdates(); }
});

window.api.onUpdateStatus((s) => {
  if (!s) return;
  const banner = $('#updateBanner');
  const ubTitle = $('#ubTitle');
  const ubSub = $('#ubSub');
  const ubBtn = $('#ubBtn');
  const sb = $('#sidebarUpdateBtn');
  switch (s.phase) {
    case 'checking':
      if (sb) sb.textContent = 'Checking…';
      break;
    case 'none':
      banner.classList.add('hidden');
      updateReady = false;
      if (sb) sb.textContent = 'Up to date ✓';
      break;
    case 'available':
      ubTitle.textContent = `Update ${s.version || ''} is ready`;
      ubSub.textContent = 'Click Update now — it downloads the new version and opens the installer.';
      ubBtn.textContent = 'Update now'; ubBtn.disabled = false;
      banner.classList.remove('hidden');
      updateReady = true;
      if (sb) sb.textContent = `Update to ${s.version || 'the new version'} →`;
      showView('home');
      break;
    case 'downloading':
      ubTitle.textContent = 'Downloading the update…';
      ubSub.textContent = `${s.percent || 0}% — hang tight, this is the new app coming down.`;
      ubBtn.textContent = `${s.percent || 0}%`; ubBtn.disabled = true;
      banner.classList.remove('hidden');
      if (sb) sb.textContent = `Downloading… ${s.percent || 0}%`;
      break;
    case 'opening':
      ubTitle.textContent = 'Last step — finish in the window that opened';
      ubSub.textContent = 'Quit Hope Billing Assistant, drag the new version onto Applications (replace the old one), then reopen it.';
      ubBtn.textContent = 'Open installer again'; ubBtn.disabled = false;
      banner.classList.remove('hidden');
      if (sb) sb.textContent = 'Finish in Finder →';
      break;
    case 'error':
      if (ubBtn) { ubBtn.disabled = false; ubBtn.textContent = 'Try again'; }
      updateReady = false;
      if (s.error && /uploaded|download|release/i.test(s.error)) {
        ubTitle.textContent = 'The update isn\'t ready yet';
        ubSub.textContent = s.error;
        banner.classList.remove('hidden');
      }
      if (sb) sb.textContent = 'Check for updates';
      break;
    default:
      break;
  }
});


/* ------------------------------ chart review ------------------------------ */
const CR = { tab: 'followups', fu: 'open', running: false };
const CR_ITEMS = ['Diagnosis', 'Care Team', 'Pinned Note', 'Plan of Care', 'Reassessments', 'Referral', 'Intake Forms', 'Contact Details', 'Schedule'];
function renderChartReview() {
  const review = settings.chartReview || null;
  const results = (review && review.results) || [];
  const fus = settings.chartFollowUps || [];
  const open = fus.filter((f) => !f.resolvedAt);
  $('#crOpenCount').textContent = open.length ? `(${open.length})` : '';
  const badge = $('#chartBadge');
  badge.textContent = open.length; badge.classList.toggle('hidden', !open.length);
  if (!CR.running) {
    $('#crIcon').textContent = review ? (open.length ? '⚠️' : '✅') : '📋';
    $('#crTitle').textContent = review ? `${results.length} chart${results.length === 1 ? '' : 's'} reviewed · ${open.length} follow-up${open.length === 1 ? '' : 's'} open` : 'No chart review yet';
    $('#crSub').textContent = review ? `Last run ${fmtTime(review.at)}${review.start && review.end ? ` · ${review.start} → ${review.end}` : ''}` : 'Takes about a minute per client. The Chrome window shows each chart as it\'s read.';
  }
  $('#crFollowCard').classList.toggle('hidden', CR.tab !== 'followups');
  $('#crClientsCard').classList.toggle('hidden', CR.tab !== 'clients');
  $$('#crTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === CR.tab));
  $$('#crFuFilter button').forEach((b) => b.classList.toggle('active', b.dataset.f === CR.fu));

  // Follow-ups, grouped by client
  const q = ($('#crSearch').value || '').toLowerCase();
  const shown = fus.filter((f) => (CR.fu === 'open' ? !f.resolvedAt : !!f.resolvedAt) && (!q || `${f.patientName} ${f.item} ${f.note}`.toLowerCase().includes(q)));
  const groups = {};
  shown.forEach((f) => { (groups[f.patientName] = groups[f.patientName] || []).push(f); });
  const names = Object.keys(groups).sort((a, b) => a.localeCompare(b));
  $('#crFollowList').innerHTML = names.length ? names.map((n) => `
    <div class="cr-group">
      <div class="cr-group-head">${escapeHtml(n)} <span class="muted">· ${groups[n].length}</span></div>
      ${groups[n].map((f) => `
        <label class="cr-fu ${f.status}">
          <input type="checkbox" data-id="${f.id}" ${f.resolvedAt ? 'checked' : ''} />
          <span class="cr-dot ${f.resolvedAt ? 'ok' : f.status}"></span>
          <span class="cr-fu-item">${escapeHtml(f.item)}</span>
          <span class="cr-fu-note">${escapeHtml(f.note)}${f.resolvedAt ? `<span class="muted"> — ${f.resolvedBy === 'review' ? 'no longer found on the last review' : 'marked done'} ${fmtTime(f.resolvedAt)}</span>` : ''}</span>
        </label>`).join('')}
    </div>`).join('') : `<div class="client-empty"><strong>${CR.fu === 'open' ? (results.length ? 'Nothing open' : 'No follow-ups yet') : 'Nothing resolved yet'}</strong><span>${results.length ? '' : 'Run the chart review to check every scheduled client.'}</span></div>`;
  $$('#crFollowList input[type="checkbox"]').forEach((c) => c.addEventListener('change', async () => {
    settings.chartFollowUps = await window.api.chartFollowUp(c.dataset.id, c.checked);
    renderChartReview();
  }));

  // By client: the 9-item checklist
  const sorted = results.slice().sort((a, b) => a.patientName.localeCompare(b.patientName));
  $('#crClientList').innerHTML = sorted.length ? sorted.map((r) => {
    if (!r.ok) return `<div class="cr-client"><div class="cr-client-head"><b>${escapeHtml(r.patientName)}</b><span class="cr-err">${escapeHtml(r.error || 'Couldn\'t be reviewed')}</span></div></div>`;
    const bad = r.items.filter((i) => i.status !== 'ok').length;
    return `<details class="cr-client"${bad ? '' : ''}>
      <summary class="cr-client-head"><b>${escapeHtml(r.patientName)}</b>
        <span class="cr-dots">${r.items.map((i) => `<span class="cr-dot ${i.status}" title="${escapeHtml(i.label)}"></span>`).join('')}</span>
        <span class="muted">${bad ? `${bad} to fix` : 'all OK'}</span></summary>
      <div class="cr-items">${r.items.map((i) => `<div class="cr-item"><span class="cr-dot ${i.status}"></span><b>${escapeHtml(i.label)}</b><span>${i.notes.length ? i.notes.map(escapeHtml).join('<br>') : '<span class="muted">OK</span>'}</span></div>`).join('')}
        ${r.pinnedNote != null ? `<details class="cr-note"><summary>Pinned note, as the app read it</summary><pre>${escapeHtml(r.pinnedNote || '(none found)')}</pre></details>` : ''}</div>
    </details>`;
  }).join('') : '<div class="client-empty"><strong>No charts reviewed yet</strong></div>';
}
$$('#crTabs button').forEach((b) => b.addEventListener('click', () => { CR.tab = b.dataset.tab; renderChartReview(); }));
$$('#crFuFilter button').forEach((b) => b.addEventListener('click', () => { CR.fu = b.dataset.f; renderChartReview(); }));
$('#crSearch').addEventListener('input', renderChartReview);
// Date range — defaults to this week + next week; remembered on this Mac.
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const isoToMDY = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ''); return m ? `${m[2]}/${m[3]}/${m[1]}` : ''; };
function crPreset(p) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const mon = new Date(t); mon.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  let a = mon, b = new Date(mon); b.setDate(mon.getDate() + 13);
  if (p === 'week') { b = new Date(mon); b.setDate(mon.getDate() + 6); }
  if (p === '30') { a = t; b = new Date(t); b.setDate(t.getDate() + 29); }
  $('#crFrom').value = isoDay(a); $('#crTo').value = isoDay(b);
  $$('#crPresets button').forEach((x) => x.classList.toggle('active', x.dataset.p === p));
  crRangeNote();
}
function crRangeNote() {
  const a = $('#crFrom').value, b = $('#crTo').value;
  try { localStorage.setItem('crRange', JSON.stringify({ a, b })); } catch {}
  const days = a && b ? Math.round((new Date(b) - new Date(a)) / 86400000) + 1 : 0;
  $('#crRangeNote').textContent = days > 0 ? `Reviews every client scheduled in these ${days} day${days === 1 ? '' : 's'}, and checks each week's visits against the pinned note.` : 'Pick a start date on or before the end date.';
  $('#crRunBtn').disabled = CR.running || days <= 0 || days > 92;
  if (days > 92) $('#crRangeNote').textContent = 'Pick a range of up to 3 months.';
}
$$('#crPresets button').forEach((b) => b.addEventListener('click', () => crPreset(b.dataset.p)));
['#crFrom', '#crTo'].forEach((id) => $(id).addEventListener('change', () => { $$('#crPresets button').forEach((x) => x.classList.remove('active')); crRangeNote(); }));
(() => {
  try { const r = JSON.parse(localStorage.getItem('crRange') || 'null'); if (r && r.a && r.b) { $('#crFrom').value = r.a; $('#crTo').value = r.b; $$('#crPresets button').forEach((x) => x.classList.remove('active')); crRangeNote(); return; } } catch {}
  crPreset('two');
})();

$('#crRunBtn').addEventListener('click', async () => {
  if (CR.running) return;
  CR.running = true;
  $('#crRunBtn').disabled = true; $('#crRunBtn').textContent = 'Reviewing…';
  $('#crIcon').textContent = '⏳'; $('#crTitle').textContent = 'Reviewing charts…';
  $('#crSub').textContent = 'Practice Fusion is open in Chrome. Leave it running.';
  const r = await window.api.chartRun({ start: isoToMDY($('#crFrom').value), end: isoToMDY($('#crTo').value) });
  CR.running = false;
  $('#crRunBtn').textContent = 'Run chart review';
  crRangeNote();
  if (!r || !r.ok) toast(r && r.error ? r.error : 'The chart review stopped.');
  await refresh();
});
window.api.onChartStep((s) => {
  if (!s) return;
  const log = $('#crLog');
  if (s.reset) { log.innerHTML = ''; $('#crLiveCard').classList.remove('hidden'); }
  const prev = log.querySelector('.live-line.cur'); if (prev) prev.classList.remove('cur');
  const line = document.createElement('div');
  line.className = 'live-line cur';
  line.innerHTML = `<span class="t">${fmtClock(s.at)}</span><span>${escapeHtml(s.text || '')}</span>`;
  log.appendChild(line); log.scrollTop = log.scrollHeight;
});
window.api.onChartResult(async () => { settings = await window.api.getSettings(); renderChartReview(); });
window.api.onChartFinished(() => { const c = $('#crLog .live-line.cur'); if (c) c.classList.remove('cur'); });

/* ----------------------------- patient check ----------------------------- */
const PCK = { running: false, filter: 'all', picked: new Set(), at: '' };
const PCK_KIND = {
  both: ['In both', 'ok'], both_unseen: ['In both, not marked Seen', 'due'], missing: ['Not in SimplePractice', 'late'], sp_only: ['Only in SimplePractice', 'late'],
  cancelled_sp: ['Cancelled, still in SimplePractice', 'late'], look: ['Check by hand', 'due'], unseen: ['Not marked Seen, not in SimplePractice', 'due'],
  contracted: ['Contracted', 'unk'], cancelled: ['Cancelled', 'unk'],
};
const someDays = (l) => (l.length > 8 ? `${l.slice(0, 6).join(', ')} and ${l.length - 6} more days` : l.join(', '));
// The year is shown when it isn't this one.
const yearIfOld = (d) => (d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' });
const pckFine = (r) => r.kind === 'both' || r.kind === 'contracted' || r.kind === 'cancelled';
function renderPatient() {
  $('#pckNames').innerHTML = (settings.clientPayers || []).map((c) => `<option value="${escapeHtml(c.name)}"></option>`).join('');
  const c = settings.patientCheck || null;
  $('#pckResult').classList.toggle('hidden', !c || PCK.running);
  if (!c) return;
  // A new result: tick what's missing, except a visit that may just be on the wrong day.
  if (PCK.at !== c.at) { PCK.at = c.at; PCK.picked = new Set(c.rows.filter((r) => r.kind === 'missing' && !r.movedTo && !r.doubt && !c.emptyDays.includes(r.date)).map((r) => r.id)); }
  const n = (...k) => k.reduce((s, x) => s + (c.counts[x] || 0), 0);
  const fix = c.rows.filter((r) => !pckFine(r)).length;
  const holes = c.unreadPf.length || c.unreadSp.length;
  $('#pckWho').textContent = c.patientName;
  $('#pckWhen').textContent = `${c.start} to ${c.end} · both websites read ${fmtTime(c.readAt || c.at)}`;
  const stat = (v, label, bad) => `<div class="pck-stat${bad && v ? ' bad' : ''}"><b>${v}</b>${label}</div>`;
  $('#pckStats').innerHTML = stat(c.pfVisits, 'visits in Practice Fusion') + stat(c.spVisits, 'appointments in SimplePractice') + stat(n('missing'), 'not in SimplePractice', true) + stat(n('sp_only', 'cancelled_sp'), 'extra in SimplePractice', true);
  $('#pckVerdict').textContent = !c.rows.length ? (holes ? 'Nothing found on the days that could be read.' : 'No visits with this name in either one.')
    : fix ? `${fix} difference${fix === 1 ? '' : 's'} to look at.` : holes ? 'Everything matches on the days that could be read.' : 'Everything matches.';
  const warn = [];
  if (c.similar && c.similar.length) warn.push(`<b>Similar names in these days:</b> ${c.similar.map((s) => `<button class="nf-chip" data-name="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join(' ')}`);
  if (c.unreadPf.length) warn.push(`<b>Not checked:</b> Practice Fusion wouldn't open on ${someDays(c.unreadPf)}. Press Read again to read just those.`);
  if (c.unreadSp.length) warn.push(`<b>Not checked:</b> the SimplePractice calendar couldn't be read on ${someDays(c.unreadSp)}. Press Read again.`);
  if (c.emptyDays.length) warn.push(`<b>SimplePractice showed no appointments for anyone on ${someDays(c.emptyDays)}.</b> Look at the calendar there before adding a visit on ${c.emptyDays.length === 1 ? 'that day' : 'those days'}.`);
  $('#pckWarn').innerHTML = warn.map((w) => `<div>${w}</div>`).join('');
  $('#pckWarn').classList.toggle('hidden', !warn.length);
  $$('#pckWarn [data-name]').forEach((b) => b.addEventListener('click', () => { $('#pckName').value = b.dataset.name; pckRun(false, c); }));

  $('#pckCard').classList.toggle('hidden', !c.rows.length);
  $$('#pckFilter button').forEach((b) => { b.classList.toggle('active', b.dataset.f === PCK.filter); b.textContent = b.dataset.f === 'fix' ? `Differences (${fix})` : `All (${c.rows.length})`; });
  const day = (mdy) => new Date(mdy).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...yearIfOld(new Date(mdy)) });
  const shown = c.rows.filter((r) => PCK.filter === 'all' || !pckFine(r));
  $('#pckRows').innerHTML = shown.map((r) => {
    const [label, tone] = PCK_KIND[r.kind] || PCK_KIND.look;
    const can = r.kind === 'missing' && r.id;
    const pf = r.pf ? `<b>${escapeHtml(r.pf.therapist || 'No therapist')}</b>${r.discipline ? ` (${escapeHtml(r.discipline)})` : ''}<div class="uv-sub">${[r.pf.time, r.pf.status, r.lateCancel && 'late cancel (CX<24)'].filter(Boolean).map(escapeHtml).join(' · ')}</div>` : '<span class="pck-none">No visit</span>';
    const sp = r.sp ? `<b>${escapeHtml(r.sp.title)}</b>${r.sp.clinician ? `<div class="uv-sub">under ${escapeHtml(r.sp.clinician)}</div>` : ''}` : '<span class="pck-none">No appointment</span>';
    const tag = can ? 'label' : 'div';
    return `<${tag} class="pck-row">${can ? `<input type="checkbox" data-id="${escapeHtml(r.id)}" ${PCK.picked.has(r.id) ? 'checked' : ''} aria-label="Pick this visit" />` : '<span></span>'}<span class="nf-when">${escapeHtml(day(r.date))}</span><div>${pf}</div><div>${sp}</div><span class="nf-badge ${tone}">${label}</span>${r.note ? `<div class="pck-note">${escapeHtml(r.note)}</div>` : ''}</${tag}>`;
  }).join('') || '<div class="client-empty"><strong>No differences</strong><span>Every visit matches.</span></div>';
  $$('#pckRows input').forEach((b) => b.addEventListener('change', () => { if (b.checked) PCK.picked.add(b.dataset.id); else PCK.picked.delete(b.dataset.id); pckButtons(); }));
  pckButtons();
}
function pckButtons() {
  const c = settings.patientCheck;
  const missing = ((c && c.rows) || []).filter((r) => r.kind === 'missing' && r.id).length;
  $('#pckSend').classList.toggle('hidden', !missing);
  $('#pckSend').disabled = !PCK.picked.size;
  $('#pckSend').textContent = PCK.picked.size ? `Send ${PCK.picked.size} to Unbilled Visits` : 'Send to Unbilled Visits';
}
$$('#pckFilter button').forEach((b) => b.addEventListener('click', () => { PCK.filter = b.dataset.f; renderPatient(); }));
function pckNote() {
  const a = $('#pckFrom').value, b = $('#pckTo').value;
  const days = a && b ? Math.round((new Date(b) - new Date(a)) / 86400000) + 1 : 0;
  $('#pckNote').textContent = days > 0 ? `The first check reads ${days === 1 ? 'this day' : `these ${days.toLocaleString()} days`} in both websites, so a long period takes a few minutes. For the next hour, other names in the same days come up much faster.` : 'Pick a start date on or before the end date.';
  $('#pckBtn').disabled = PCK.running || days <= 0;
}
function pckPreset(p) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  let a = new Date(t), b = new Date(t);
  if (p === '6m' || p === '12m') a = new Date(t.getFullYear(), t.getMonth() - parseInt(p, 10), t.getDate() + 1);
  if (p === '30' || p === '90') a.setDate(t.getDate() - Number(p) + 1);
  if (p === 'month') a.setDate(1);
  if (p === 'last') { a = new Date(t.getFullYear(), t.getMonth() - 1, 1); b = new Date(t.getFullYear(), t.getMonth(), 0); }
  $('#pckFrom').value = isoDay(a); $('#pckTo').value = isoDay(b);
  $$('#pckPresets button').forEach((x) => x.classList.toggle('active', x.dataset.p === p));
  pckNote();
}
$$('#pckPresets button').forEach((b) => b.addEventListener('click', () => pckPreset(b.dataset.p)));
['#pckFrom', '#pckTo'].forEach((id) => $(id).addEventListener('change', () => { $$('#pckPresets button').forEach((x) => x.classList.remove('active')); pckNote(); }));
window.api.onPatientStep((s) => {
  if (s.reset) $('#pckLog').innerHTML = '';
  $('#pckPhase').textContent = String(s.text).trim();
  const line = document.createElement('div');
  line.textContent = `${new Date(s.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}  ${s.text}`;
  $('#pckLog').appendChild(line);
  $('#pckLog').scrollTop = $('#pckLog').scrollHeight;
});
/** `same`: the period of the result on screen (Read again, a similar name). */
async function pckRun(fresh, same) {
  if (PCK.running) return;
  const name = $('#pckName').value.trim();
  if (!name) { toast('Type the patient\'s name.'); $('#pckName').focus(); return; }
  PCK.running = true;
  $('#pckBtn').textContent = 'Checking…'; $('#pckPhase').textContent = 'Starting…';
  $('#pckLive').classList.remove('hidden'); $('#pckResult').classList.add('hidden');
  pckNote();
  let r;
  try { r = await window.api.patientCheck({ name, fresh, start: same ? same.start : isoToMDY($('#pckFrom').value), end: same ? same.end : isoToMDY($('#pckTo').value) }); }
  catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  PCK.running = false;
  $('#pckBtn').textContent = 'Check visits';
  $('#pckLive').classList.add('hidden');
  if (r && r.ok) PCK.filter = 'all';
  await refresh();
  pckNote();
  if (!r || !r.ok) toast((r && r.error) || 'It stopped before finishing.');
}
$('#pckBtn').addEventListener('click', () => pckRun(false));
$('#pckName').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('#pckBtn').disabled) pckRun(false); });
$('#pckAgain').addEventListener('click', () => { const c = settings.patientCheck; $('#pckName').value = c.patientName; pckRun(!(c.unreadPf.length || c.unreadSp.length), c); });
$('#pckSend').addEventListener('click', async () => {
  const r = await window.api.patientToUnbilled([...PCK.picked]);
  if (!r || !r.ok) { toast((r && r.error) || 'That didn\'t work. Run the check again.'); return; }
  settings = await window.api.getSettings();
  UV.at = settings.unbilled.at; UV.picked = new Set(r.ids); // only these are ticked there
  renderUnbilled();
  $('.nav-item[data-view="unbilled"]').click();
  toast(`${r.ids.length} visit${r.ids.length === 1 ? '' : 's'} on the list. Check ${r.ids.length === 1 ? 'it' : 'them'}, then press Add to SimplePractice.`);
});

/* ---------------------------- unbilled visits ---------------------------- */
const UV = { running: '', picked: new Set(), at: '' };
const uvOpen = (r) => r.status === 'missing' || r.status === 'failed';
const uvDay = (mdy) => new Date(mdy).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', ...yearIfOld(new Date(mdy)) });
const uvMain = (r) => `<b>${escapeHtml(r.patientName)}</b> · ${escapeHtml(r.therapist || 'no therapist')}${r.discipline ? ` (${escapeHtml(r.discipline)})` : ''}`;
function renderUnbilled() {
  const u = settings.unbilled || null;
  const every = (u && u.rows) || [];
  const rows = every.filter((r) => r.status !== 'removed');
  const open = rows.filter(uvOpen);
  // A new check: everything ticked, except days where SimplePractice showed nothing at all.
  if (u && UV.at !== u.at) { UV.at = u.at; UV.picked = new Set(rows.filter((r) => r.status === 'missing' && (r.manual || (u.reader >= 3 && u.fromReport !== false && !r.doubt && !u.emptyDays.includes(r.date) && !(u.doubtDays || []).includes(r.date)))).map((r) => r.id)); }
  UV.picked = new Set(open.filter((r) => UV.picked.has(r.id)).map((r) => r.id));
  $('#unbilledBadge').textContent = String(open.length);
  $('#unbilledBadge').classList.toggle('hidden', !open.length);
  if (!UV.running) {
    const added = rows.filter((r) => r.status === 'added').length;
    $('#uvIcon').textContent = !u ? '🧾' : open.length ? '⚠️' : '✅';
    $('#uvTitle').textContent = !u ? 'No check yet' : open.length ? `${open.length} unbilled visit${open.length === 1 ? '' : 's'}` : 'Nothing left to add';
    $('#uvSub').textContent = !u ? 'Pick the days, then press Find unbilled visits.'
      : `${u.start}${u.end !== u.start ? ` to ${u.end}` : ''} · ${u.checked} visits checked, ${u.billed} already in SimplePractice${added ? `, ${added} added` : ''}${u.look.length ? `, ${u.look.length} to check by hand` : ''} · ${fmtTime(u.at)}`;
  }
  const warn = [];
  if (u && !(u.reader >= 3) && open.some((r) => !r.manual)) warn.push('<b>This list is from an older version that could miss appointments already in SimplePractice.</b> Press Find unbilled visits to check again before adding anything.');
  if (u && u.reader >= 3 && u.fromReport === false && open.some((r) => !r.manual)) warn.push('<b>SimplePractice\'s Attendance report couldn\'t be read, so this list comes from the calendar, which can miss appointments.</b> Nothing is ticked. Compare with SimplePractice before adding, or run the check again.');
  const doubt = ((u && u.doubtDays) || []).filter((d) => !u.emptyDays.includes(d) && open.some((r) => r.date === d));
  if (doubt.length) warn.push(`<b>Most visits look missing on ${doubt.join(', ')}, so they aren't ticked.</b> Compare a few with the SimplePractice calendar first.`);
  if (u && u.noColumns && open.length) warn.push('The app couldn\'t see whose calendars were showing in SimplePractice. Make sure every team member is selected on the calendar there, or their appointments look missing.');
  if (u && u.unreadDays.length) warn.push(`<b>Not checked:</b> Practice Fusion wouldn't open on ${u.unreadDays.join(', ')}. Run those days again.`);
  if (u && u.emptyDays.length) warn.push(`<b>SimplePractice showed no appointments at all on ${u.emptyDays.join(', ')}.</b> Look at the calendar there before adding these; they aren't ticked.`);
  $('#uvWarn').innerHTML = warn.map((w) => `<div>${w}</div>`).join('');
  $('#uvWarn').classList.toggle('hidden', !warn.length);

  const q = $('#uvSearch').value.trim().toLowerCase();
  const shown = rows.filter((r) => !q || `${r.patientName} ${r.therapist}`.toLowerCase().includes(q));
  const badge = { added: '<span class="nf-badge ok">Added</span>', already: '<span class="nf-badge unk">Already there, skipped</span>', skipped: '<span class="nf-badge due">May be there, skipped</span>', failed: '<span class="nf-badge late">Not added</span>', missing: '' };
  let day = '';
  const sp = (date) => { const d = ((u && u.days) || []).find((x) => x.date === date); return d && d.sp != null ? `<span class="uv-count">${d.visits} visits in Practice Fusion · ${d.sp} appointment${d.sp === 1 ? '' : 's'} seen in SimplePractice</span>` : ''; };
  $('#uvList').innerHTML = shown.map((r) => {
    const head = r.date !== day ? `<div class="cr-group-head">${escapeHtml(uvDay(r.date))}${sp(r.date)}</div>` : '';
    day = r.date;
    const tag = uvOpen(r) ? 'label' : 'div';
    return `${head}<${tag} class="uv-row">${uvOpen(r) ? `<input type="checkbox" data-id="${escapeHtml(r.id)}" ${UV.picked.has(r.id) ? 'checked' : ''} ${UV.running ? 'disabled' : ''} />` : '<span></span>'}
      <span class="nf-when">${escapeHtml(r.time || '')}</span>
      <div class="uv-main">${uvMain(r)}<div class="uv-sub">${escapeHtml(r.what || 'no codes')}${r.lateCancel ? ' · late cancel (CX&lt;24)' : ''}${r.note ? `<br>${escapeHtml(r.note)}` : ''}</div></div>${badge[r.status] || '<span></span>'}${uvOpen(r) ? `<button class="nf-del" data-off="${escapeHtml(r.id)}" title="Take off the list" aria-label="Take ${escapeHtml(r.patientName)} off the list" ${UV.running ? 'disabled' : ''}>✕</button>` : '<span></span>'}</${tag}>`;
  }).join('') || `<div class="client-empty"><strong>${rows.length ? 'No one matches' : u ? 'Nothing to add' : 'Nothing here yet'}</strong><span>${rows.length ? '' : u ? 'Every visit that happened is in SimplePractice.' : 'Press Find unbilled visits, or add a visit yourself.'}</span></div>`;
  $$('#uvList [data-off]').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); uvChange(() => window.api.unbilledRemove([b.dataset.off], true), 'Taken off the list.'); }));
  $$('#uvList input').forEach((c) => c.addEventListener('change', () => { if (c.checked) UV.picked.add(c.dataset.id); else UV.picked.delete(c.dataset.id); uvButtons(); }));

  // Not marked Seen (can be added), and taken off (can be put back).
  const side = (list, box, count, title, body, btn, act) => {
    $(box).classList.toggle('hidden', !list.length);
    $(count).textContent = title(list.length);
    $(body).innerHTML = list.map((r) => `<div class="uv-row"><span></span><span class="nf-when">${escapeHtml(r.date.slice(0, 5))}</span><div class="uv-main">${uvMain(r)}<div class="uv-sub">${escapeHtml(r.what || 'no codes')}</div></div><button class="btn uv-side" data-id="${escapeHtml(r.id)}" ${UV.running ? 'disabled' : ''}>${btn}</button><span></span></div>`).join('');
    $$(`${body} button`).forEach((b) => b.addEventListener('click', () => act(b.dataset.id)));
  };
  side((u && u.notSeen) || [], '#uvNotSeenBox', '#uvNotSeenCount', (n) => `${n} not marked Seen in Practice Fusion`, '#uvNotSeen', 'Add to the list', (id) => uvChange(() => window.api.unbilledAddVisit({ id }), 'Added to the list.'));
  side(every.filter((r) => r.status === 'removed'), '#uvRemovedBox', '#uvRemovedCount', (n) => `${n} taken off the list`, '#uvRemoved', 'Put back', (id) => uvChange(() => window.api.unbilledRemove([id], false), 'Back on the list.', id));

  const look = (u && u.look) || [];
  $('#uvLookCard').classList.toggle('hidden', !look.length);
  $('#uvLook').innerHTML = look.map((r) => `<div class="uv-row"><span></span><span class="nf-when">${escapeHtml(r.date.slice(0, 5))}</span><div class="uv-main">${uvMain(r)}<div class="uv-sub">${escapeHtml(r.reason)}</div></div><span></span><span></span></div>`).join('');
  uvButtons();
}
// Change the list, keep what's ticked, and tick the visit that was just added.
async function uvChange(go, done, tick) {
  const r = await go();
  if (!r || !r.ok) { toast((r && r.error) || 'That didn\'t work. Run the check again.'); return false; }
  settings = await window.api.getSettings();
  if (settings.unbilled) UV.at = settings.unbilled.at;
  if (r.id || tick) UV.picked.add(r.id || tick);
  renderUnbilled();
  toast(done);
  return true;
}
$('#uvNewBtn').addEventListener('click', () => {
  $('#uvNewPanel').classList.toggle('hidden');
  $('#uvClients').innerHTML = (settings.clientPayers || []).map((c) => `<option value="${escapeHtml(c.name)}"></option>`).join('');
  $('#uvNewTherapist').innerHTML = '<option value="">Choose…</option>' + (settings.providers || []).filter((p) => !p.inactive).map((p) => p.name).sort().map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  $('#uvNewDate').max = isoDay(new Date());
  $('#uvNewClient').focus();
});
$('#uvNewCancel').addEventListener('click', () => $('#uvNewPanel').classList.add('hidden'));
$('#uvNewSave').addEventListener('click', async () => {
  const v = { patientName: $('#uvNewClient').value, therapist: $('#uvNewTherapist').value, date: isoToMDY($('#uvNewDate').value) };
  if (!v.date) { toast('Pick the date of the visit.'); return; }
  if (await uvChange(() => window.api.unbilledAddVisit(v), 'Added to the list.')) { $('#uvNewClient').value = ''; $('#uvNewPanel').classList.add('hidden'); }
});
function uvButtons() {
  const open = ((settings.unbilled && settings.unbilled.rows) || []).filter(uvOpen);
  const n = UV.picked.size;
  $('#uvPicked').textContent = `${n} of ${open.length} picked`;
  $('#uvAll').checked = !!open.length && n === open.length;
  $('#uvAll').indeterminate = n > 0 && n < open.length;
  $('#uvAll').disabled = !!UV.running || !open.length;
  $('#uvAddBtn').textContent = UV.running === 'add' ? 'Adding…' : n ? `Add ${n} to SimplePractice` : 'Add to SimplePractice';
  $('#uvAddBtn').disabled = !!UV.running || !n;
}
$('#uvAll').addEventListener('change', () => {
  const open = ((settings.unbilled && settings.unbilled.rows) || []).filter(uvOpen);
  UV.picked = new Set($('#uvAll').checked ? open.map((r) => r.id) : []);
  renderUnbilled();
});
$('#uvSearch').addEventListener('input', renderUnbilled);
function uvRangeNote() {
  const a = $('#uvFrom').value, b = $('#uvTo').value;
  const days = a && b ? Math.round((new Date(b) - new Date(a)) / 86400000) + 1 : 0;
  $('#uvRangeNote').textContent = days > 31 ? 'Pick up to 31 days.' : days > 0 ? `Checks ${days === 1 ? 'this day' : `these ${days} days`} in Practice Fusion and SimplePractice. More days take longer.` : 'Pick a start date on or before the end date.';
  $('#uvFindBtn').disabled = !!UV.running || days <= 0 || days > 31;
}
function uvPreset(p) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  let a = new Date(t), b = new Date(t);
  if (p === 'yesterday') { a.setDate(t.getDate() - 1); b = new Date(a); }
  if (p === '7') { a.setDate(t.getDate() - 7); b.setDate(t.getDate() - 1); }
  if (p === 'month') a.setDate(1);
  if (p === 'last') { a = new Date(t.getFullYear(), t.getMonth() - 1, 1); b = new Date(t.getFullYear(), t.getMonth(), 0); }
  $('#uvFrom').value = isoDay(a); $('#uvTo').value = isoDay(b);
  $$('#uvPresets button').forEach((x) => x.classList.toggle('active', x.dataset.p === p));
  uvRangeNote();
}
$$('#uvPresets button').forEach((b) => b.addEventListener('click', () => uvPreset(b.dataset.p)));
['#uvFrom', '#uvTo'].forEach((id) => $(id).addEventListener('change', () => { $$('#uvPresets button').forEach((x) => x.classList.remove('active')); uvRangeNote(); }));
window.api.onUnbilledStep((s) => {
  $('#uvLiveCard').classList.remove('hidden');
  if (s.reset) $('#uvLog').innerHTML = '';
  $('#uvPhase').textContent = String(s.text).trim();
  const line = document.createElement('div');
  line.textContent = `${new Date(s.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}  ${s.text}`;
  $('#uvLog').appendChild(line);
  $('#uvLog').scrollTop = $('#uvLog').scrollHeight;
});
async function uvRun(kind, title, go) {
  if (UV.running) return;
  UV.running = kind;
  $('#uvIcon').textContent = '⏳'; $('#uvTitle').textContent = title; $('#uvSub').textContent = 'Chrome is open and working. Leave it running.';
  renderUnbilled(); uvRangeNote();
  let r;
  try { r = await go(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  UV.running = '';
  $('#uvLiveCard').classList.add('hidden');
  await refresh();
  uvRangeNote();
  toast(!r || !r.ok ? (r && r.error) || 'It stopped before finishing.'
    : kind === 'find' ? (r.count ? `${r.count} unbilled visit${r.count === 1 ? '' : 's'} found.` : 'Nothing is missing.')
    : `${r.added} of ${r.asked} added.${r.skipped ? ` ${r.skipped} skipped: already in SimplePractice, or may be.` : ''}${r.error ? ` It stopped early: ${r.error}` : ''}`);
}
$('#uvFindBtn').addEventListener('click', () => uvRun('find', 'Looking for unbilled visits…', () => window.api.unbilledFind({ start: isoToMDY($('#uvFrom').value), end: isoToMDY($('#uvTo').value) })));
$('#uvAddBtn').addEventListener('click', () => {
  const ids = [...UV.picked];
  const picked = ((settings.unbilled && settings.unbilled.rows) || []).filter((r) => ids.includes(r.id));
  const names = picked.slice(0, 12).map((r) => `${r.date.slice(0, 5)}  ${r.patientName} (${r.therapist})`).join('\n') + (picked.length > 12 ? `\n…and ${picked.length - 12} more` : '');
  if (!ids.length || !confirm(`Add ${ids.length} visit${ids.length === 1 ? '' : 's'} to SimplePractice?\n\n${names}\n\nSimplePractice is checked again first. Anything already there is skipped, never added twice.`)) return;
  uvRun('add', `Adding ${ids.length} visit${ids.length === 1 ? '' : 's'}…`, () => window.api.unbilledAdd(ids));
});

/* ---------------------------- notes follow-up ---------------------------- */
const NF = { tab: 'missing', running: false };
const nfDay = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const nfClock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
// A visit needs its note when there's none, or one of the four boxes is empty.
const nfNeedsNote = (n) => n.note === 'missing' || n.note === 'incomplete';
function nfNeed(n) {
  return n.note === 'incomplete' ? `<span class="nf-need">${escapeHtml((n.emptySections || []).join(', '))} not filled in</span>` : '<span class="nf-need">No note yet</span>';
}
function nfDue(n) {
  if (!n.dueAt) return '<span class="muted">due within 24 h</span>';
  const late = Date.now() >= new Date(n.dueAt).getTime();
  return late ? `<span class="nf-badge late">Overdue since ${nfDay(n.dueAt)}, ${nfClock(n.dueAt)}</span>` : `<span class="nf-badge due">Due by ${nfDay(n.dueAt)}, ${nfClock(n.dueAt)}</span>`;
}
function nfVisit(n) { return n.apptAt ? `${nfDay(n.apptAt)} · ${nfClock(n.apptAt)}` : escapeHtml(n.date); }
// Therapists (the roster and anyone in the last check) matched to the staff list by
// the app itself, so the page and the emails always agree.
function nfTherapistNames() {
  const names = new Set((settings.providers || []).map((p) => p.name).filter(Boolean));
  ((settings.notesCheck && settings.notesCheck.notes) || []).forEach((n) => { if (n.therapist) names.add(n.therapist); });
  return [...names].sort((a, b) => a.localeCompare(b));
}
const nfMatch = (name) => (NF.match && NF.match[name]) || { found: false, email: '', enabled: false };
async function nfRefreshMatch() {
  try { NF.match = await window.api.staffMatch(nfTherapistNames()); } catch { NF.match = {}; }
  renderNotes();
}
function nfWho(name) {
  const m = nfMatch(name);
  if (m.ambiguous) return ' · <span class="nf-noemail">two staff share this name</span>';
  if (!m.found) return ' · <span class="nf-noemail">not on the staff list</span>';
  if (!m.enabled) return ' · <span class="muted">switched off</span>';
  return m.email ? ` · ${escapeHtml(m.email)}` : ' · <span class="nf-noemail">no email on file</span>';
}
const nfStaffSave = async (staff) => { settings = await window.api.saveSettings({ staff }); await nfRefreshMatch(); };
const nfNewId = () => 'st_' + Math.random().toString(36).slice(2, 10);
const nfEmailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
function nfGroups(list) {
  const groups = {};
  list.forEach((n) => { (groups[n.therapist || 'Unknown therapist'] = groups[n.therapist || 'Unknown therapist'] || []).push(n); });
  return Object.keys(groups).sort((a, b) => a.localeCompare(b)).map((t) => ({ therapist: t, items: groups[t].sort((a, b) => String(a.apptAt).localeCompare(String(b.apptAt))) }));
}
function renderNotes() {
  const check = settings.notesCheck || null;
  const list = (check && check.notes) || [];
  const missing = list.filter(nfNeedsNote);
  const unknown = list.filter((n) => n.note === 'unknown');
  const badge = $('#notesBadge');
  badge.textContent = missing.length; badge.classList.toggle('hidden', !missing.length);
  $('#nfMissingCount').textContent = missing.length ? `(${missing.length})` : '';
  if (!NF.running) {
    $('#nfIcon').textContent = check ? (missing.length ? '⚠️' : '✅') : '📝';
    $('#nfTitle').textContent = check ? (missing.length ? `${missing.length} Seen visit${missing.length === 1 ? '' : 's'} with a note missing or not filled in` : `All ${list.length} Seen visit${list.length === 1 ? ' has a complete' : 's have complete'} note${list.length === 1 ? '' : 's'}`) : 'No notes check yet';
    $('#nfSub').textContent = check ? `Checked ${fmtTime(check.at)} · ${check.start}${check.end && check.end !== check.start ? ` → ${check.end}` : ''}${check.trigger === 'daily' ? ' · daily check' : ''}${unknown.length ? ` · ${unknown.length} couldn't be told` : ''}` : 'Reads the Practice Fusion schedule for the days you pick. Takes a few seconds per day.';
  }
  $('#nfSendBtn').disabled = NF.running || !missing.length;
  $('#nfSendBtn').textContent = settings.notesTestMode !== false ? 'Email reminders (test)' : 'Email reminders';
  ['missing', 'all', 'emails', 'log'].forEach((t) => $(`#nf${{ missing: 'Missing', all: 'All', emails: 'Emails', log: 'Log' }[t]}Card`).classList.toggle('hidden', NF.tab !== t));
  $$('#nfTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === NF.tab));

  // Daily
  const dailyOn = settings.notesDaily ? 'on' : 'off';
  $$('#nfDailySeg button').forEach((b) => b.classList.toggle('active', b.dataset.val === dailyOn));
  if (document.activeElement !== $('#nfDailyTime')) $('#nfDailyTime').value = settings.notesDailyTime || '17:30';
  if (document.activeElement !== $('#nfLookback')) $('#nfLookback').value = settings.notesLookbackDays || 7;
  $('#nfDailyStatus').textContent = !settings.notesDaily ? 'Off: checks only run when you press Check notes.'
    : settings.notesLastDailyError ? `Last daily check failed: ${settings.notesLastDailyError}`
    : settings.notesLastDailyRun ? `Last daily check: ${settings.notesLastDailyRun}.` : 'On: the first daily check runs today at that time.';

  // Missing notes, by therapist
  const missingGroups = nfGroups(missing);
  $('#nfMissingList').innerHTML = missingGroups.length ? missingGroups.map((g) => `
    <div class="cr-group">
      <div class="cr-group-head">${escapeHtml(g.therapist)} <span class="muted">· ${g.items.length} note${g.items.length === 1 ? '' : 's'}${nfWho(g.therapist)}</span></div>
      ${g.items.map((n) => `<div class="nf-row"><span class="nf-when">${nfVisit(n)}</span><span class="nf-client">${escapeHtml(n.patientName)}${n.source === 'schedule' ? ' <span class="muted" title="The chart couldn\'t be opened, so this went by the schedule\'s Start Encounter / View in encounter link.">· by schedule</span>' : ''}${nfNeed(n)}</span>${nfDue(n)}</div>`).join('')}
    </div>`).join('')
    : `<div class="client-empty"><strong>${check ? 'No missing notes' : 'No check yet'}</strong><span>${check ? 'Every visit marked Seen in these days has a complete note.' : 'Pick the days and press Check notes.'}</span></div>`;

  // All Seen visits
  const label = { done: '<span class="nf-badge ok">Note complete</span>', unknown: '<span class="nf-badge unk">Couldn\'t read the note</span>' };
  const allGroups = nfGroups(list);
  $('#nfAllList').innerHTML = allGroups.length ? allGroups.map((g) => `
    <div class="cr-group">
      <div class="cr-group-head">${escapeHtml(g.therapist)} <span class="muted">· ${g.items.length}</span></div>
      ${g.items.map((n) => `<div class="nf-row"><span class="nf-when">${nfVisit(n)}</span><span class="nf-client">${escapeHtml(n.patientName)}${n.source === 'schedule' ? ' <span class="muted" title="The chart couldn\'t be opened, so this went by the schedule\'s Start Encounter / View in encounter link.">· by schedule</span>' : ''}${nfNeedsNote(n) ? nfNeed(n) : ''}</span>${nfNeedsNote(n) ? nfDue(n) : label[n.note]}</div>`).join('')}
    </div>`).join('') : '<div class="client-empty"><strong>No Seen visits</strong><span>Visits show here once a check finds them marked Seen.</span></div>';

  // Who gets the reminders
  const testOn = settings.notesTestMode !== false;
  const staffAll = settings.staff || [];
  const onCount = staffAll.filter((p) => p.enabled !== false && nfEmailOk(p.email || '')).length;
  $('#nfWhoTo').innerHTML = testOn
    ? `<b>${escapeHtml(settings.notesTestTo || 'nabil@highqualityhometherapy.com')}</b> <span class="muted">— test mode: every reminder comes here; staff get nothing yet.</span>`
    : `<b>Each therapist</b>, at their email on the staff list <span class="muted">— ${onCount} of ${staffAll.length} are switched on; anyone switched off or without an email is skipped.</span>`;
  if (document.activeElement !== $('#nfCc')) $('#nfCc').value = settings.notesCc || '';

  // Therapist emails
  $('#nfTestMode').checked = settings.notesTestMode !== false;
  if (document.activeElement !== $('#nfTestTo')) $('#nfTestTo').value = settings.notesTestTo || 'nabil@highqualityhometherapy.com';
  $('#nfTestNote').textContent = settings.notesTestMode !== false
    ? 'While test mode is on, therapists get nothing: every reminder comes to this address, and each one says which therapist it was for.'
    : 'Test mode is off: each therapist whose switch is on gets their own reminder. Anyone switched off, or without an email, is skipped and listed under Sent.';
  window.api.credsStatus().then((st) => setCredPill($('#nfMailPill'), st && st.smtp, 'Email set up', 'Not set up')).catch(() => {});
  // Staff
  const q = ($('#nfEmailSearch').value || '').toLowerCase();
  const staff = (settings.staff || []).slice().sort((x, y) => x.name.localeCompare(y.name));
  const nOn = staff.filter((p) => p.enabled !== false).length;
  $('#nfEmailCount').textContent = staff.length ? `${staff.length} staff · ${nOn} switched on · ${staff.filter((p) => !nfEmailOk(p.email || '')).length} without an email` : 'No staff yet — use Upload Excel sheet, Paste a list, or Add staff.';
  // Roster therapists who aren't on the list: their reminders have nowhere to go.
  const gone = new Set((settings.providers || []).filter((p) => p.inactive).map((p) => p.name));
  const notOnList = nfTherapistNames().filter((n) => !nfMatch(n).found && !nfMatch(n).ambiguous && !gone.has(n));
  const onRoster = notOnList.filter((n) => (settings.providers || []).some((p) => p.name === n));
  const notIn = $('#nfNotIn');
  notIn.classList.toggle('hidden', !notOnList.length || !NF.match);
  notIn.innerHTML = notOnList.length ? `<b>${notOnList.length} therapist${notOnList.length === 1 ? '' : 's'} from Doctors &amp; Codes ${notOnList.length === 1 ? 'isn\'t' : 'aren\'t'} on the staff list</b> (no reminders for ${notOnList.length === 1 ? 'them' : 'these'} until added): ${notOnList.map((n) => `<button class="nf-chip" data-add="${escapeHtml(n)}">+ ${escapeHtml(n)}</button>`).join(' ')}${onRoster.length ? `<div class="nf-notin-act"><button class="btn" id="nfNotInOut">${onRoster.length === 1 ? 'Take out of Doctors &amp; Codes' : `Take all ${onRoster.length} out of Doctors &amp; Codes`}</button><span class="muted">for people who no longer work here</span></div>` : ''}` : '';
  if ($('#nfNotInOut')) $('#nfNotInOut').addEventListener('click', () => {
    if (confirm(`Take ${onRoster.length === 1 ? 'this person' : `these ${onRoster.length} people`} out of Doctors & Codes?\n\n${onRoster.join(', ')}\n\nYou can bring anyone back at the bottom of that page.`)) markInactive(onRoster, true);
  });
  $$('#nfNotIn [data-add]').forEach((c) => c.addEventListener('click', () => { $('#nfAddPanel').classList.remove('hidden'); $('#nfAddName').value = c.dataset.add; $('#nfAddEmail').focus(); }));
  if (!$('#nfEmailList').contains(document.activeElement)) {
    const rows = staff.filter((p) => !q || `${p.name} ${p.role} ${p.email}`.toLowerCase().includes(q));
    $('#nfEmailList').innerHTML = rows.length ? `
      <div class="nf-staff-row nf-staff-cols"><span>Staff</span><span class="r">Email</span><span>Auto-send</span><span></span></div>
      ${rows.map((p) => `
      <div class="nf-staff-row${p.enabled === false ? ' off' : ''}">
        <div class="nf-staff-name"><b>${escapeHtml(p.name)}</b><span class="muted">${escapeHtml(p.role || '')}</span></div>
        <button class="nf-staff-email${p.email ? '' : ' empty'}" data-id="${escapeHtml(p.id)}" title="Click to change">${escapeHtml(p.email || 'Add email')}</button>
        <label class="nf-switch" title="${p.enabled === false ? 'Off — no automatic reminders' : 'On — gets reminders automatically'}"><input type="checkbox" data-id="${escapeHtml(p.id)}" ${p.enabled === false ? '' : 'checked'} aria-label="Send ${escapeHtml(p.name)} reminders automatically" /><span></span></label>
        <button class="nf-del" data-id="${escapeHtml(p.id)}" title="Delete from the list" aria-label="Delete ${escapeHtml(p.name)}">✕</button>
      </div>`).join('')}` : `<div class="client-empty"><strong>${staff.length ? 'No one matches' : 'No staff yet'}</strong><span>${staff.length ? '' : 'Add people with Add staff, or Import list.'}</span></div>`;
    // The email shows as text; clicking it edits it in place (Enter saves, Esc cancels).
    $$('#nfEmailList .nf-staff-email').forEach((btn) => btn.addEventListener('click', () => {
      const p = (settings.staff || []).find((x) => x.id === btn.dataset.id);
      if (!p) return;
      const inp = document.createElement('input');
      inp.type = 'email'; inp.className = 'nf-staff-email-edit'; inp.value = p.email || ''; inp.placeholder = 'email address';
      btn.replaceWith(inp); inp.focus(); inp.select();
      let done = false;
      const finish = async (save) => {
        if (done) return;
        done = true;
        const v = inp.value.trim().toLowerCase();
        if (save && v !== (p.email || '')) {
          if (v && !nfEmailOk(v)) { toast('That email doesn\'t look right.'); done = false; inp.focus(); return; }
          await nfStaffSave((settings.staff || []).map((x) => (x.id === p.id ? { ...x, email: v } : x)));
          toast(`${p.name}: email saved.`);
        } else { inp.remove(); renderNotes(); }
      };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
      inp.addEventListener('blur', () => finish(true));
    }));
    $$('#nfEmailList input[type="checkbox"]').forEach((c) => c.addEventListener('change', async () => {
      await nfStaffSave((settings.staff || []).map((p) => (p.id === c.dataset.id ? { ...p, enabled: c.checked } : p)));
    }));
    $$('#nfEmailList .nf-del').forEach((d) => d.addEventListener('click', async () => {
      const p = (settings.staff || []).find((x) => x.id === d.dataset.id);
      if (!p || !confirm(`Remove ${p.name} from the staff list? They won't get any reminders.`)) return;
      await nfStaffSave((settings.staff || []).filter((x) => x.id !== p.id));
      toast(`${p.name} removed.`);
    }));
  }

  // Sent
  const log = settings.notesEmailLog || [];
  $('#nfLogList').innerHTML = log.length ? log.slice(0, 120).map((l) => {
    // A short badge on the right; the addresses (or the reason) go under the name, where they can wrap.
    const badge = l.skipped ? '<span class="nf-badge unk">Skipped</span>' : l.ok ? `<span class="nf-badge ok">${l.test ? 'Test sent' : 'Sent'}</span>` : '<span class="nf-badge late">Not sent</span>';
    const detail = l.skipped ? 'Switched off on the staff list' : l.ok ? `To ${escapeHtml(l.to)}${l.cc ? `<br>Cc ${escapeHtml(l.cc)}` : ''}` : escapeHtml(l.error || 'No reason given');
    return `
    <div class="nf-row nf-log"><span class="nf-when">${fmtTime(l.at)}</span>
      <div class="nf-log-main"><span class="nf-client">${escapeHtml(l.therapist || 'Unknown therapist')}</span> <span class="muted">· ${l.count} note${l.count === 1 ? '' : 's'}${l.overdue ? `, ${l.overdue} overdue` : ''}${l.trigger === 'daily' ? ' · daily' : ''}</span>
        <div class="nf-log-detail">${detail}</div></div>
      ${badge}</div>`;
  }).join('')
    : '<div class="client-empty"><strong>No reminders sent yet</strong></div>';
}
$$('#nfTabs button').forEach((b) => b.addEventListener('click', () => { NF.tab = b.dataset.tab; renderNotes(); }));
$('#nfEmailSearch').addEventListener('input', () => { $('#nfEmailList').innerHTML = ''; renderNotes(); });
$('#nfAddBtn').addEventListener('click', () => { $('#nfImportPanel').classList.add('hidden'); $('#nfAddPanel').classList.toggle('hidden'); $('#nfAddName').focus(); });
$('#nfAddCancel').addEventListener('click', () => $('#nfAddPanel').classList.add('hidden'));
$('#nfAddSave').addEventListener('click', async () => {
  const name = $('#nfAddName').value.trim(), role = $('#nfAddRole').value.trim(), email = $('#nfAddEmail').value.trim().toLowerCase();
  if (!name) { toast('Enter a name.'); return; }
  if (!nfEmailOk(email)) { toast('Enter a valid email address.'); return; }
  const list = settings.staff || [];
  if (list.some((p) => p.email.toLowerCase() === email)) { toast('That email is already on the list.'); return; }
  await nfStaffSave([...list, { id: nfNewId(), name, role, email, enabled: true }]);
  ['#nfAddName', '#nfAddRole', '#nfAddEmail'].forEach((id) => { $(id).value = ''; });
  $('#nfAddPanel').classList.add('hidden');
  toast(`${name} added — switched on.`);
});
$('#nfImportBtn').addEventListener('click', () => { $('#nfAddPanel').classList.add('hidden'); $('#nfImportPanel').classList.toggle('hidden'); $('#nfImportText').focus(); });
$('#nfImportCancel').addEventListener('click', () => $('#nfImportPanel').classList.add('hidden'));
const nfImported = async (r) => {
  if (!r || r.canceled) return;
  if (!r.ok) { toast(r.error || 'Couldn\'t import.'); return; }
  settings = await window.api.getSettings();
  await nfRefreshMatch();
  $('#nfImportText').value = ''; $('#nfImportPanel').classList.add('hidden');
  toast(`Saved on this laptop: ${r.added} added, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ''}${r.skipped ? `, ${r.skipped} skipped (no email)` : ''}.`);
};
$('#nfImportGo').addEventListener('click', async () => nfImported(await window.api.staffImport($('#nfImportText').value)));
$('#nfImportFile').addEventListener('click', async () => nfImported(await window.api.staffImportFile()));
// Upload: pick the Excel sheet (or CSV) — it's read and saved on this laptop at once.
$('#nfUploadBtn').addEventListener('click', async () => nfImported(await window.api.staffImportFile()));
const nfAll = async (on) => {
  const n = (settings.staff || []).length;
  if (!n || !confirm(`Switch ${on ? 'ON' : 'OFF'} automatic reminders for all ${n} staff?`)) return;
  await nfStaffSave((settings.staff || []).map((p) => ({ ...p, enabled: on })));
};
$('#nfAllOn').addEventListener('click', () => nfAll(true));
$('#nfAllOff').addEventListener('click', () => nfAll(false));
$$('#nfDailySeg button').forEach((b) => b.addEventListener('click', async () => {
  settings = await window.api.saveSettings({ notesDaily: b.dataset.val === 'on' });
  renderNotes();
  toast(settings.notesDaily ? `Daily notes check on, at ${settings.notesDailyTime || '17:30'}.` : 'Daily notes check off.');
}));
$('#nfDailyTime').addEventListener('change', async () => { if ($('#nfDailyTime').value) { settings = await window.api.saveSettings({ notesDailyTime: $('#nfDailyTime').value }); renderNotes(); } });
$('#nfLookback').addEventListener('change', async () => {
  const n = Math.max(1, Math.min(31, parseInt($('#nfLookback').value, 10) || 7));
  settings = await window.api.saveSettings({ notesLookbackDays: n }); renderNotes();
});
$('#nfTestMode').addEventListener('change', async () => { settings = await window.api.saveSettings({ notesTestMode: $('#nfTestMode').checked }); renderNotes(); });
$('#nfTestTo').addEventListener('change', async () => {
  const v = $('#nfTestTo').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { toast('Enter one email address for test mode.'); return; }
  settings = await window.api.saveSettings({ notesTestTo: v }); renderNotes();
});
// Range — "Today" by default; remembered on this Mac.
function nfPreset(p) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  let a = new Date(t), b = new Date(t);
  if (p === 'yesterday') { a.setDate(t.getDate() - 1); b = new Date(a); }
  if (p === '7') a.setDate(t.getDate() - 6);
  $('#nfFrom').value = isoDay(a); $('#nfTo').value = isoDay(b);
  $$('#nfPresets button').forEach((x) => x.classList.toggle('active', x.dataset.p === p));
  nfRangeNote();
}
function nfRangeNote() {
  const a = $('#nfFrom').value, b = $('#nfTo').value;
  const days = a && b ? Math.round((new Date(b) - new Date(a)) / 86400000) + 1 : 0;
  $('#nfRangeNote').textContent = days > 31 ? 'Pick up to 31 days.' : days > 0 ? `Checks every visit marked Seen in ${days === 1 ? 'this day' : `these ${days} days`}.` : 'Pick a start date on or before the end date.';
  $('#nfRunBtn').disabled = NF.running || days <= 0 || days > 31;
}
$$('#nfPresets button').forEach((b) => b.addEventListener('click', () => nfPreset(b.dataset.p)));
['#nfFrom', '#nfTo'].forEach((id) => $(id).addEventListener('change', () => { $$('#nfPresets button').forEach((x) => x.classList.remove('active')); nfRangeNote(); }));
nfPreset('today');
uvPreset('7');
pckPreset('30');
$('#nfRunBtn').addEventListener('click', async () => {
  if (NF.running) return;
  NF.running = true;
  $('#nfRunBtn').disabled = true; $('#nfSendBtn').disabled = true; $('#nfRunBtn').textContent = 'Checking…';
  $('#nfIcon').textContent = '⏳'; $('#nfTitle').textContent = 'Checking notes…';
  $('#nfSub').textContent = 'Practice Fusion is open in Chrome. Leave it running.';
  const r = await window.api.notesRun({ start: isoToMDY($('#nfFrom').value), end: isoToMDY($('#nfTo').value) });
  NF.running = false;
  $('#nfRunBtn').textContent = 'Check notes';
  nfRangeNote();
  if (!r || !r.ok) toast(r && r.error ? r.error : 'The notes check stopped.');
  else NF.tab = 'missing';
  await refresh();
});
$('#nfSendBtn').addEventListener('click', async () => {
  const missing = ((settings.notesCheck && settings.notesCheck.notes) || []).filter(nfNeedsNote);
  const therapists = new Set(missing.map((n) => n.therapist)).size;
  const test = settings.notesTestMode !== false;
  if (!confirm(test ? `Send ${therapists} test reminder${therapists === 1 ? '' : 's'} to ${settings.notesTestTo || 'nabil@highqualityhometherapy.com'}?` : `Email ${therapists} therapist${therapists === 1 ? '' : 's'} about ${missing.length} missing note${missing.length === 1 ? '' : 's'}?`)) return;
  $('#nfSendBtn').disabled = true; $('#nfSendBtn').textContent = 'Sending…';
  $('#nfLiveCard').classList.remove('hidden');
  const r = await window.api.notesSend();
  await refresh();
  if (!r || !r.ok) toast(r && r.error ? r.error : 'Couldn\'t send the reminders.');
  else {
    const firstError = r.failed ? ((settings.notesEmailLog || []).find((l) => !l.ok) || {}).error : '';
    toast(r.failed ? `${r.sent} sent · ${r.failed} not sent: ${firstError || 'see Sent'}` : `${r.sent} reminder${r.sent === 1 ? '' : 's'} sent.`);
    NF.tab = 'log'; renderNotes();
  }
});
// Live progress: what it's doing now, how far along, and each client's result.
const NFP = { ok: 0, need: 0, unknown: 0 };
function nfPhase(text) {
  const t = String(text || '').trim();
  if (/^\(\d+\/\d+\)/.test(t)) return 'Checking each client\'s note…';
  if (/sign|log ?in|security|verification|code/i.test(t)) return 'Signing in to Practice Fusion…';
  if (/^\d{2}\/\d{2}\/\d{4}:|schedule/i.test(t)) return 'Reading the Practice Fusion schedule…';
  if (/✉︎|email|reminder/i.test(t)) return 'Emailing reminders…';
  if (/^Opening \d+ client/.test(t)) return 'Opening each client\'s note…';
  return t.replace(/^\s*[⚠︎✓]\s*/, '');
}
function nfResult(v) {
  if (v.note === 'done') return '<span class="nf-badge ok">✓ Complete</span>';
  if (v.note === 'missing') return '<span class="nf-badge late">✗ No note yet</span>';
  if (v.note === 'incomplete') return `<span class="nf-badge late">✗ ${escapeHtml(v.emptySections.join(', '))} not filled in</span>`;
  return '<span class="nf-badge unk">? Couldn\'t read the note</span>';
}
function nfTally() {
  $('#nfTally').innerHTML = NFP.ok + NFP.need + NFP.unknown
    ? `<span class="ok">✓ ${NFP.ok} complete</span><span class="late">✗ ${NFP.need} need${NFP.need === 1 ? 's' : ''} the therapist</span>${NFP.unknown ? `<span class="unk">? ${NFP.unknown} couldn't be read</span>` : ''}` : '';
}
$('#nfCc').addEventListener('change', async () => {
  const list = $('#nfCc').value.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  const bad = list.filter((x) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
  if (bad.length) { toast(`Not an email address: ${bad.join(', ')}`); return; }
  settings = await window.api.saveSettings({ notesCc: list.join(', ') });
  renderNotes();
  toast(list.length ? `CC saved: ${list.join(', ')}` : 'No one is CC\'d now.');
});
$('#nfTestEmailBtn').addEventListener('click', async () => {
  const btn = $('#nfTestEmailBtn');
  const out = $('#nfTestEmailResult');
  btn.disabled = true; btn.textContent = 'Sending…'; out.textContent = ''; out.style.color = '';
  const r = await window.api.notesTestEmail();
  btn.disabled = false; btn.textContent = 'Send test reminder';
  if (r && r.ok) { out.textContent = `✓ Sent to ${r.to}${r.cc ? `, cc ${r.cc}` : ''} — check that inbox (and its spam folder).`; out.style.color = 'var(--good)'; }
  else {
    out.textContent = `✗ Not sent: ${(r && r.error) || 'unknown error'}${r && r.notConfigured ? ' — fill in the Email section on the Alerts page.' : ''}`;
    out.style.color = 'var(--bad)';
  }
});
window.api.onNotesProgress((p) => {
  if (!p) return;
  $('#nfLiveCard').classList.remove('hidden');
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  $('#nfBar').style.width = `${pct}%`;
  $('#nfProgCount').textContent = p.total ? `${p.done} of ${p.total} client${p.total === 1 ? '' : 's'}` : '';
  if (!p.patientName) return;
  for (const v of p.visits) NFP[v.note === 'done' ? 'ok' : v.note === 'unknown' ? 'unknown' : 'need'] += 1;
  nfTally();
  const row = document.createElement('div');
  row.className = 'nf-feed-row';
  row.innerHTML = `<div class="nf-feed-name">${escapeHtml(p.patientName)}</div>${p.visits.map((v) => `
    <div class="nf-feed-visit"><span class="muted">${escapeHtml(v.time || v.date)} · ${escapeHtml(v.therapist || '')}${v.source === 'schedule' ? ' · by schedule' : ''}</span>${nfResult(v)}</div>`).join('')}`;
  $('#nfFeed').prepend(row);
});
window.api.onNotesStep((s) => {
  if (!s) return;
  const log = $('#nfLog');
  if (s.reset) {
    log.innerHTML = ''; $('#nfFeed').innerHTML = ''; $('#nfBar').style.width = '0%'; $('#nfProgCount').textContent = '';
    NFP.ok = NFP.need = NFP.unknown = 0; nfTally();
    $('#nfLiveCard').classList.remove('hidden');
    $('#nfLiveCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  $('#nfPhase').textContent = nfPhase(s.text);
  const prev = log.querySelector('.live-line.cur'); if (prev) prev.classList.remove('cur');
  const line = document.createElement('div');
  line.className = 'live-line cur';
  line.innerHTML = `<span class="t">${fmtClock(s.at)}</span><span>${escapeHtml(s.text || '')}</span>`;
  log.appendChild(line); log.scrollTop = log.scrollHeight;
});
window.api.onNotesResult(async () => { settings = await window.api.getSettings(); await nfRefreshMatch(); });
window.api.onNotesFinished(() => { const c = $('#nfLog .live-line.cur'); if (c) c.classList.remove('cur'); $('#nfPhase').textContent = 'Finished.'; });

/* -------------------------------- events -------------------------------- */
function fmtClock(iso) {
  try { return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  catch { return ''; }
}
// Live feed: turns the engine's one-line steps into a readable activity view —
// phases, one collapsible card per patient, and highlighted problems.
const LV = { feed: null, group: null, raw: [], booked: 0, skipped: 0, problems: 0, follow: true };
const LV_DETAIL = /^(Date|Time|Clinician|Service|Line \d+|Service boxes|Location|Units)\b|^Self-pay —|^Saving |^Filled \(dry run|^Scheduling warning/;
function lvKind(t) {
  if (/^Done —/.test(t)) return 'done';
  if (/^Booked .*✓/.test(t)) return 'booked';
  if (/^Skip /.test(t)) return 'skip';
  // The end-of-run list ("Not booked (3) — …", "Booked, but check (1):", "• …"): shown, never counted twice.
  if (/^(Not booked \(|Booked, but check \(|• )/.test(t)) return 'summary';
  if (/^(Could not book|Not booked:|Alert:)|could NOT|⚠︎|failed|error/i.test(t)) return 'problem';
  if (/^Client: /.test(t)) return 'client';
  if (LV_DETAIL.test(t)) return 'detail';
  return 'phase';
}
function lvLine(time, html, cls) {
  const d = document.createElement('div');
  d.className = 'lv-line ' + cls;
  d.innerHTML = `<span class="t">${escapeHtml(time)}</span>${html}`;
  return d;
}
function lvStats() {
  $('#lvBooked').textContent = LV.booked; $('#lvSkipped').textContent = LV.skipped; $('#lvProblems').textContent = LV.problems;
  $('#lvProblems').parentElement.classList.toggle('on', LV.problems > 0);
}
function lvCloseGroup() {
  const g = LV.group; if (!g) return;
  if (!g.el.classList.contains('has-problem')) g.el.classList.add('collapsed');
  g.el.classList.remove('active');
  LV.group = null;
}
function lvOpenGroup(name, time) {
  lvCloseGroup();
  const el = document.createElement('div');
  el.className = 'lv-group active';
  el.innerHTML = `<button class="lv-g-head"><span class="lv-g-dot"></span><span class="lv-g-name">${escapeHtml(name)}</span><span class="lv-g-state"></span><span class="lv-g-time">${escapeHtml(time)}</span></button><div class="lv-g-body"></div>`;
  el.querySelector('.lv-g-head').addEventListener('click', () => el.classList.toggle('collapsed'));
  LV.group = { el, body: el.querySelector('.lv-g-body') };
  lvState(LV.group, 'working', 'Booking…');
  LV.feed.appendChild(el);
}
function lvState(g, state, label) { g.el.dataset.state = state; g.el.querySelector('.lv-g-state').textContent = label; }
function lvAdd(s) {
  const t = String(s.text || '').trim(); if (!t) return;
  const time = fmtClock(s.at);
  const span = `<span>${escapeHtml(t)}</span>`;
  LV.raw.push(`${time}  ${t}`);
  const kind = lvKind(t);
  if (kind !== 'detail' && kind !== 'summary') $('#lvNow').textContent = t.replace(/\s*✓$/, '');

  if (kind === 'client') {
    lvOpenGroup(t.replace(/^Client:\s*/, '').replace(/\s*\[.*?\]/, '').replace(/\s*\(.*\)/, '').replace(/\s*✓\s*$/, '').trim(), time);
    LV.group.body.appendChild(lvLine(time, span, 'lv-detail'));
  } else if (kind === 'detail' && LV.group) {
    LV.group.body.appendChild(lvLine(time, span, 'lv-detail'));
    if (/^Filled \(dry run/.test(t)) lvState(LV.group, 'checked', 'Checked — not saved');
  } else if (kind === 'booked') {
    LV.booked += 1;
    if (LV.group) { lvState(LV.group, 'booked', 'Booked ✓'); LV.group.body.appendChild(lvLine(time, span, 'lv-detail')); lvCloseGroup(); }
    else LV.feed.appendChild(lvLine(time, span, 'lv-booked'));
  } else if (kind === 'problem') {
    // Count each patient once, however many warning lines they produce.
    if (!(LV.group && LV.group.el.classList.contains('has-problem'))) LV.problems += 1;
    // "Client: could NOT find "X"" — the patient's card starts with the problem.
    const nf = /^Client: could NOT find "(.+?)"/.exec(t);
    if (nf) { lvOpenGroup(nf[1], time); lvState(LV.group, 'failed', 'Not found'); }
    const line = lvLine(time, span, 'lv-problem');
    if (LV.group) {
      LV.group.el.classList.add('has-problem'); LV.group.el.classList.remove('collapsed');
      if (/^Could not book/.test(t)) lvState(LV.group, 'failed', 'Not booked');
      else if (LV.group.el.dataset.state === 'working') lvState(LV.group, 'warn', 'Check this');
      LV.group.body.appendChild(line);
    } else LV.feed.appendChild(line);
  } else if (kind === 'summary') {
    lvCloseGroup();
    LV.feed.appendChild(lvLine(time, /^• /.test(t) ? span : `<strong>${escapeHtml(t)}</strong>`, 'lv-problem'));
  } else if (kind === 'skip') {
    LV.skipped += 1;
    lvCloseGroup();
    const m = /^Skip (.+?)(?: on \S+)? — (.+)$/.exec(t);
    LV.feed.appendChild(lvLine(time, `<span class="lv-tag">Skipped</span><span><strong>${escapeHtml(m ? m[1] : t)}</strong>${m ? ' — ' + escapeHtml(m[2]) : ''}</span>`, 'lv-skip'));
  } else if (kind === 'done') {
    lvCloseGroup();
    const d = document.createElement('div');
    d.className = 'lv-done';
    d.innerHTML = `<span class="lv-done-ic">✓</span><span>${escapeHtml(t.replace(/^Done —\s*/, 'Finished — '))}</span>`;
    LV.feed.appendChild(d);
    $('#lvNow').textContent = 'Finished';
  } else if (LV.group && !/^(Reading|Opening|Signing|Signed|Starting|Sync|Morning|SimplePractice calendar)/.test(t)) {
    LV.group.body.appendChild(lvLine(time, span, 'lv-detail'));
  } else {
    lvCloseGroup();
    const milestone = /✓$|^(Reading|Sync|Morning|Starting)/.test(t);
    LV.feed.appendChild(lvLine(time, span, 'lv-phase' + (milestone ? ' lv-milestone' : '')));
  }
  lvStats();
  if (LV.follow) LV.feed.scrollTop = LV.feed.scrollHeight;
  else $('#lvJump').classList.remove('hidden');
}
function lvReset() {
  Object.assign(LV, { group: null, raw: [], booked: 0, skipped: 0, problems: 0, follow: true });
  LV.feed.innerHTML = '';
  $('#lvNow').textContent = 'Starting…';
  $('#lvJump').classList.add('hidden');
  $('#liveCard').classList.add('running');
  lvStats();
}
LV.feed = $('#liveLog');
LV.feed.addEventListener('scroll', () => {
  LV.follow = LV.feed.scrollHeight - LV.feed.scrollTop - LV.feed.clientHeight < 40;
  if (LV.follow) $('#lvJump').classList.add('hidden');
});
$('#lvJump').addEventListener('click', () => { LV.follow = true; LV.feed.scrollTop = LV.feed.scrollHeight; $('#lvJump').classList.add('hidden'); });
$('#lvDetails').addEventListener('change', (e) => {
  $('#liveCard').classList.toggle('show-details', e.target.checked);
  try { localStorage.setItem('lvDetails', e.target.checked ? '1' : ''); } catch {}
});
try { if (localStorage.getItem('lvDetails')) { $('#lvDetails').checked = true; $('#liveCard').classList.add('show-details'); } } catch {}
$('#lvExpand').addEventListener('click', () => {
  const on = $('#liveCard').classList.toggle('expanded');
  $('#lvExpand').textContent = on ? 'Close' : 'Expand';
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#liveCard').classList.contains('expanded')) $('#lvExpand').click();
});
$('#lvCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(LV.raw.join('\n')); toast('Log copied.'); } catch { toast('Could not copy the log.'); }
});

window.api.onLiveStep((s) => {
  if (!s) return;
  if (s.reset) { lvReset(); $('#liveCard').classList.remove('hidden'); showView('home'); }
  lvAdd(s);
});
window.api.onRunFinished(() => { lvCloseGroup(); $('#liveCard').classList.remove('running'); refresh(); });
window.api.onRunStatus((s) => { if (s && s.phase === 'running') $('#statusIcon').textContent = '⏳'; });

/* --------------------------------- init --------------------------------- */
(async () => {
  await refresh();
  renderWorkflowList();
  loadAlerts();
  // The step-by-step tutorial is retired: the screens are already built in, so
  // first-run setup is just "enter your logins" on the Connection page.
})();
