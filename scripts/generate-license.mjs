#!/usr/bin/env node
/**
 * Karobar App — Offline Ed25519 License Key Generator
 *
 * Usage:
 *   1. Initialize your local Ed25519 keypair (once):
 *      node scripts/generate-license.mjs init
 *      -> Writes private key to keys/license-private.pem (gitignored — keep secret!)
 *      -> Writes public key to server/src/license-public.json (bundled in app)
 *
 *   2. Generate an OPEN license (works on any machine):
 *      node scripts/generate-license.mjs generate --tier platinum --open --customer "Acme Pharmacy"
 *
 *   3. Generate a MACHINE-BOUND license (locked to user's Machine ID shown in installer):
 *      node scripts/generate-license.mjs generate --tier gold --machine KRB-1A2B-3C4D-5E6F-7A8B --days 365
 *
 *   4. Verify a license key:
 *      node scripts/generate-license.mjs verify KRBL.<sig>.<payload> [--machine KRB-...]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PRIVATE_KEY_PATH = path.join(ROOT, 'keys', 'license-private.pem');
const PUBLIC_KEY_PATH = path.join(ROOT, 'server', 'src', 'license-public.json');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function cmdInit(args) {
  if (fs.existsSync(PRIVATE_KEY_PATH) && !args.force) {
    console.error(`Private key already exists at ${PRIVATE_KEY_PATH}. Pass --force to overwrite (existing keys signed with it would no longer verify if replaced).`);
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = pubDer.subarray(pubDer.length - 32);
  const pubB64u = rawPub.toString('base64url');

  fs.mkdirSync(path.dirname(PRIVATE_KEY_PATH), { recursive: true });
  fs.writeFileSync(PRIVATE_KEY_PATH, privPem, { mode: 0o600 });
  fs.writeFileSync(
    PUBLIC_KEY_PATH,
    JSON.stringify(
      {
        algorithm: 'Ed25519',
        publicKeyB64u: pubB64u,
        publicKeyPem: pubPem,
        createdAt: new Date().toISOString(),
      },
      null,
      2
    ) + '\n'
  );
  console.log('Keypair generated successfully!');
  console.log(`  Private key (KEEP SECRET, gitignored): ${PRIVATE_KEY_PATH}`);
  console.log(`  Public key  (bundled in app):          ${PUBLIC_KEY_PATH}`);
}

function cmdGenerate(args) {
  const privPath = args.key ? path.resolve(args.key) : PRIVATE_KEY_PATH;
  if (!fs.existsSync(privPath)) {
    console.error(`Private key not found at ${privPath}. Run: node scripts/generate-license.mjs init`);
    process.exit(1);
  }
  const privateKey = crypto.createPrivateKey(fs.readFileSync(privPath, 'utf8'));

  const tier = String(args.tier || 'platinum').toLowerCase();
  if (!['basic', 'gold', 'platinum'].includes(tier)) {
    console.error(`Invalid --tier "${tier}". Must be basic, gold, or platinum.`);
    process.exit(1);
  }

  const isOpen = Boolean(args.open) || !args.machine;
  const machineId = args.machine ? String(args.machine).trim().toUpperCase() : null;
  if (!isOpen && !/^KRB-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(machineId)) {
    console.warn(`Warning: machine ID "${machineId}" does not match KRB-XXXX-XXXX-XXXX-XXXX format.`);
  }

  const now = Math.floor(Date.now() / 1000);
  let exp = null;
  if (args.days) {
    exp = now + Number(args.days) * 86400;
  } else if (args.expires) {
    const ms = Date.parse(String(args.expires));
    if (Number.isNaN(ms)) {
      console.error(`Invalid --expires date: ${args.expires}`);
      process.exit(1);
    }
    exp = Math.floor(ms / 1000);
  }

  const payload = {
    iss: 'KarobarApp',
    sub: 'KarobarApp',
    iat: now,
    nbf: now - 60,
    ...(exp ? { exp } : {}),
    tier,
    license_type: tier,
    binding: isOpen ? 'open' : 'machine_bound',
    ...(machineId ? { machine_id: machineId } : { machine_id: '*' }),
    ...(args.seats ? { seats: Number(args.seats) } : {}),
    ...(args.customer ? { customer: String(args.customer) } : {}),
    jti: crypto.randomUUID(),
  };

  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = crypto.sign(null, payloadBytes, privateKey);
  const token = `KRBL.${sig.toString('base64url')}.${payloadBytes.toString('base64url')}`;

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.writeFileSync(outPath, token + '\n', 'utf8');
    console.log(`License written to: ${outPath}`);
  }

  console.log('\n=== KAROBAR LICENSE GENERATED ===');
  console.log(`Tier:       ${tier.toUpperCase()}`);
  console.log(`Binding:    ${isOpen ? 'OPEN (Any Machine)' : `MACHINE BOUND (${machineId})`}`);
  console.log(`Expires:    ${exp ? new Date(exp * 1000).toISOString() : 'Never (Lifetime)'}`);
  if (args.customer) console.log(`Customer:   ${args.customer}`);
  console.log('\nLicense Key:\n');
  console.log(token);
  console.log('');
}

function cmdVerify(args) {
  const token = args._[1];
  if (!token) {
    console.error('Usage: node scripts/generate-license.mjs verify <KRBL....> [--machine KRB-...]');
    process.exit(1);
  }
  const verifier = require(path.join(ROOT, 'server', 'src', 'services', 'licenseVerifier.js'));
  const machine = args.machine || undefined;
  const res = verifier.verifySignedKey(token, machine);
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

if (cmd === 'init') cmdInit(args);
else if (cmd === 'generate') cmdGenerate(args);
else if (cmd === 'verify') cmdVerify(args);
else {
  console.log(`Karobar License CLI
Commands:
  init                                        Generate Ed25519 keypair (run once)
  generate [--tier platinum] [--open | --machine KRB-...] [--days 365] [--customer Name] [--out file.lic]
  verify <KRBL....> [--machine KRB-...]       Verify a license key`);
}
