// App Update (version check + banner) — web-adapted port of the .NET
// SystemUpdateController (native-win/src/Karobar.Api/Controllers/
// SystemUpdateController.cs) and its AppUpdateNotification.jsx banner.
//
// WEB ADAPTATION (approved plan): there is NO self-install here. Updates to
// the Node app arrive via `git pull` on the `nodejs` branch, so this router
// only answers two questions:
//   GET /api/system/version      — what commit is this server running?
//   GET /api/system/check-update — is there a newer `nodejs` commit on GitHub?
// There is deliberately NO POST /api/system/install-update and NO
// GET /api/system/update-progress (the .NET desktop updater bridge has no
// equivalent in this Node backend; the banner tells the operator to pull).
//
// Remote check: unauthenticated GET to the public GitHub API for the nodejs
// branch head (https://api.github.com/repos/shzdasim/Karobar-App/commits/
// nodejs). The result is cached server-side for 15 minutes (?force=1
// bypasses the cache) and a GitHub failure is reported as
// ok:false / check_available:false — never faked as "up to date" (same rule
// as the .NET controller's offline fallback).
//
// Local version: `git rev-parse` / `git log` on this repo when a .git checkout
// is present; otherwise the latest commit SHA recorded in
// ~/workspace/Karobar-App.muse-github-snapshot-sync.json (latest_head).
// No SHA is hard-coded here.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();

const REPO = 'shzdasim/Karobar-App';
const BRANCH = 'nodejs';
const GITHUB_COMMITS_URL = `https://api.github.com/repos/${REPO}/commits/${BRANCH}`;
const GITHUB_BRANCH_URL = `https://github.com/${REPO}/commits/${BRANCH}`;
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const GIT_TIMEOUT_MS = 5000;
const GITHUB_TIMEOUT_MS = 10000;

// server/src/routes/appUpdate.js -> repo root (server/ is one level down).
const APP_ROOT = path.join(__dirname, '..', '..');
const SNAPSHOT_PATH = path.join(os.homedir(), 'workspace', 'Karobar-App.muse-github-snapshot-sync.json');

// User-facing app version from the ROOT package.json (e.g. "3.0.16").
// NOTE: APP_ROOT here is actually server/ (routes -> src -> server), so the
// root package.json is one level above it — server/package.json is 1.0.0.
let appVersionCache = null;
function readAppVersion() {
  if (appVersionCache !== null) return appVersionCache;
  // Packaged Electron app: main.cjs sets KAROBAR_APP_VERSION to the
  // effective (patch-aware) version. The root package.json is not present
  // next to the asar/patch, so the file read below returns null there —
  // the app would report no version at all. Prefer the env value when set.
  const envVersion = (process.env.KAROBAR_APP_VERSION || '').trim();
  if (envVersion) {
    appVersionCache = envVersion;
    return appVersionCache;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, '..', 'package.json'), 'utf8'));
    appVersionCache = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    appVersionCache = null;
  }
  return appVersionCache;
}

function execFileAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: GIT_TIMEOUT_MS, ...opts }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

// Local checkout branch, read dynamically (SQ1-BUG-07): the hardcoded
// 'nodejs' was wrong on the `sqlite` branch. Cached; falls back to BRANCH
// (the remote/update branch) when git is unavailable (e.g. an Electron
// build with no .git checkout).
let localBranchCache = null;
async function readLocalBranch() {
  if (localBranchCache !== null) return localBranchCache;
  try {
    const out = await execFileAsync('git', ['-C', APP_ROOT, 'rev-parse', '--abbrev-ref', 'HEAD']);
    const b = String(out).trim();
    localBranchCache = /^[A-Za-z0-9/_.-]+$/.test(b) ? b : BRANCH;
  } catch {
    localBranchCache = BRANCH;
  }
  return localBranchCache;
}

