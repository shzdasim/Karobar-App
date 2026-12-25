// AI reply assistant draft approval (Phase 1, 2026-12-25).
// Shown above the inbox only when the bot is on or drafts are
// waiting, so the normal Chats screen is unchanged when it is off.
// Staff see the customer message, intent, language, exact facts used
// and confidence, then Approve / Edit / Reject / Human takeover.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";
import WhatsAppMedia from "./WhatsAppMedia.jsx";

const INTENT_LABELS = {
  shop_info: "Shop hours / address",
  app_offer: "App / offer",
  product: "Medicine price / availability",
  product_order: "Order request — person confirms",
  product_demand: "Demand note",
  order_status: "Order status",
  delivery: "Delivery",
  greeting: "Greeting",
  medical: "Medical question — person must help",
  prescription: "Prescription / controlled — person must help",
  prescription_photo: "Prescription photo — pharmacist check",
  complaint: "Complaint / refund — person must help",
  unknown: "Not understood — person must help",
};
const LANG_LABELS = { en: "English", ur: "Urdu", roman_ur: "Roman Urdu" };

function factsSummary(facts) {
  if (!facts) return "";
  const parts = [];
  if (Array.isArray(facts.products) && facts.products.length) {
    for (const pr of facts.products) {
      if (pr.product_name) {
        parts.push(`${pr.product_name}${pr.availability ? ` — ${pr.availability}` : ""}${pr.price_text ? ` — ${pr.price_text}` : ""}`);
      } else if (pr.query && !pr.candidates?.length) parts.push(`No exact match: ${pr.query}`);
      for (const a of pr.alternatives || []) {
        parts.push(`Alternative: ${a.product_name} — ${a.price_text}`);
      }
    }
  } else if (facts.product_name) parts.push(facts.product_name);
  if (facts.availability) parts.push(facts.availability);
  if (facts.price_text) parts.push(facts.price_text);
  if (facts.reference) parts.push(`Order ${facts.reference}`);
  if (facts.status_label || facts.status) parts.push(facts.status_label || facts.status);
  if (facts.hours) parts.push(`Hours: ${facts.hours}`);
  if (facts.address) parts.push(`Address: ${facts.address}`);
  if (facts.offer_text) parts.push(facts.offer_text);
  if (facts.app_url) parts.push(facts.app_url);
  if (facts.delivery_info) parts.push(facts.delivery_info);
  if (Array.isArray(facts.candidates) && facts.candidates.length) {
    parts.push(`Choices: ${facts.candidates.map((c, i) => `${i + 1}. ${c}`).join(" · ")}`);
  }
  if (facts.order_request?.items?.length) {
    parts.push(`Order request: ${facts.order_request.items.map((i) => `${i.product_name}${i.quantity ? ` × ${i.quantity} ${i.unit}` : ""}`).join(", ")}`);
    if (facts.order_request.name) parts.push(`Name: ${facts.order_request.name}`);
    if (facts.order_request.address) parts.push(`Address: ${facts.order_request.address}`);
    if (facts.order_request.fulfilment) parts.push(facts.order_request.fulfilment);
  }
  if (facts.demand_created) parts.push("Demand noted in User Demands");
  return parts.join(" · ");
}

