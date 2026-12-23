'use strict';

const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { app, shell } = require('electron');

/**
 * Manual update check against GitHub Releases — works WITHOUT code signing.
 *
 * We don't silently swap the app bundle (that path needs Apple signing). Instead
 * we ask GitHub for the latest release, compare versions, and if there's a newer
 * one we hand the user the new installer (.dmg) to drop in. One click → download
 * → install. Exactly how an unsigned app ships updates.
 */

const REPO = 'hatimhtm/practicesync'; // owner/repo holding the public releases

function getLatestRelease() {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.github.com',
      path: `/repos/${REPO}/releases/latest`,
      method: 'GET',
      headers: { 'User-Agent': 'Hope Assistant', Accept: 'application/vnd.github+json' },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('timed out')));
    req.end();
  });
}

/** Compare dotted versions: 1 if a>b, -1 if a<b, 0 if equal. */
function cmpVer(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

let downloadUrl = null; // the .dmg for the newest version, for this Mac's chip
let downloadSize = 0;    // its size, to know the whole file arrived
let releasePage = null;  // the release's page — always there, unlike a file mid-upload

/** This Mac's installer in a release: "…-Intel-…" for Intel Macs, the other one
 *  for Apple Silicon. Never the other chip's — that one wouldn't run. */
function installerFor(rel) {
  const dmgs = ((rel && rel.assets) || []).filter((a) => /\.dmg$/i.test(a.name || '') && (!a.state || a.state === 'uploaded'));
  const intel = (a) => /intel|x64/i.test(a.name || '');
  return dmgs.find((a) => intel(a) === (process.arch === 'x64')) || null;
}

async function check({ onStatus, quiet } = {}) {
  // On the launch check (quiet) we only speak up if there's actually an update —
  // no "checking…" or "couldn't check" noise. The manual button reports all.
  const say = (s) => { if (quiet && s.phase !== 'available') return; try { onStatus && onStatus(s); } catch {} };
  say({ phase: 'checking' });
  try {
    const rel = await getLatestRelease();
    const latest = rel.tag_name || rel.name || '';
    const current = app.getVersion();
    if (latest && cmpVer(latest, current) > 0) {
      const dmg = installerFor(rel);
      releasePage = rel.html_url || null;
      if (!dmg) {
        // The release is out but this Mac's installer is still being uploaded.
        downloadUrl = null;
        say({ phase: 'error', error: `Version ${latest.replace(/^v/i, '')} is still being uploaded — try again in a few minutes.` });
        return;
      }
      downloadUrl = dmg.browser_download_url;
      downloadSize = dmg.size || 0;
      say({ phase: 'available', version: latest.replace(/^v/i, '') });
    } else {
      say({ phase: 'none', version: current });
    }
  } catch (e) {
    // No releases yet, offline, etc. — stay quiet, just report it.
    say({ phase: 'error', error: String((e && e.message) || e) });
  }
}

/** Download a URL to a file, following GitHub's redirect to S3, reporting %. */
function download(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const fail = (e) => { try { fs.unlink(dest, () => {}); } catch {} reject(e); }; // never leave a truncated .dmg
    const get = (u, redirects) => {
      https.get(u, { headers: { 'User-Agent': 'Hope Assistant' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
          res.resume(); return get(new URL(res.headers.location, u).href, redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let done = 0;
        const file = fs.createWriteStream(dest);
        res.on('data', (c) => { done += c.length; if (total && onProgress) onProgress(Math.round((done / total) * 100)); });
        res.on('error', fail);
        file.on('error', fail);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve(dest)));
      }).on('error', reject);
    };
    get(url, 0);
  });
}

/** Close installer windows left from earlier updates (one in use stays). */
async function ejectOldInstallers(volumes = '/Volumes') {
  let names = [];
  try { names = fs.readdirSync(volumes).filter((n) => /^Hope (Billing )?Assistant( \d+)?$/.test(n)); } catch {}
  for (const n of names) {
    const vol = path.join(volumes, n);
    if (app.getPath('exe').startsWith(`${vol}/`)) continue;
    await new Promise((done) => execFile('/usr/bin/hdiutil', ['detach', '-quiet', vol], { timeout: 10000 }, () => done()));
  }
}

/**
 * The "Update now" action: download the new .dmg in-app (with progress), then
 * open it so the user just drags Hope Assistant onto Applications. Falls back to a
 * plain browser download if anything goes wrong. Unsigned apps can't silently
 * self-replace on macOS, so this is the cleanest one-button update there is.
 */
async function downloadAndOpen({ onStatus } = {}) {
  const say = (s) => { try { onStatus && onStatus(s); } catch {} };
  // Ask GitHub again right before downloading: the check may be minutes old, and a
  // release's files can be replaced in the meantime.
  try {
    const rel = await getLatestRelease();
    const dmg = installerFor(rel);
    releasePage = rel.html_url || releasePage;
    if (dmg) { downloadUrl = dmg.browser_download_url; downloadSize = dmg.size || 0; }
    else if (cmpVer(rel.tag_name || '', app.getVersion()) > 0) downloadUrl = null;
  } catch {}
  if (!downloadUrl) {
    say({ phase: 'error', error: 'The new version is still being uploaded — try again in a few minutes.' });
    return;
  }
  // A new file each time: macOS re-opens the installer window it already has for a
  // file of the same name, so an update could show (and reinstall) the last version.
  await ejectOldInstallers();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hope-update-')), 'Hope Billing Assistant-Update.dmg');
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      say({ phase: 'downloading', percent: 0 });
      await download(downloadUrl, dest, (p) => say({ phase: 'downloading', percent: p }));
      if (downloadSize && fs.statSync(dest).size !== downloadSize) throw new Error('incomplete download');
      say({ phase: 'opening' });
      await shell.openPath(dest);
      return;
    } catch {
      try { fs.unlinkSync(dest); } catch {}
      if (attempt < 3) await new Promise((r) => setTimeout(r, 15000));
    }
  }
  // Still nothing: the release PAGE (never a file link that can be missing), where
  // the installers can be downloaded by hand.
  if (releasePage) { try { shell.openExternal(releasePage); } catch {} }
  say({ phase: 'error', error: 'The download didn\'t go through. The release page is open in your browser — download the installer for this Mac from there.' });
}

/** Quiet check on launch — only surfaces if there's something newer. */
function initAutoUpdates({ onStatus } = {}) {
  check({ onStatus, quiet: true }).catch(() => {});
}

module.exports = { installerFor, check, downloadAndOpen, initAutoUpdates };