// Local version: the snapshot file's latest_head FIRST, then git log.
// The snapshot is authoritative here: pushes go through the GitHub connector,
// so the local branch HEAD is stale (it still points at f5004e8) while the
// snapshot records the newest pushed commit. Git is only a fallback for a
// checkout without a snapshot file.
// Returns { commit_sha, commit_short, committed_at, message, source }
// with nulls when neither source can answer.
let localCache = null; // { at, value }
async function readLocalVersion() {
  if (localCache && Date.now() - localCache.at < 60 * 1000) return localCache.value;
  let value = { commit_sha: null, commit_short: null, committed_at: null, message: null, source: null };
  try {
    const out = await execFileAsync('git', ['-C', APP_ROOT, 'log', '-1', '--format=%H%x00%cI%x00%s']);
    const [sha, date, subject] = String(out).split('\x00');
    if (sha && /^[0-9a-f]{40}$/.test(sha.trim())) {
      value = {
        commit_sha: sha.trim(),
        commit_short: sha.trim().slice(0, 7),
        committed_at: (date || '').trim() || null,
        message: (subject || '').trim() || null,
        source: 'git',
      };
    }
  } catch {
    // Not a git checkout — fall through to snapshot.
  }
  if (!value.commit_sha) {
    try {
      const snap = JSON.parse(await fs.promises.readFile(SNAPSHOT_PATH, 'utf8'));
      const sha = typeof snap.latest_head === 'string' ? snap.latest_head.trim() : '';
      if (/^[0-9a-f]{40}$/.test(sha)) {
        const match = Array.isArray(snap.commits)
          ? snap.commits.find((c) => typeof c.sha === 'string' && sha.startsWith(c.sha))
          : null;
        value = {
          commit_sha: sha,
          commit_short: sha.slice(0, 7),
          committed_at: match && match.date ? match.date : null,
          message: match && match.message ? match.message : null,
          source: 'snapshot',
        };
      }
    } catch {
      // No snapshot either — value stays all-null.
    }
  }
  localCache = { at: Date.now(), value };
  return value;
}

// Remote nodejs branch head from the public GitHub API, cached 15 minutes.
// Returns { ok, commit_sha, commit_short, message, committed_at, url,
//           cached, checked_at } or { ok:false, error } on failure.
let remoteCache = null; // { at, value }
async function readRemoteHead({ force = false } = {}) {
  const now = Date.now();
  if (!force && remoteCache && now - remoteCache.at < CACHE_TTL_MS) {
    return { ...remoteCache.value, cached: true };
  }
  try {
    const res = await fetch(GITHUB_COMMITS_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Karobar-App-Node' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`GitHub API returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const sha = typeof data.sha === 'string' ? data.sha.trim() : '';
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error('GitHub API returned an unexpected response (no commit SHA).');
    }
    const value = {
      ok: true,
      commit_sha: sha,
      commit_short: sha.slice(0, 7),
      message: data.commit && typeof data.commit.message === 'string'
        ? data.commit.message.split('\n')[0]
        : null,
      committed_at: data.commit && data.commit.committer && data.commit.committer.date
        ? data.commit.committer.date
        : null,
      url: data.html_url || GITHUB_BRANCH_URL,
      checked_at: new Date(now).toISOString(),
    };
    remoteCache = { at: now, value };
    return { ...value, cached: false };
  } catch (e) {
    return { ok: false, error: e.message || 'Could not reach GitHub.' };
  }
}

// --- Backend identity (watcher service, 2026-12-19) ---------------------
// The headless watcher service runs this same backend with
// KAROBAR_WATCHER_SERVICE=1 so the desktop shell can tell "attached to
// the always-on service" apart from "fallback backend spawned by the
// window" (closing Karobar must not kill OTP/order watching when the
// service owns the backend). db_fingerprint identifies WHICH database
// file this process serves without leaking its path: first 16 hex
// chars of sha256(resolved absolute SQLITE_PATH) — the shell computes
// the same value from the path it configured and refuses to attach to
// a service serving a different shop database. Null under MySQL
// (no SQLite file to fingerprint). pid/started_at let the shell and
// Settings prove a restart really happened.
const PROCESS_STARTED_AT = new Date(
  Date.now() - Math.round(process.uptime() * 1000)).toISOString();

function isWatcherServiceEnv(env = process.env) {
  return /^(1|true|yes|on)$/i.test(
    String(env.KAROBAR_WATCHER_SERVICE || '').trim());
}

function dbFingerprint(env = process.env) {
  if ((env.DB_DRIVER || 'sqlite').toLowerCase() === 'mysql') return null;
  // Default mirrors server/src/db-sqlite.js (server/karobar.sqlite);
  // routes/ is server/src/routes, so two levels up is server/.
  const sqlitePath = env.SQLITE_PATH
    || path.join(__dirname, '..', '..', 'karobar.sqlite');
  return crypto.createHash('sha256')
    .update(path.resolve(sqlitePath)).digest('hex').slice(0, 16);
}

