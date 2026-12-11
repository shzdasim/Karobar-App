// WhatsApp-style voice-note player (2026-12-11).
//
// Voice notes must look and feel like real WhatsApp voice notes — a round
// green play button, a waveform, a duration with a mic glyph — never a
// native browser <audio controls> bar. Two kinds of tests, matching the
// split in whatsappMedia.test.mjs (plain node:test, no DOM/React mount):
//   (a) UNIT tests that import the pure helpers in voiceNoteUtils.js
//       directly (duration formatting, deterministic pseudo-waveform,
//       peak sampling).
//   (b) SOURCE-CONTRACT tests that read VoiceNotePlayer.jsx and pin the
//       wiring: hidden <audio>, real decode with a deterministic fallback,
//       clickable waveform for seek, play/pause + mic icons. The live
//       look-and-feel is proven in Playwright (see the voice-note report).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  formatVoiceTime,
  pseudoWaveform,
  samplePeaks,
} from '../../resources/js/components/voiceNoteUtils.js';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

const player = readSrc('resources/js/components/VoiceNotePlayer.jsx');

// --- (a) formatVoiceTime --------------------------------------------------
test('voice time: formats mm:ss, 0:00 for unknown durations', () => {
  assert.equal(formatVoiceTime(0), '0:00');
  assert.equal(formatVoiceTime(5), '0:05');
  assert.equal(formatVoiceTime(65), '1:05');
  assert.equal(formatVoiceTime(125), '2:05');
  assert.equal(formatVoiceTime(600), '10:00');
  assert.equal(formatVoiceTime(NaN), '0:00');
  assert.equal(formatVoiceTime(undefined), '0:00');
  assert.equal(formatVoiceTime(-3), '0:00');
  assert.equal(formatVoiceTime(5.9), '0:05');
});

// --- (a) pseudoWaveform ---------------------------------------------------
test('pseudo waveform: deterministic per message, never flat, bars in range', () => {
  const a = pseudoWaveform(124, 40);
  const b = pseudoWaveform(124, 40);
  assert.equal(a.length, 40, 'must produce the requested bar count');
  assert.deepEqual(a, b, 'same message id must give the same waveform on every render');
  const c = pseudoWaveform(129, 40);
  assert.notDeepEqual(a, c, 'different messages must not share one waveform');
  assert.ok(a.every((v) => v > 0 && v <= 1), 'every bar must be in (0, 1]');
  assert.ok(new Set(a).size > 10, 'the waveform must vary, never a flat line');
});

// --- (a) samplePeaks ------------------------------------------------------
test('peak sampling: one peak per bar, in range, loudest where the audio is', () => {
  const data = new Float32Array(4000);
  for (let i = 0; i < 4000; i++) data[i] = i < 2000 ? 0.1 : 0.9;
  const peaks = samplePeaks(data, 40);
  assert.equal(peaks.length, 40);
  assert.ok(peaks.every((v) => v >= 0 && v <= 1), 'peaks must be normalised to [0, 1]');
  assert.ok(peaks.slice(0, 20).every((v) => v < 0.2), 'the quiet half must sample low');
  assert.ok(peaks.slice(20).every((v) => v > 0.8), 'the loud half must sample high');
  assert.deepEqual(samplePeaks(new Float32Array(0), 40), Array(40).fill(0.15), 'empty audio must not crash');
});

// --- (b) player wiring ----------------------------------------------------
test('player: round green play/pause button, mic glyph, duration', () => {
  assert.ok(player.includes('PlayIcon'), 'must show a play icon');
  assert.ok(player.includes('PauseIcon'), 'must show a pause icon while playing');
  assert.ok(player.includes('MicrophoneIcon'), 'must show a mic glyph like WhatsApp');
  assert.ok(player.includes('rounded-full'), 'the play button must be round');
  assert.ok(player.includes('bg-[#008069]'), 'the play button must be WhatsApp green (light)');
  assert.ok(player.includes('dark:bg-[#25D366]'), 'the play button must be WhatsApp green (dark)');
  assert.ok(player.includes('aria-label={playing ? "Pause voice note" : "Play voice note"}'), 'the button must announce its state');
  assert.ok(player.includes('formatVoiceTime'), 'the duration must render mm:ss');
});

test('player: waveform track that fills with playback and seeks on click', () => {
  assert.ok(player.includes('role="slider"'), 'the waveform must be an accessible seek track');
  assert.ok(player.includes('onClick={seek}'), 'clicking/tapping the waveform must seek');
  assert.ok(player.includes('currentTime = frac * duration'), 'seek must set the audio position from the click fraction');
  assert.ok(player.includes('playedBars'), 'played bars must be coloured differently from unplayed ones');
});

test('player: true decoded waveform with a deterministic fallback', () => {
  assert.ok(player.includes('decodeAudioData'), 'must decode the real audio for a true waveform');
  assert.ok(player.includes('samplePeaks'), 'decoded audio must be sampled into peaks');
  assert.ok(player.includes('pseudoWaveform'), 'must fall back to a deterministic pseudo-waveform when decoding fails');
  assert.ok(player.includes('AudioContext'), 'decoding must go through AudioContext');
});

test('player: hidden <audio> carries sound/metadata only, never native controls', () => {
  assert.ok(player.includes('<audio'), 'the player must keep a real <audio> element');
  assert.ok(player.includes('className="hidden"'), 'the <audio> element must be hidden');
  // The word "controls" also appears in the file header comment; the
  // pin is that no <audio> tag carries a controls attribute.
  assert.ok(!/<audio[^>]*controls/.test(player), 'the player must never render native audio controls');
  assert.ok(player.includes('preload="metadata"'), 'metadata must preload for the duration');
  assert.ok(player.includes('onLoadedMetadata'), 'metadata load must report the duration and notify the thread');
  assert.ok(player.includes('onTimeUpdate'), 'playback time must drive the waveform and the clock');
  assert.ok(player.includes('onEnded'), 'ending must reset the player to the start');
});
