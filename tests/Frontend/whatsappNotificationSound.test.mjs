// WhatsApp notification sound (Malik, 2026-12-12): synthesized
// two-tone WebAudio chime — no audio asset, not WhatsApp's own sound.
// Gated by the Phase 1D toast rule + a per-device sound toggle
// (default on); live inbound only; deduped by message id across the
// Topbar and in-inbox arrival paths; autoplay-blocked = silent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  WHATSAPP_SOUND_STORAGE_KEY,
  WHATSAPP_CHIME_NOTES,
  WHATSAPP_CHIME_TOTAL_SECONDS,
  parseStoredWhatsAppSoundToggle,
  resolveWhatsAppSoundEnabled,
  readStoredWhatsAppSoundToggle,
  writeStoredWhatsAppSoundToggle,
  currentWhatsAppSoundEnabled,
  decideWhatsAppSound,
  isChimeableWhatsAppMessage,
  claimWhatsAppChimeIds,
  resetWhatsAppChimeDedupe,
  scheduleWhatsAppChime,
  playWhatsAppNotificationSound,
  notifyWhatsAppArrivalSound,
  installWhatsAppNotificationSoundUnlock,
} from '../../resources/js/utils/whatsappNotificationSound.js';

const fakeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  };
};

// Mock AudioContext recording every scheduled oscillator/gain.
function mockAudioContextClass({ state = 'running', resumeTo = 'running' } = {}) {
  const instances = [];
  class MockAudioContext {
    constructor() {
      this.state = state;
      this.currentTime = 10;
      this.destination = { kind: 'destination' };
      this.oscillators = [];
      this.gains = [];
      instances.push(this);
    }
    createOscillator() {
      const osc = {
        type: null,
        frequency: { calls: [], setValueAtTime(v, t) { this.calls.push([v, t]); } },
        connectedTo: null,
        startedAt: null,
        stoppedAt: null,
        connect(node) { this.connectedTo = node; },
        start(t) { this.startedAt = t; },
        stop(t) { this.stoppedAt = t; },
      };
      this.oscillators.push(osc);
      return osc;
    }
    createGain() {
      const gain = {
        gain: {
          calls: [],
          setValueAtTime(v, t) { this.calls.push(['set', v, t]); },
          exponentialRampToValueAtTime(v, t) { this.calls.push(['ramp', v, t]); },
        },
        connectedTo: null,
        connect(node) { this.connectedTo = node; },
      };
      this.gains.push(gain);
      return gain;
    }
    resume() {
      this.state = resumeTo;
      return Promise.resolve();
    }
  }
  return { MockAudioContext, instances };
}

