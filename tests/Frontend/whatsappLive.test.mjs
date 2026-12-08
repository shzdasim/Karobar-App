// WhatsApp "Live" pill — pure helper unit tests (node:test, no DOM).
//
// The dropdown pill must mean LINKED + AGENT RUNNING (2026-12-08,
// whatsapp-live-autostart-split). resolveWhatsAppLivePill maps the
// GET /api/whatsapp/status `agent` object to the pill; isWhatsAppLive is
// the boolean behind it. The live AppImage proof covers the two states
// reachable here (agent down, agent up + unlinked); the linked+running
// branch is proven here + by the stub-sidecar server test
// (server/tests/whatsapp-live-pill.test.mjs), because no real phone link
// exists in this environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isWhatsAppLive,
  resolveWhatsAppLivePill,
} from '../../resources/js/utils/whatsappLive.js';

const connected = {
  running: true, agent_running: true,
  status: 'connected', connected: true, linked: true,
  user: { phone: '923000000001' },
};
const qrReady = {
  running: true, agent_running: true,
  status: 'qr_ready', connected: false, linked: false,
  qr_data_url: 'data:image/png;base64,xxx',
};
const stoppedLinked = {
  running: false, agent_running: false,
  status: 'stopped', connected: false, linked: true,
};
const stoppedNeverLinked = {
  running: false, agent_running: false,
  status: 'stopped', connected: false, linked: false,
};
const stale = {
  running: false, agent_running: false,
  status: 'stale', connected: false, linked: true, stale_sidecar: true,
};
const connecting = {
  running: true, agent_running: true,
  status: 'connecting', connected: false, linked: false,
};

test('Live ONLY when the agent is running and a session is connected', () => {
  assert.equal(isWhatsAppLive(connected), true);
  assert.deepEqual(resolveWhatsAppLivePill(connected), {
    label: 'Live', tone: 'live', live: true,
  });
});

test('agent up but unlinked (qr_ready) is "Not linked", never "Live"', () => {
  assert.equal(isWhatsAppLive(qrReady), false);
  assert.deepEqual(resolveWhatsAppLivePill(qrReady), {
    label: 'Not linked', tone: 'warn', live: false,
  });
});

test('agent up but still connecting is "Not linked", never "Live"', () => {
  assert.equal(isWhatsAppLive(connecting), false);
  assert.equal(resolveWhatsAppLivePill(connecting).label, 'Not linked');
});

test('agent down is "Agent stopped" even when a session is linked', () => {
  assert.equal(isWhatsAppLive(stoppedLinked), false);
  assert.deepEqual(resolveWhatsAppLivePill(stoppedLinked), {
    label: 'Agent stopped', tone: 'muted', live: false,
  });
});

test('agent down with no session is "Agent stopped", not "Not linked"', () => {
  // The pill cannot know about a session while the agent is down, and
  // "Not linked" would be a guess — the honest state is the agent.
  assert.equal(resolveWhatsAppLivePill(stoppedNeverLinked).label, 'Agent stopped');
});

test('stale sidecar (401 zombie) is "Agent stopped", never "Live"', () => {
  assert.equal(isWhatsAppLive(stale), false);
  assert.equal(resolveWhatsAppLivePill(stale).label, 'Agent stopped');
});

test('unknown agent (status fetch failed) is "Offline", never "Live"', () => {
  for (const unknown of [null, undefined, 0, '']) {
    assert.equal(isWhatsAppLive(unknown), false);
    assert.deepEqual(resolveWhatsAppLivePill(unknown), {
      label: 'Offline', tone: 'muted', live: false,
    });
  }
});

test('legacy shapes still resolve: status-only and running-only agents', () => {
  // The flat /api/settings/whatsapp-agent/status shape and any older
  // caller that only sends `status` must not crash the helper.
  assert.equal(isWhatsAppLive({ status: 'connected', running: true }), true);
  assert.equal(isWhatsAppLive({ status: 'qr_ready', running: true }), false);
  assert.equal(isWhatsAppLive({ running: false }), false);
  assert.equal(resolveWhatsAppLivePill({ status: 'connected', running: true }).label, 'Live');
});
