// Phone-side live pairing proof (Flutter lane).
//
// Desk side (Node): create a TEST booker → set its PIN → generate a
// pairing code → decode the desk QR PNG (jsqr) → hand the real QR
// payload (or the manual code, if decoding fails) to the Dart harness,
// which drives the REAL PairingService/SyncService against live
// Firebase + the live server. Then clean the TEST booker up.
//
// Run from the app dir with the server up (port 3001):
//   node tool/phone_proof.cjs
//
// Exit 0 = every check passed. Exit 1 = a real failure.
//
// The pairing code and the TEST PIN are single-use values for this run
// only. They are written to /tmp/phone-proof-input.json (deleted at
// the end) and are NEVER printed. The device token never leaves the
// Dart harness (shape-checked only).
process.env.SQLITE_PATH = process.env.SQLITE_PATH || '/home/hatch/workspace/karobar-test-report/sqlite/karobar-real-num.sqlite';
process.env.DB_DRIVER = process.env.DB_DRIVER || 'sqlite';

const { spawnSync } = require('child_process');
const fs = require('fs');
const axios = require('/home/hatch/workspace/karobar-order-booker/stage-1-verify/node_modules/axios');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const { pool } = require('/home/hatch/workspace/Karobar-App/server/src/db');

const BASE = 'http://localhost:3001';
// Which Firebase project the shop under test uses. Project 1
// (karobar-app-399ae) is the default; project 2 (karobar-shop2-test)
// is selected with PROOF_PROJECT_ID=karobar-shop2-test. The Dart
// harness reads the project from the QR's `w` block, so only the
// driver's own checks need this value.
const PROJECT = process.env.PROOF_PROJECT_ID || 'karobar-app-399ae';
const PROOF_CONFIG = process.env.PROOF_CONFIG
  || (PROJECT === 'karobar-app-399ae'
    ? '/home/hatch/workspace/karobar-order-booker/stage-0-spike/phone-config.json'
    : '/home/hatch/workspace/karobar-order-booker/stage-0-spike/phone-config-project2.json');
const APP_DIR = '/home/hatch/workspace/karobar-order-booker/app';
const INPUT_PATH = '/tmp/phone-proof-input.json';
const RESULT_PATH = '/tmp/phone-proof-result.json';
const PIN = '7391'; // non-trivial 4-digit PIN for the TEST booker
const WRONG_PIN = '0000';

function decodeQr(dataUrl) {
  try {
    const base64 = dataUrl.split(',')[1];
    const png = PNG.sync.read(Buffer.from(base64, 'base64'));
    const code = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    if (!code || !code.data) return null;
    const payload = JSON.parse(code.data);
    // The live server emits v2 QRs carrying the shop's web config under
    // `w` (api-contract.md §2); v1 (config under `firebase`) is legacy
    // but still accepted by the app. Anything else is not a pairing QR
    // for this shop. (Fixed 2026-12-04: the old check `v !== 1`
    // rejected every real v2 desk QR and silently fell back to the
    // manual code, so the QR path was never actually proven.)
    if (payload.project !== PROJECT) return null;
    if (payload.v === 2) {
      if (!payload.w || payload.w.projectId !== payload.project) return null;
      return code.data;
    }
    if (payload.v === 1) return code.data;
    return null;
  } catch (e) {
    console.log('QR decode failed, falling back to the manual code:', e.message);
    return null;
  }
}

async function cleanup(bookerId) {
  if (!bookerId) return;
  try {
    await pool.query('DELETE FROM booker_audit_log WHERE booker_user_id = ?', [bookerId]);
    await pool.query('DELETE FROM booker_pairing_codes WHERE booker_user_id = ?', [bookerId]);
    await pool.query('DELETE FROM booker_pairings WHERE booker_user_id = ?', [bookerId]);
    await pool.query("DELETE FROM operator_pins WHERE owner_type = 'user' AND owner_id = ? AND module = 'booker'", [bookerId]);
    await pool.query("DELETE FROM personal_access_tokens WHERE tokenable_id = ? AND name = 'booker_device'", [bookerId]);
    await pool.query("DELETE FROM model_has_roles WHERE model_id = ? AND role_id = (SELECT id FROM roles WHERE name = 'Booker')", [bookerId]);
    await pool.query('DELETE FROM users WHERE id = ?', [bookerId]);
    console.log('cleanup: TEST booker + its codes/pairings/pins/tokens/audit removed');
  } catch (e) {
    console.log('cleanup WARNING:', e.message);
  }
}