test('chime is a short pleasant two-tone synth, no asset', () => {
  assert.equal(WHATSAPP_CHIME_NOTES.length, 2);
  const [first, second] = WHATSAPP_CHIME_NOTES;
  assert.ok(first.frequency > 800 && first.frequency < 2000);
  assert.ok(second.frequency > first.frequency, 'second tone higher');
  assert.ok(second.startOffset > 0, 'tones are sequential, not a chord blast');
  for (const note of WHATSAPP_CHIME_NOTES) {
    assert.ok(note.duration > 0.1 && note.duration < 0.6);
    assert.ok(note.peakGain > 0 && note.peakGain <= 0.25, 'modest volume');
  }
  assert.ok(WHATSAPP_CHIME_TOTAL_SECONDS <= 0.6);
  const src = fs.readFileSync(
    new URL('../../resources/js/utils/whatsappNotificationSound.js', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(src, /\.mp3|\.ogg|\.wav|new Audio\(|fetch\(/);
});

test('sound toggle defaults on, persists per device, garbage = default', () => {
  assert.equal(resolveWhatsAppSoundEnabled(null), true);
  assert.equal(resolveWhatsAppSoundEnabled('off'), false);
  assert.equal(resolveWhatsAppSoundEnabled('on'), true);
  assert.equal(resolveWhatsAppSoundEnabled('yes'), true);
  assert.equal(parseStoredWhatsAppSoundToggle(''), null);
  const storage = fakeStorage();
  assert.equal(currentWhatsAppSoundEnabled({ storage }), true);
  assert.equal(writeStoredWhatsAppSoundToggle(false, storage), true);
  assert.equal(storage.map.get(WHATSAPP_SOUND_STORAGE_KEY), 'off');
  assert.equal(readStoredWhatsAppSoundToggle(storage), 'off');
  assert.equal(currentWhatsAppSoundEnabled({ storage }), false);
  writeStoredWhatsAppSoundToggle(true, storage);
  assert.equal(currentWhatsAppSoundEnabled({ storage }), true);
});

test('gate: toast rule off or sound toggle off means silence', () => {
  assert.deepEqual(decideWhatsAppSound({ toastEnabled: true, storedSound: null }), {
    play: true,
    reason: 'allowed',
  });
  assert.equal(decideWhatsAppSound({ toastEnabled: false, storedSound: null }).play, false);
  assert.equal(decideWhatsAppSound({ toastEnabled: false, storedSound: 'on' }).play, false);
  assert.equal(decideWhatsAppSound({ toastEnabled: true, storedSound: 'off' }).play, false);
});

test('only live inbound rows chime — never own/history/offline', () => {
  assert.equal(isChimeableWhatsAppMessage({ id: 1 }), true); // Topbar hook row
  assert.equal(isChimeableWhatsAppMessage({ id: 2, direction: 'inbound', source: 'live' }), true);
  assert.equal(isChimeableWhatsAppMessage({ id: 3, direction: 'outbound', source: 'live' }), false);
  assert.equal(isChimeableWhatsAppMessage({ id: 4, direction: 'inbound', source: 'history' }), false);
  assert.equal(isChimeableWhatsAppMessage({ id: 5, direction: 'inbound', source: 'offline' }), false);
  assert.equal(isChimeableWhatsAppMessage({ direction: 'inbound', source: 'live' }), false);
  assert.equal(isChimeableWhatsAppMessage(null), false);
});

test('dedupe: same id never chimes twice across paths, batch claims once', () => {
  resetWhatsAppChimeDedupe();
  assert.deepEqual(claimWhatsAppChimeIds([{ id: 10 }, { id: 11 }]), ['10', '11']);
  // In-inbox path sees the same arrivals after Topbar: nothing new.
  assert.deepEqual(claimWhatsAppChimeIds([{ id: 10 }, { id: 11 }]), []);
  // Mixed batch claims only the unseen id; history rows never claim.
  assert.deepEqual(
    claimWhatsAppChimeIds([{ id: 11 }, { id: 12 }, { id: 13, source: 'history' }]),
    ['12']
  );
  resetWhatsAppChimeDedupe();
});

test('scheduleWhatsAppChime drives two enveloped sine oscillators', () => {
  const { MockAudioContext, instances } = mockAudioContextClass();
  const ctx = new MockAudioContext();
  assert.equal(scheduleWhatsAppChime(ctx), true);
  assert.equal(ctx.oscillators.length, 2);
  ctx.oscillators.forEach((osc, i) => {
    const note = WHATSAPP_CHIME_NOTES[i];
    assert.equal(osc.type, 'sine');
    assert.deepEqual(osc.frequency.calls, [[note.frequency, 10.01 + note.startOffset]]);
    assert.ok(osc.startedAt >= 10.01);
    assert.ok(osc.stoppedAt > osc.startedAt);
    assert.equal(osc.connectedTo, ctx.gains[i]);
    assert.equal(ctx.gains[i].connectedTo, ctx.destination);
    const calls = ctx.gains[i].gain.calls;
    assert.equal(calls[0][0], 'set');
    assert.ok(calls.some((c) => c[0] === 'ramp' && c[1] === note.peakGain));
    assert.equal(calls[calls.length - 1][1], 0.0001, 'decays to silence, no click');
  });
  assert.equal(instances.length, 1);
  assert.equal(scheduleWhatsAppChime(null), false);
  assert.equal(scheduleWhatsAppChime({}), false);
});

test('notify: plays once per batch, respects gates, dedupes repeat batch', () => {
  resetWhatsAppChimeDedupe();
  const { MockAudioContext, instances } = mockAudioContextClass();
  const win = { AudioContext: MockAudioContext };
  const storage = fakeStorage();
  // Three messages, one batch -> one chime (two oscillators).
  assert.equal(
    notifyWhatsAppArrivalSound([{ id: 21 }, { id: 22 }, { id: 23 }], {
      win, storage, toastEnabled: true,
    }),
    true
  );
  assert.equal(instances.length, 1);
  assert.equal(instances[0].oscillators.length, 2);
  // Same batch again via the other path -> silence.
  assert.equal(
    notifyWhatsAppArrivalSound([{ id: 21 }, { id: 22 }], { win, storage, toastEnabled: true }),
    false
  );
  assert.equal(instances[0].oscillators.length, 2);
  // Toast rule off (counter default) -> silence even with sound on.
  assert.equal(
    notifyWhatsAppArrivalSound([{ id: 24 }], { win, storage, toastEnabled: false }),
    false
  );
  // Sound toggle off -> silence even where toast is on.
  writeStoredWhatsAppSoundToggle(false, storage);
  assert.equal(
    notifyWhatsAppArrivalSound([{ id: 25 }], { win, storage, toastEnabled: true }),
    false
  );
  assert.equal(instances[0].oscillators.length, 2);
  resetWhatsAppChimeDedupe();
});

test('notify: live toast rule decides when toastEnabled not injected', () => {
  resetWhatsAppChimeDedupe();
  const { MockAudioContext, instances } = mockAudioContextClass();
  const storage = fakeStorage();
  // Counter terminal window: toast defaults off -> no chime.
  const counterWin = {
    AudioContext: MockAudioContext,
    karobarTerminalInfo: { isCounterTerminal: true },
  };
  assert.equal(notifyWhatsAppArrivalSound([{ id: 31 }], { win: counterWin, storage }), false);
  // Server/browser window: toast defaults on -> chime.
  const serverWin = { AudioContext: MockAudioContext };
  assert.equal(notifyWhatsAppArrivalSound([{ id: 32 }], { win: serverWin, storage }), true);
  assert.equal(instances[0].oscillators.length, 2);
  resetWhatsAppChimeDedupe();
});

test('autoplay-blocked or missing AudioContext fails silently', () => {
  // No AudioContext at all.
  assert.equal(playWhatsAppNotificationSound({ win: {} }), false);
  assert.equal(playWhatsAppNotificationSound({ win: null }), false);
  // Suspended and resume does not start it: no throw, no schedule.
  const { MockAudioContext, instances } = mockAudioContextClass({
    state: 'suspended',
    resumeTo: 'suspended',
  });
  assert.equal(
    playWhatsAppNotificationSound({ win: { AudioContext: MockAudioContext } }),
    true // resume promptly pending; scheduling is skipped if still suspended
  );
  assert.equal(instances[0].oscillators.length, 0);
});

test('unlock installs one-time gesture listeners, idempotent', () => {
  const listeners = {};
  const win = {
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  assert.equal(installWhatsAppNotificationSoundUnlock(win), true);
  assert.equal(installWhatsAppNotificationSoundUnlock(win), true);
  assert.equal(listeners.pointerdown.length, 1);
  assert.equal(listeners.keydown.length, 1);
  assert.equal(installWhatsAppNotificationSoundUnlock(null), false);
  assert.equal(installWhatsAppNotificationSoundUnlock({}), false);
});

test('wiring: Topbar + inbox chime inside the existing toast gates', () => {
  const topbar = fs.readFileSync(
    new URL('../../resources/js/components/Topbar.jsx', import.meta.url),
    'utf8'
  );
  assert.match(topbar, /notifyWhatsAppArrivalSound\(fresh\);/);
  assert.match(topbar, /installWhatsAppNotificationSoundUnlock\(window\);/);
  assert.match(topbar, /WhatsApp notification sound: \{whatsappSoundOn \? "On" : "Off"\}/);
  assert.match(topbar, /aria-pressed=\{whatsappSoundOn\}/);
  // Chime sits after the toast-rule + page/popup gates, so the inbox
  // path owns arrivals while the inbox is open (dedupe is the belt).
  const gateAt = topbar.indexOf('if (!currentWhatsAppToastEnabled()) return;');
  const chimeAt = topbar.indexOf('notifyWhatsAppArrivalSound(fresh);');
  assert.ok(gateAt > -1 && chimeAt > gateAt);

  const inbox = fs.readFileSync(
    new URL('../../resources/js/components/WhatsAppInbox.jsx', import.meta.url),
    'utf8'
  );
  assert.match(
    inbox,
    /import \{ notifyWhatsAppArrivalSound \} from "@\/utils\/whatsappNotificationSound\.js";/
  );
  const inboxGateAt = inbox.indexOf('if (toastOnArrival && currentWhatsAppToastEnabled())');
  const inboxChimeAt = inbox.indexOf('notifyWhatsAppArrivalSound(fresh);');
  assert.ok(inboxGateAt > -1 && inboxChimeAt > inboxGateAt);
});
