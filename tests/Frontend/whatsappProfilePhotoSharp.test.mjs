// Malik 2026-12-18: "WhatsApp profile photo failed. No image processing
// library available." Baileys updateProfilePicture -> generateProfilePicture
// dynamically imports sharp (or jimp); sharp was only a transitive peer in
// node_modules and electron-builder's explicit file list excluded it, so
// the installed app had no image library. Pin: sharp is a direct
// dependency, packaged + asar-unpacked (native @img binaries, plain-node
// sidecar), and Baileys really processes a real image with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('sharp is a direct dependency and packaged for the sidecar', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies?.sharp, 'sharp must be a direct dependency');
  const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
  for (const entry of [
    'node_modules/sharp/**/*',
    'node_modules/@img/**/*',
    'node_modules/detect-libc/**/*',
    'node_modules/semver/**/*',
  ]) {
    // Once under asarUnpack, once under files.
    assert.equal(yml.split(entry).length - 1, 2, `${entry} in asarUnpack + files`);
  }
});

test('Baileys generateProfilePicture processes a real image via sharp', async () => {
  const { default: sharp } = await import('sharp');
  const png = await sharp({
    create: { width: 900, height: 700, channels: 3, background: { r: 10, g: 120, b: 60 } },
  }).png().toBuffer();
  const { generateProfilePicture } = await import('@whiskeysockets/baileys');
  const { img } = await generateProfilePicture(png);
  const meta = await sharp(img).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 640);
});