// Exact clickable product cards the customer will see in WhatsApp
// (preview only here — the customer taps in WhatsApp). Image is the
// real catalogue image when one exists; otherwise the generated
// deep-green name card (white writing), never a fake product photo. If cards cannot show on the customer's phone, the
// numbered text below is sent instead.
function ProductCardsPreview({ cards, edited }) {
  if (!cards?.cards?.length) return null;
  return (
    <div data-testid="wa-bot-cards-preview" className="mt-2">
      <p className="text-[13px] font-semibold">
        Product cards for WhatsApp
        <span className="ml-2 font-normal text-[#8E8E93]">
          {edited
            ? "Edited reply sends as text only — cards will not be sent."
            : "Customer taps a card in WhatsApp. If cards do not show, the numbered text is sent."}
        </span>
      </p>
      <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
        {cards.cards.map((c) => (
          <div key={c.product_id} data-testid={`wa-bot-card-${c.product_id}`}
            className="w-[168px] shrink-0 overflow-hidden rounded-[12px] border border-[rgba(60,60,67,.18)] bg-white dark:border-[rgba(84,84,88,.4)] dark:bg-[#2C2C2E]">
            {c.image_preview_url ? (
              <img src={c.image_preview_url} alt={c.name}
                className="h-[92px] w-full object-cover bg-[#064E3B]" />
            ) : (
              <div aria-hidden="true"
                className="flex h-[92px] w-full items-center justify-center bg-[#E7F6F0] text-[22px] font-bold text-[#008069] dark:bg-[#123B33]">
                {String(c.name || "?").slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="p-2.5">
              <p className="text-[13px] font-bold leading-4">{c.display_name}</p>
              {c.is_alternative && (
                <p className="text-[11px] font-semibold text-[#8E8E93]">Alternative option</p>
              )}
              <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${c.availability === "Available"
                ? "bg-[#008069]/10 text-[#008069] dark:text-[#25D366]"
                : "bg-red-500/10 text-red-600 dark:text-red-400"}`}>
                {c.availability}
              </span>
              {c.price_text && (
                <p className="mt-1 text-[12px] leading-4 text-[#54656F] dark:text-[#AEBAC1]">
                  {c.price_text}
                </p>
              )}
              <div className="mt-2 space-y-1">
                {(c.actions || []).map((a) => (
                  <div key={a.id}
                    className="rounded-[8px] border border-[#008069]/40 py-1 text-center text-[12px] font-semibold text-[#008069] dark:text-[#25D366]">
                    {a.label}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}


// Prescription review: original photo beside the medicines read
// from it. Pharmacist can remove a wrong line, pick the correct
// product for an unclear line, or add a missed medicine, then
// approve. Unclear/controlled lines are never quoted to the
// customer until this approval.
const RX_LINE_LABELS = {
  matched: "Read clearly",
  ambiguous: "Which one? Pharmacist pick",
  uncertain: "Not sure — pharmacist check",
  unknown: "Not in catalogue — pharmacist check",
  unreadable: "Could not read — pharmacist check",
  controlled: "Controlled — pharmacist only, no price quoted",
  instruction: "Dosage instruction — pharmacist check",
  header: "Clinic / patient line",
  removed_by_pharmacist: "Removed",
};
function PrescriptionReview({ draft, busy, onEdit }) {
  const rx = draft.facts?.prescription;
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  if (!rx) return null;
  const lines = (rx.lines || []).filter((l) => l.status !== "header");
  const doSearch = async (q) => {
    setSearch(q);
    if (q.trim().length < 2) { setResults([]); return; }
    try {
      const { data } = await axios.get("/api/products", {
        params: { q: q.trim(), perPage: 8 }, cache: false,
      });
      setResults(data?.data || data?.products || []);
    } catch (_) { setResults([]); }
  };
  return (
    <div data-testid={`wa-bot-rx-${draft.id}`} className="mt-2">
      <p className="text-[13px] font-semibold">
        Prescription photo — pharmacist check
        <span className="ml-2 font-normal text-[#8E8E93]">
          {rx.needs_human
            ? "Customer only got an acknowledgement. No medicine or price is quoted until you approve."
            : "Every medicine read clearly. Approve to send the cards."}
        </span>
      </p>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-[220px_1fr]">
        <div className="overflow-hidden rounded-[10px] border border-[rgba(60,60,67,.18)] dark:border-[rgba(84,84,88,.4)]">
          {draft.incoming_message_id ? (
            <WhatsAppMedia message={{
              id: draft.incoming_message_id,
              message_type: rx.media_mime === "application/pdf" ? "document" : "image",
              media_mime: rx.media_mime || "image/jpeg",
              media_url: `/api/whatsapp/media/${draft.incoming_message_id}`,
              media_name: "prescription",
            }} />
          ) : (
            <p className="p-3 text-[13px] text-[#8E8E93]">
              Test prescription (no photo). Lines below are the test reading.
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          {lines.length === 0 && (
            <p className="text-[13px] text-amber-700 dark:text-amber-300">
              No medicine could be read. Please check the photo yourself
              and reply in the chat.
            </p>
          )}
          {lines.map((l, i) => {
            const idx = (rx.lines || []).indexOf(l);
            const bad = !["matched", "removed_by_pharmacist"].includes(l.status);
            return (
              <div key={idx} data-testid={`wa-bot-rx-line-${draft.id}-${idx}`}
                className={`rounded-[8px] px-2.5 py-2 text-[13px] leading-5 ${bad
                  ? "bg-amber-100/70 dark:bg-amber-900/30"
                  : "bg-[#008069]/10"}`}>
                <span className="font-semibold">{l.raw_text}</span>
                {l.product_name && l.status === "matched" && (
                  <span> → {l.product_name}</span>
                )}
                {l.quantity ? <span> · Qty {l.quantity}</span> : null}
                {l.duration ? <span> · {l.duration}</span> : null}
                <span className="block text-[12px] text-[#54656F] dark:text-[#AEBAC1]">
                  {RX_LINE_LABELS[l.status] || l.status}
                  {l.ocr_confidence != null
                    ? ` · reading confidence ${Math.round(l.ocr_confidence * 100)}%` : ""}
                </span>
                {(l.candidates || []).length > 0 && (
                  <span className="mt-1 flex flex-wrap gap-1.5">
                    {l.candidates.map((c) => (
                      <button key={c.product_id} type="button"
                        disabled={busy === `rx${draft.id}`}
                        className="rounded-[8px] border border-[#008069] px-2 py-1 text-[12px] font-semibold text-[#008069] dark:text-[#25D366] cursor-pointer disabled:opacity-50"
                        onClick={() => onEdit(draft.id,
                          { lines: [{ index: idx, product_id: c.product_id }] })}>
                        Use: {c.display_name}{c.controlled ? " (controlled)" : ""}
                      </button>
                    ))}
                  </span>
                )}
                {l.status !== "removed_by_pharmacist" && (
                  <button type="button" disabled={busy === `rx${draft.id}`}
                    className="mt-1 text-[12px] font-semibold text-red-600 cursor-pointer disabled:opacity-50"
                    onClick={() => onEdit(draft.id,
                      { lines: [{ index: idx, remove: true }] })}>
                    Remove this line
                  </button>
                )}
              </div>
            );
          })}
          <div className="pt-1">
            <input aria-label="Add a missed medicine" value={search}
              placeholder="Add a missed medicine — type name"
              className="w-full rounded-[8px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-2 text-[13px] outline-none"
              onChange={(e) => doSearch(e.target.value)} />
            {results.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {results.map((r) => (
                  <button key={r.id} type="button"
                    disabled={busy === `rx${draft.id}`}
                    className="rounded-[8px] border border-[rgba(60,60,67,.3)] px-2 py-1 text-[12px] font-semibold cursor-pointer disabled:opacity-50"
                    onClick={() => {
                      setSearch(""); setResults([]);
                      onEdit(draft.id, { add_product_ids: [r.id] });
                    }}>
                    Add: {r.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function WhatsAppBotDrafts() {
  const [status, setStatus] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [edits, setEdits] = useState({});
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const [{ data: st }, { data: pending }, { data: handoff }] =
        await Promise.all([
          axios.get("/api/whatsapp/bot/status", { cache: false }),
          axios.get("/api/whatsapp/bot/drafts", {
            params: { status: "pending", limit: 20 }, cache: false,
          }),
          axios.get("/api/whatsapp/bot/drafts", {
            params: { status: "handoff", limit: 20 }, cache: false,
          }),
        ]);
      setStatus(st || null);
      const all = [...(handoff?.drafts || []), ...(pending?.drafts || [])]
        .sort((a, b) => b.id - a.id);
      setDrafts(all);
    } catch (_) {
      setStatus(null);
      setDrafts([]);
    }
  }, []);
  useEffect(() => {
    load();
    return startVisibilityPoll(load, 10000);
  }, [load]);

  const act = async (key, fn, okText) => {
    setBusy(key);
    try {
      await fn();
      toast.success(okText);
      await load();
      window.dispatchEvent(new CustomEvent("whatsapp-inbox-refresh"));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Action failed.");
    } finally { setBusy(""); }
  };

  if (!status || (!status.enabled && drafts.length === 0)) return null;

  return (
    <div data-testid="whatsapp-bot-drafts"
      className="mx-4 mb-3 shrink-0 overflow-hidden rounded-[16px] border border-[#008069]/30 bg-white dark:bg-[#1C1C1E] text-[#111B21] dark:text-[#E9EDEF]">
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <span className="text-[15px] font-bold">AI reply assistant</span>
        <span className="rounded-full bg-[#008069]/10 px-2 py-0.5 text-[12px] font-semibold text-[#008069] dark:text-[#25D366]">
          {status.kill_switch ? "Kill switch ON — stopped"
            : status.mode === "auto" ? "Auto-send mode (ticked safe replies only)"
              : "Draft mode — you approve every reply"}
        </span>
        <span className="text-[13px] text-[#8E8E93]">
          {drafts.length} waiting
          {status.human_takeovers
            ? ` · ${status.human_takeovers} chat(s) with a person` : ""}
        </span>
      </div>
      {drafts.length === 0 ? (
        <p className="px-4 pb-3 text-[13px] text-[#8E8E93]">
          No drafts waiting. New customer messages will appear here.
        </p>
      ) : (
        <div className="max-h-[46vh] space-y-3 overflow-y-auto px-4 pb-4">
          {drafts.map((d) => {
            const text = edits[d.id] !== undefined
              ? edits[d.id] : (d.draft_text || "");
            const edited = text !== (d.draft_text || "");
            const isHandoff = d.status === "handoff";
            return (
              <article key={d.id} data-testid={`wa-bot-draft-${d.id}`}
                className={`rounded-[12px] border p-3 ${isHandoff
                  ? "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30"
                  : "border-[rgba(60,60,67,.18)] dark:border-[rgba(84,84,88,.4)]"}`}>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] font-semibold">
                  <span>{isHandoff ? "Person must help" : "Reply draft"}</span>
                  <span className="text-[#8E8E93]">+{d.phone}</span>
                  <span className="rounded-full bg-black/5 dark:bg-white/10 px-2 py-0.5">
                    {INTENT_LABELS[d.intent] || d.intent}
                  </span>
                  <span className="rounded-full bg-black/5 dark:bg-white/10 px-2 py-0.5">
                    {LANG_LABELS[d.language] || d.language}
                  </span>
                  <span className="text-[#8E8E93]">
                    Confidence {Math.round(Number(d.confidence || 0) * 100)}%
                    {d.source === "model" ? " · AI-worded, facts checked"
                      : d.source === "model_fallback" ? " · standard wording (AI unavailable)"
                        : " · standard wording"}
                  </span>
                </div>
                <p className="mt-2 text-[14px] leading-5">
                  <span className="font-semibold">Customer:</span> {d.incoming_text}
                </p>
                {factsSummary(d.facts) && (
                  <p className="mt-1 text-[13px] leading-5 text-[#54656F] dark:text-[#AEBAC1]">
                    <span className="font-semibold">Facts used:</span>{" "}
                    {factsSummary(d.facts)}
                  </p>
                )}
                {d.reason && (
                  <p className="mt-0.5 text-[12px] text-[#8E8E93]">
                    Reason: {String(d.reason).replace(/_/g, " ")}
                  </p>
                )}
                {d.intent === "prescription_photo" && (
                  <PrescriptionReview draft={d} busy={busy}
                    onEdit={(id, body) => act(`rx${id}`,
                      () => axios.post(
                        `/api/whatsapp/bot/drafts/${id}/prescription-lines`, body),
                      "Prescription lines updated.")} />
                )}
                <ProductCardsPreview cards={d.facts?.cards} edited={edited} />
                {d.draft_text ? (
                  <textarea aria-label={`Draft reply for ${d.phone}`}
                    className="mt-2 w-full rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-3 py-2.5 text-[15px] leading-6 outline-none"
                    rows={Math.min(5, Math.max(2, text.split("\n").length + 1))}
                    value={text}
                    onChange={(e) => setEdits({ ...edits, [d.id]: e.target.value })} />
                ) : (
                  <p className="mt-2 text-[14px] italic text-[#54656F] dark:text-[#AEBAC1]">
                    No automatic reply for this chat. Please reply yourself
                    in the conversation below.
                  </p>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  {d.draft_text && (
                    <button type="button" disabled={busy === `a${d.id}` || !text.trim()}
                      data-testid={`wa-bot-approve-${d.id}`}
                      className="rounded-[10px] bg-[#008069] px-4 py-2 text-[14px] font-semibold text-white cursor-pointer disabled:opacity-50"
                      onClick={() => act(`a${d.id}`,
                        () => axios.post(`/api/whatsapp/bot/drafts/${d.id}/approve`,
                          edited ? { text } : {}),
                        edited ? "Edited reply sent." : "Reply sent.")}>
                      {edited ? "Send edited reply" : "Approve and send"}
                    </button>
                  )}
                  <button type="button" disabled={busy === `r${d.id}`}
                    className="rounded-[10px] border border-[rgba(60,60,67,.3)] px-4 py-2 text-[14px] font-semibold cursor-pointer disabled:opacity-50"
                    onClick={() => act(`r${d.id}`,
                      () => axios.post(`/api/whatsapp/bot/drafts/${d.id}/reject`),
                      "Draft rejected.")}>
                    Reject
                  </button>
                  {d.reason === "human_takeover_active"
                    || d.reason === "human_takeover" ? (
                      <button type="button" disabled={busy === `u${d.id}`}
                        className="rounded-[10px] border border-[#008069] px-4 py-2 text-[14px] font-semibold text-[#008069] dark:text-[#25D366] cursor-pointer disabled:opacity-50"
                        onClick={() => act(`u${d.id}`,
                          () => axios.post(
                            `/api/whatsapp/bot/conversations/${d.phone}/resume`),
                          "Bot resumed for this chat.")}>
                        Resume bot for this chat
                      </button>
                    ) : (
                      <button type="button" disabled={busy === `t${d.id}`}
                        className="rounded-[10px] border border-amber-500 px-4 py-2 text-[14px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer disabled:opacity-50"
                        onClick={() => act(`t${d.id}`,
                          () => axios.post(`/api/whatsapp/bot/drafts/${d.id}/takeover`),
                          "You have taken over this chat. The bot will stay silent here.")}>
                        Human takeover
                      </button>
                    )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