async function main() {
  const stamp = Date.now();
  let bookerId = null;
  let ok = true;
  try {
    const login = await axios.post(`${BASE}/api/login`, {
      email: 'admin@example.com', password: 'password',
    });
    const api = axios.create({
      baseURL: BASE,
      headers: { Authorization: `Bearer ${login.data.token}` },
    });

    const created = await api.post('/api/booker/bookers', {
      name: 'TEST-Booker-PhoneProof',
      email: `test-phone-proof-${stamp}@karobar.local`,
    });
    bookerId = created.data.id;
    console.log(`PASS  create TEST booker (id=${bookerId})`);

    const pinSet = await axios.put(`${BASE}/api/operator-pins/assign`, {
      type: 'user', id: bookerId, pin_code: PIN, module: 'booker',
    }, { headers: { Authorization: `Bearer ${login.data.token}` } });
    if (pinSet.status !== 200 || pinSet.data.has_pin !== true) throw new Error('set PIN failed');
    console.log('PASS  set booker PIN (desk endpoint)');

    const gen = await api.post('/api/booker/pairing/generate', { booker_user_id: bookerId });
    if (gen.status !== 200 || gen.data.firebase_project !== PROJECT) {
      throw new Error('generate pairing code failed');
    }
    console.log(`PASS  generate pairing code (business=${gen.data.business_name}, expires in ${gen.data.expires_in_seconds}s)`);

    const qrPayload = decodeQr(gen.data.qr_data_url);
    console.log(qrPayload
      ? 'PASS  decoded the desk QR to the real payload (scan path)'
      : 'NOTE  QR decode unavailable — proof will claim with the manual code');

    fs.writeFileSync(INPUT_PATH, JSON.stringify({
      qrPayload: qrPayload || null,
      manualCode: gen.data.manual_code,
      pin: PIN,
      wrongPin: WRONG_PIN,
      bookerId,
      businessName: gen.data.business_name,
      serverBaseUrl: BASE,
    }));
    fs.rmSync(RESULT_PATH, { force: true });

    console.log('--- running the Dart harness (real PairingService) ---');
    const run = spawnSync('bash', ['-c',
      'source ~/workspace/tools/flutter-env.sh && '
      + `RUN_LIVE_PROOF=1 LIVE_PROOF_INPUT=${INPUT_PATH} LIVE_PROOF_RESULT=${RESULT_PATH} LIVE_PROOF_CONFIG=${PROOF_CONFIG} `
      + 'flutter test test/live/live_pairing_test.dart',
    ], { cwd: APP_DIR, stdio: 'inherit', timeout: 5 * 60 * 1000 });
    if (run.status !== 0) {
      console.log('FAIL  Dart harness did not pass');
      ok = false;
    } else if (!fs.existsSync(RESULT_PATH)) {
      console.log('FAIL  Dart harness passed but wrote no result file');
      ok = false;
    } else {
      const result = JSON.parse(fs.readFileSync(RESULT_PATH, 'utf8'));
      const checks = [
        ['anonymousSignIn', 'anonymous sign-in (spike pattern)'],
        ['paired', 'claim → watcher answered → paired state'],
        ['tokenShapeOk', 'device token shape <id>|<64 hex>'],
        ['pinWrongFalse', 'wrong PIN → false'],
        ['pinOkTrue', 'desk PIN verifies server-side'],
        ['syncStateOk', 'sync/state authenticates with the token'],
        ['disconnectOk', 'disconnect revokes the pairing'],
        ['token401AfterDisconnect', 'token 401s after disconnect'],
      ];
      for (const [key, label] of checks) {
        const passed = result[key] === true;
        if (!passed) ok = false;
        console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}`);
      }
      console.log(`NOTE  claim path: ${result.usedQr ? 'real QR payload (scan)' : 'manual code'}`);
      console.log(`NOTE  booker=${result.bookerName} business=${result.businessName} catalogue=${result.catalogueVersion} shops=${result.shopsVersion}`);
    }
  } catch (e) {
    console.log('PROOF ERROR:', e.response?.data?.message || e.message);
    ok = false;
  } finally {
    await cleanup(bookerId);
    fs.rmSync(INPUT_PATH, { force: true });
    fs.rmSync(RESULT_PATH, { force: true });
  }
  console.log(ok ? '\nPHONE PROOF: ALL CHECKS PASSED' : '\nPHONE PROOF: FAILED');
  process.exit(ok ? 0 : 1);
}

main();
