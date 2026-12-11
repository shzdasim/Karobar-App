// Voice-note helpers (pure, no DOM/React) — used by VoiceNotePlayer.jsx
// and unit-tested directly in tests/Frontend/voiceNotePlayer.test.mjs.

// mm:ss, WhatsApp-style. Unknown/NaN durations read "0:00".
export function formatVoiceTime(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "0:00";
  const total = Math.floor(s);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// Deterministic pseudo-waveform: same seed -> same bars on every render,
// never a flat line, never random per render. Used when the real audio
// cannot be decoded (corrupt file, no AudioContext). Seeded by message id.
function hashSeed(str) {
  let h = 2166136261;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pseudoWaveform(seed, count = 40) {
  const rand = mulberry32(hashSeed(seed));
  const bars = [];
  let prev = 0.5;
  for (let i = 0; i < count; i++) {
    // A slow random walk reads like speech (bursts and gaps), not noise.
    prev = Math.min(0.95, Math.max(0.12, prev + (rand() - 0.5) * 0.55));
    bars.push(Number(prev.toFixed(3)));
  }
  return bars;
}

// Sample `count` peak amplitudes (0..1) from one decoded channel.
// Pure array math — the player calls this on AudioBuffer channel data.
export function samplePeaks(channelData, count = 40) {
  const data = channelData;
  const n = data ? data.length : 0;
  if (!n || !count) return Array.from({ length: count || 0 }, () => 0.15);
  const peaks = [];
  const per = Math.max(1, Math.floor(n / count));
  for (let i = 0; i < count; i++) {
    const start = i * per;
    const end = Math.min(n, i === count - 1 ? n : start + per);
    let max = 0;
    for (let j = start; j < end; j++) {
      const v = Math.abs(data[j]);
      if (v > max) max = v;
    }
    peaks.push(Number(Math.min(1, Math.max(0.08, max)).toFixed(3)));
  }
  return peaks;
}