function watcherIdentity(env = process.env) {
  return {
    watcher_service: isWatcherServiceEnv(env),
    db_fingerprint: dbFingerprint(env),
    pid: process.pid,
    started_at: PROCESS_STARTED_AT,
  };
}

function wantsForce(req) {
  const f = req.query.force;
  return f === '1' || f === 'true' || f === 'yes';
}

// GET /api/system/version — public, mirrors .NET Version() ([AllowAnonymous]).
// Current running commit + branch; no GitHub call.
router.get('/system/version', async (req, res, next) => {
  try {
    const local = await readLocalVersion();
    res.json({
      ok: true,
      app_name: 'Karobar-App',
      runtime: 'node',
      repository: REPO,
      branch: await readLocalBranch(),
      current_version: readAppVersion(),
      current_commit: local.commit_sha,
      current_commit_short: local.commit_short,
      commit_sha: local.commit_sha,
      committed_at: local.committed_at,
      message: local.message,
      commit_source: local.source,
      // watcher_service / db_fingerprint / pid / started_at — see
      // watcherIdentity() above. Public like the rest of this route:
      // a truncated path hash, no path, no secrets.
      ...watcherIdentity(),
      checked_at: new Date().toISOString(),
    });
  } catch (e) { next(e); }
});

// GET /api/system/check-update — authenticated, admin-only in practice.
// NOTE: 'system.view' is NOT yet in the PERMISSIONS array in server/src/
// seed.js (the coordinator adds it when integrating). requirePerm() lets
// Admin through regardless (see can() in server/src/auth.js), so until the
// permission is seeded this endpoint is Admin-only; once seeded it can be
// granted to other roles too. ?force=1 bypasses the 15-minute GitHub cache.
router.get('/system/check-update', authMiddleware, requirePerm('system.view'), async (req, res, next) => {
  try {
    const local = await readLocalVersion();
    const remote = await readRemoteHead({ force: wantsForce(req) });
    const checkedAt = new Date().toISOString();
    const base = {
      app_name: 'Karobar-App',
      runtime: 'node',
      repository: REPO,
      branch: await readLocalBranch(),
      current_version: readAppVersion(),
      current_commit: local.commit_sha,
      current_commit_short: local.commit_short,
      latest_commit: remote.ok ? remote.commit_sha : null,
      latest_commit_short: remote.ok ? remote.commit_short : null,
      latest_message: remote.ok ? remote.message : null,
      latest_committed_at: remote.ok ? remote.committed_at : null,
      release_url: GITHUB_BRANCH_URL,
      checked_at: checkedAt,
      cached: remote.ok ? Boolean(remote.cached) : false,
    };
    // Never fake "up to date" when GitHub could not be reached — the banner
    // must stay silent instead of telling the operator nothing is available.
    if (!remote.ok) {
      return res.json({
        ...base,
        ok: false,
        check_available: false,
        update_available: false,
        message: `Could not check for updates: ${remote.error} Please check the internet connection and try again.`,
      });
    }
    let updateAvailable = false;
    if (local.commit_sha && local.commit_sha.toLowerCase() !== remote.commit_sha.toLowerCase()) {
      let isAncestor = false;
      try {
        await execFileAsync('git', ['-C', APP_ROOT, 'merge-base', '--is-ancestor', remote.commit_sha, local.commit_sha]);
        isAncestor = true;
      } catch {
        isAncestor = false;
      }
      updateAvailable = !isAncestor;
    }
    return res.json({
      ...base,
      ok: true,
      check_available: true,
      update_available: updateAvailable,
      message: updateAvailable
        ? `A newer commit is available on the ${BRANCH} branch (${remote.commit_short}). Pull the latest code with \`git pull origin ${BRANCH}\` and restart the server to update.`
        : `Karobar-App is up to date on the ${BRANCH} branch (${local.commit_short || 'unknown commit'}).`,
    });
  } catch (e) { next(e); }
});

module.exports = router;
// Exported for connect-info (customerApp.js) and unit tests — one
// definition of the env flag / fingerprint, never re-derived.
module.exports.watcherIdentity = watcherIdentity;
module.exports.isWatcherServiceEnv = isWatcherServiceEnv;
module.exports.dbFingerprint = dbFingerprint;
