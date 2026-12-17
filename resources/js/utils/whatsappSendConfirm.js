// Pure helpers for the WhatsApp send-confirmation modal
// (audit 2026-12-17: bulk/refill sends fired on one click with no
// confirm, no preview and no agent-not-connected warning).
// Recipients are { name, phone, detail? }.

export function summarizeRecipients(recipients = []) {
  const list = Array.isArray(recipients) ? recipients : [];
  const withPhone = list.filter((r) => String(r?.phone || "").trim() !== "");
  return {
    total: list.length,
    withPhone: withPhone.length,
    withoutPhone: list.length - withPhone.length,
  };
}

// Send is allowed only when the agent check positively passed
// (interpretAgentStatus().ok), at least one recipient can receive,
// and no send/check is already in flight. Unknown agent state blocks:
// never send blind.
export function canConfirmSend({ agentCheck, recipients, sending, checking } = {}) {
  if (sending || checking) return false;
  if (!agentCheck?.ok) return false;
  return summarizeRecipients(recipients).withPhone > 0;
}
