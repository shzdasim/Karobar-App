// whatsappLive — the dropdown "Live" pill must mean LINKED + AGENT RUNNING
// (2026-12-08, whatsapp-live-autostart-split).
//
// The pill was hardcoded to the literal text "Live" in WhatsAppPopup.jsx,
// so it claimed a live connection on a stopped agent and on an unlinked
// one. It is now derived from GET /api/whatsapp/status, whose `agent`
// object carries the two independent facts:
//
//   agent.running / agent.agent_running — the sidecar process answers
//   agent.connected / agent.status === "connected" — a Baileys session is
//     live (the shop number is linked AND the socket is up)
//   agent.linked — a session exists at all (live-connected now, or
//     persisted Baileys creds on disk while the sidecar is down)
//
// "Live" needs BOTH running and connected. Anything else shows the honest
// state instead — never "Live":
//   agent down (or the status fetch failed) -> "Agent stopped"
//   ("Offline" when the fetch itself failed and we know nothing at all)
//   agent up but no session -> "Not linked"
//   agent up and connected -> "Live"
//
// Pure functions, no DOM: unit-tested in tests/Frontend/whatsappLive.test.mjs.
// The popup renders the tone with Malik's WhatsApp palette (green for
// Live, amber for Not linked, muted for stopped/offline).
export function isWhatsAppLive(agent) {
  if (!agent || typeof agent !== "object") return false;
  const running = agent.agent_running ?? agent.running;
  if (!running) return false;
  if (agent.connected !== undefined && agent.connected !== null) {
    return agent.connected === true;
  }
  return agent.status === "connected";
}

export function resolveWhatsAppLivePill(agent) {
  if (!agent || typeof agent !== "object") {
    return { label: "Offline", tone: "muted", live: false };
  }
  const running = agent.agent_running ?? agent.running;
  if (!running) {
    return { label: "Agent stopped", tone: "muted", live: false };
  }
  if (isWhatsAppLive(agent)) {
    return { label: "Live", tone: "live", live: true };
  }
  return { label: "Not linked", tone: "warn", live: false };
}
