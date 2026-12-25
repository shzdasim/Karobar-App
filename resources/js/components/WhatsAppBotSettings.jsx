// WhatsApp AI reply assistant settings (Phase 1, 2026-12-25).
// Home: WhatsApp page → Settings tab → AI reply assistant.
// Plain easy English. Default OFF, draft-approve mode, every
// per-intent auto-send OFF. Saving posts ONLY the whatsapp field
// group (settingsForm partitioning) so no other setting can be
// clobbered from here. The kill switch acts immediately.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { WaSwitch } from "./WhatsAppIos.jsx";
import {
  SETTINGS_FIELD_GROUPS, buildSettingsFormData, mapSettingsResponse,
} from "@/components/settings/settingsForm.js";

const AUTO_INTENTS = [
  ["wa_bot_auto_shop_info", "Shop hours and address",
    "Example: “What are your timings?”"],
  ["wa_bot_auto_app_offer", "App download link and offer",
    "Only if you filled the app link / offer below."],
  ["wa_bot_auto_product", "Medicine available and price",
    "Available / Not Available and exact price. Quantity is never shown."],
  ["wa_bot_auto_order_status", "Order status",
    "Only when the order number and the customer's number match."],
  ["wa_bot_auto_delivery", "Delivery information",
    "Only if you filled delivery information below."],
];

function Section({ title, children, testId }) {
  return (
    <section data-testid={testId} className="space-y-2">
      <h3 className="px-1 text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">
        {title}
      </h3>
      <div className="overflow-hidden rounded-[12px] bg-white dark:bg-[#1C1C1E] p-4 space-y-4 text-[#111B21] dark:text-[#E9EDEF]">
        {children}
      </div>
    </section>
  );
}

function SwitchRow({ label, help, checked, onChange, disabled, testId }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[16px] leading-6">{label}</p>
        {help ? (
          <p className="text-[13px] leading-5 text-[#8E8E93]">{help}</p>
        ) : null}
      </div>
      <span data-testid={testId} className="pt-0.5">
        <WaSwitch label={label} checked={Boolean(checked)}
          disabled={disabled} onChange={onChange} />
      </span>
    </div>
  );
}

const inputCls = "w-full rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-3 py-2.5 text-[15px] text-[#111B21] dark:text-[#E9EDEF] outline-none";
const labelCls = "block text-[14px] font-medium mb-1";

export default function WhatsAppBotSettings({ canUpdate }) {
  const [form, setForm] = useState(null);
  const [status, setStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState("");
  const [sim, setSim] = useState({ phone: "", text: "" });
  const [simResult, setSimResult] = useState(null);

  const load = useCallback(async () => {
    try {
      const [{ data: settings }, { data: bot }] = await Promise.all([
        axios.get("/api/settings", { cache: false }),
        axios.get("/api/whatsapp/bot/status", { cache: false }),
      ]);
      setForm(mapSettingsResponse(settings || {}));
      setStatus(bot || null);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not load bot settings.");
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!status?.model?.downloading && !status?.voice?.downloading) return undefined;
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [status?.model?.downloading, status?.voice?.downloading, load]);

  if (!form) {
    return <p className="p-4 text-[15px] text-[#8E8E93]">Loading AI reply assistant…</p>;
  }
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  const model = status?.model || {};
  const modelGb = model.download_bytes
    ? (model.download_bytes / 1e9).toFixed(2) : "1.28";
  const downloadPct = model.downloading && model.download_bytes
    ? Math.min(100, Math.round((model.download_received / model.download_bytes) * 100))
    : 0;
  const voice = status?.voice || {};
  const voiceMb = voice.download_bytes
    ? Math.round(voice.download_bytes / 1e6) : 190;
  const voicePct = voice.downloading && voice.download_bytes
    ? Math.min(100, Math.round((voice.download_received / voice.download_bytes) * 100))
    : 0;
  const businessOk = status?.business_ok === true;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await axios.post("/api/settings",
        buildSettingsFormData(form, SETTINGS_FIELD_GROUPS.whatsapp));
      toast.success("AI reply assistant settings saved.");
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save bot settings.");
    } finally { setSaving(false); }
  };

  const killSwitch = async (on) => {
    setBusy("kill");
    try {
      const { data } = await axios.post("/api/whatsapp/bot/kill-switch", { on });
      setStatus(data);
      set("wa_bot_kill_switch", on);
      toast.success(on
        ? "Kill switch ON — the bot is stopped now."
        : "Kill switch OFF.");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Kill switch failed.");
    } finally { setBusy(""); }
  };

  const modelAction = async (key, fn, okText) => {
    setBusy(key);
    try { await fn(); toast.success(okText); await load(); }
    catch (err) {
      toast.error(err?.response?.data?.message || "Model action failed.");
    } finally { setBusy(""); }
  };

  const simulate = async () => {
    setBusy("sim");
    setSimResult(null);
    try {
      const { data } = await axios.post("/api/whatsapp/bot/simulate", {
        phone: sim.phone, text: sim.text,
      });
      setSimResult(data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Test failed.");
    } finally { setBusy(""); }
  };

  return (
    <div data-testid="whatsapp-bot-settings" className="space-y-6">
      <div className="rounded-[12px] bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 p-4 text-[14px] leading-6 text-amber-900 dark:text-amber-100">
        <p className="font-semibold">Please read first</p>
        <p>
          This assistant works only with a <strong>WhatsApp Business</strong> account.
          Karobar connects as a linked device, which is not an official WhatsApp
          method — automatic replies can increase the risk of WhatsApp blocking
          the shop number. Start with draft mode and check every reply yourself.
        </p>
        {!businessOk && (
          <p className="mt-2 font-semibold" data-testid="wa-bot-business-warning">
            The linked number is not confirmed as WhatsApp Business yet, so the
            bot cannot be turned on. Link the shop number with the WhatsApp
            Business app first.
          </p>
        )}
        {businessOk && (
          <p className="mt-2 font-semibold">WhatsApp Business account confirmed.</p>
        )}
      </div>

      <Section title="Main switch" testId="wa-bot-main">
        <SwitchRow label="Turn on AI reply assistant"
          help="Off by default. When on, customer messages make reply drafts for you to approve."
          checked={form.wa_bot_enabled} disabled={!canUpdate}
          testId="wa-bot-enabled"
          onChange={(v) => set("wa_bot_enabled", v)} />
        <div className="flex items-start justify-between gap-4 rounded-[10px] bg-red-50 dark:bg-red-950/40 p-3">
          <div>
            <p className="text-[16px] font-semibold text-red-700 dark:text-red-300">
              Kill switch — stop the bot now
            </p>
            <p className="text-[13px] leading-5 text-red-700/80 dark:text-red-200/80">
              Stops all bot replies and the AI model immediately.
            </p>
          </div>
          <span data-testid="wa-bot-kill-switch" className="pt-0.5">
            <WaSwitch label="Kill switch" checked={Boolean(form.wa_bot_kill_switch)}
              disabled={!canUpdate || busy === "kill"} onChange={killSwitch} />
          </span>
        </div>
        <div>
          <p className="text-[16px] leading-6">How replies are sent</p>
          <div className="mt-2 space-y-2">
            {[
              ["draft", "Draft mode (recommended)",
                "Staff approve, edit or reject every reply. Nothing sends itself."],
              ["auto", "Auto-send mode",
                "Only the safe replies you tick below send themselves. Everything else still waits for staff."],
            ].map(([value, label, help]) => (
              <label key={value} className="flex items-start gap-3 cursor-pointer">
                <input type="radio" name="wa-bot-mode" value={value}
                  checked={form.wa_bot_mode === value} disabled={!canUpdate}
                  onChange={() => set("wa_bot_mode", value)}
                  className="mt-1.5 h-4 w-4 accent-[#008069]" />
                <span>
                  <span className="block text-[15px] font-medium">{label}</span>
                  <span className="block text-[13px] text-[#8E8E93]">{help}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
      </Section>

      <Section title="Auto-send only these safe replies" testId="wa-bot-auto">
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          All off by default. These work only in Auto-send mode — ticked replies send themselves, no permission needed, including product choices when more than one medicine matches. Medical advice,
          prescriptions, complaints, refunds and unclear messages always go to
          a person — they can never auto-send.
        </p>
        {AUTO_INTENTS.map(([key, label, help]) => (
          <SwitchRow key={key} label={label} help={help}
            checked={form[key]} disabled={!canUpdate}
            testId={`wa-bot-${key}`}
            onChange={(v) => set(key, v)} />
        ))}
      </Section>

      <Section title="Prescription photos" testId="wa-bot-prescription">
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          When a customer sends a prescription photo, the bot reads the
          medicines on this computer (no internet, no paid service) and
          prepares medicine cards. It never guesses: anything unclear,
          any controlled medicine, and any dosage instruction goes to
          the pharmacist, and nothing is quoted until the pharmacist
          approves. Handwriting is often unclear — those always go to
          the pharmacist.
        </p>
        <SwitchRow label="Read prescription photos"
          help="Off by default. Customer prescription photos make a pharmacist draft with the photo and the medicines read from it."
          checked={form.wa_bot_prescription_enabled} disabled={!canUpdate}
          testId="wa-bot-prescription-enabled"
          onChange={(v) => set("wa_bot_prescription_enabled", v)} />
        <SwitchRow label="Auto-send clear prescription cards"
          help="Only in Auto-send mode, and only when every medicine was read clearly, is not controlled, and has no dosage instruction. Everything else waits for the pharmacist."
          checked={form.wa_bot_auto_prescription} disabled={!canUpdate}
          testId="wa-bot-auto-prescription"
          onChange={(v) => set("wa_bot_auto_prescription", v)} />
      </Section>

      <Section title="Voice notes" testId="wa-bot-voice">
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          When a customer sends a voice note, the bot listens on this
          computer (English and Urdu, no internet, no paid service) and
          answers like a typed message, with the same medicine cards.
          If the voice is unclear or noisy, it never guesses — the note
          goes to your team with what was heard.
        </p>
        <SwitchRow label="Listen to voice notes"
          help="Off by default. Needs the one-time voice model download below."
          checked={form.wa_bot_voice_enabled} disabled={!canUpdate}
          testId="wa-bot-voice-enabled"
          onChange={(v) => set("wa_bot_voice_enabled", v)} />
        <SwitchRow label="Auto-send voice-note replies"
          help="Only in Auto-send mode, only for the ticked safe replies above, and only when the voice was heard clearly. Otherwise staff approve first."
          checked={form.wa_bot_auto_voice} disabled={!canUpdate}
          testId="wa-bot-auto-voice"
          onChange={(v) => set("wa_bot_auto_voice", v)} />
        {voice.ram_ok === false && (
          <p className="text-[13px] text-amber-700 dark:text-amber-300">{voice.ram_reason}</p>
        )}
        {!voice.sidecar_present && (
          <p className="text-[13px] text-amber-700 dark:text-amber-300">
            The voice listener comes with the full app update. Downloading
            the model now is still fine; voice notes go to your team until then.
          </p>
        )}
        {voice.download_error && (
          <p className="text-[13px] text-red-600">{voice.download_error}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {voice.model_present ? (
            <>
              <span className="text-[14px] font-semibold text-[#008069]">
                Voice model downloaded — ready
              </span>
              <button type="button" disabled={!canUpdate || busy === "voice-remove"}
                className="rounded-[10px] border border-[rgba(60,60,67,.25)] px-3 py-2 text-[14px] font-semibold cursor-pointer disabled:opacity-50"
                onClick={() => modelAction("voice-remove",
                  () => axios.post("/api/whatsapp/bot/voice-model/remove"),
                  "Voice model removed.")}>
                Remove voice model
              </button>
            </>
          ) : voice.downloading ? (
            <span className="text-[14px] font-semibold">
              Downloading… {voicePct}% of {voiceMb} MB
            </span>
          ) : (
            <button type="button" disabled={!canUpdate || busy === "voice-download"}
              className="rounded-[10px] bg-[#008069] px-3 py-2 text-[14px] font-semibold text-white cursor-pointer disabled:opacity-50"
              onClick={() => modelAction("voice-download",
                () => axios.post("/api/whatsapp/bot/voice-model/download"),
                "Voice model download started.")}>
              Download voice model ({voiceMb} MB, one time)
            </button>
          )}
        </div>
      </Section>

      <Section title="Shop facts the bot may use" testId="wa-bot-facts">
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          The bot never invents facts. If a fact is empty here (and not in
          Karobar), the customer is passed to a person.
        </p>
        <div>
          <label className={labelCls} htmlFor="wa-bot-hours">Shop hours</label>
          <input id="wa-bot-hours" className={inputCls} disabled={!canUpdate}
            value={form.wa_bot_shop_hours} placeholder="Example: 6 AM to 11 PM, every day"
            onChange={(e) => set("wa_bot_shop_hours", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="wa-bot-app-url">App download link</label>
          <input id="wa-bot-app-url" className={inputCls} disabled={!canUpdate}
            value={form.wa_bot_app_download_url} placeholder="https://…"
            onChange={(e) => set("wa_bot_app_download_url", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="wa-bot-offer">App offer text</label>
          <input id="wa-bot-offer" className={inputCls} disabled={!canUpdate}
            value={form.wa_bot_app_offer_text}
            placeholder="Example: 12% OFF on all medicines ordered in the app"
            onChange={(e) => set("wa_bot_app_offer_text", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="wa-bot-delivery">Delivery information</label>
          <textarea id="wa-bot-delivery" className={inputCls} rows={3}
            disabled={!canUpdate} value={form.wa_bot_delivery_info}
            placeholder="Example: Home delivery in Sillanwali. Delivery charge Rs. 150, free above Rs. 2,500."
            onChange={(e) => set("wa_bot_delivery_info", e.target.value)} />
        </div>
      </Section>

      <Section title="Honesty, handoff and limits" testId="wa-bot-behaviour">
        <SwitchRow label="Tell customers a reply is automated"
          help="Adds one honest line at the end of bot replies."
          checked={form.wa_bot_disclosure_enabled} disabled={!canUpdate}
          testId="wa-bot-disclosure"
          onChange={(v) => set("wa_bot_disclosure_enabled", v)} />
        <div>
          <label className={labelCls} htmlFor="wa-bot-disclosure-text">
            Automated-reply line (leave empty for the standard line)
          </label>
          <input id="wa-bot-disclosure-text" className={inputCls}
            disabled={!canUpdate} value={form.wa_bot_disclosure_text}
            placeholder="This reply was prepared by our automated assistant."
            onChange={(e) => set("wa_bot_disclosure_text", e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="wa-bot-handoff">
            When a person must help
          </label>
          <select id="wa-bot-handoff" className={inputCls} disabled={!canUpdate}
            value={form.wa_bot_handoff_behavior}
            onChange={(e) => set("wa_bot_handoff_behavior", e.target.value)}>
            <option value="draft_notice">
              Make a draft: “our team will help you shortly” (staff approve it)
            </option>
            <option value="silent">
              Stay silent — only flag it for staff, send nothing
            </option>
          </select>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="wa-bot-rate-contact">
              Max bot replies per customer / hour
            </label>
            <input id="wa-bot-rate-contact" type="number" min="1" max="100"
              className={inputCls} disabled={!canUpdate}
              value={form.wa_bot_rate_per_contact_hour}
              onChange={(e) => set("wa_bot_rate_per_contact_hour", e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="wa-bot-rate-global">
              Max bot replies for all customers / hour
            </label>
            <input id="wa-bot-rate-global" type="number" min="1" max="1000"
              className={inputCls} disabled={!canUpdate}
              value={form.wa_bot_rate_global_hour}
              onChange={(e) => set("wa_bot_rate_global_hour", e.target.value)} />
          </div>
        </div>
      </Section>

      <Section title="Optional AI model on this computer" testId="wa-bot-model">
        <SwitchRow label="Use the local AI model to word replies"
          help="Qwen3.5-2B runs on this computer only. It may only reword the exact Karobar facts — prices, names and links are checked, and any change falls back to the standard wording. Without the model, standard wording is used."
          checked={form.wa_bot_model_enabled} disabled={!canUpdate}
          testId="wa-bot-model-enabled"
          onChange={(v) => set("wa_bot_model_enabled", v)} />
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          One-time download {modelGb} GB. Needs 8 GB RAM minimum (16 GB
          recommended). The model stops by itself after about 90 seconds
          idle, so no RAM stays used. It never runs together with Smart OCR help.
        </p>
        {model.ram_ok === false && (
          <p className="text-[13px] text-amber-700 dark:text-amber-300">{model.ram_reason}</p>
        )}
        {!model.sidecar_present && (
          <p className="text-[13px] text-amber-700 dark:text-amber-300">
            The AI reader comes with the full app update. Downloading the
            model now is still fine; standard wording is used until then.
          </p>
        )}
        {model.download_error && (
          <p className="text-[13px] text-red-600">{model.download_error}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {model.model_present ? (
            <>
              <span className="text-[14px] font-semibold text-[#008069]">
                Model downloaded — ready{model.running ? " (running now)" : ""}
              </span>
              <button type="button" disabled={!canUpdate || busy === "remove"}
                className="rounded-[10px] border border-[rgba(60,60,67,.25)] px-3 py-2 text-[14px] font-semibold cursor-pointer disabled:opacity-50"
                onClick={() => modelAction("remove",
                  () => axios.post("/api/whatsapp/bot/model/remove"),
                  "Model removed.")}>
                Remove model
              </button>
            </>
          ) : model.downloading ? (
            <span className="text-[14px] font-semibold">
              Downloading… {downloadPct}% of {modelGb} GB
            </span>
          ) : (
            <button type="button" disabled={!canUpdate || busy === "download"}
              className="rounded-[10px] bg-[#008069] px-3 py-2 text-[14px] font-semibold text-white cursor-pointer disabled:opacity-50"
              onClick={() => modelAction("download",
                () => axios.post("/api/whatsapp/bot/model/download"),
                "Model download started.")}>
              Download model ({modelGb} GB, one time)
            </button>
          )}
        </div>
      </Section>

      <Section title="Test safely (nothing is sent)" testId="wa-bot-simulate">
        <p className="text-[13px] leading-5 text-[#8E8E93]">
          Type a customer message and see the draft. This test never sends a
          real WhatsApp message. Save your settings first.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[180px_1fr]">
          <input aria-label="Test phone number" className={inputCls}
            value={sim.phone} placeholder="0300 1234567"
            onChange={(e) => setSim({ ...sim, phone: e.target.value })} />
          <input aria-label="Test customer message" className={inputCls}
            value={sim.text} placeholder="Example: Panadol Extra available hai? Price kya hai?"
            onChange={(e) => setSim({ ...sim, text: e.target.value })} />
        </div>
        <button type="button" disabled={busy === "sim" || !sim.phone || !sim.text}
          className="rounded-[10px] bg-[#008069] px-4 py-2.5 text-[15px] font-semibold text-white cursor-pointer disabled:opacity-50"
          onClick={simulate}>
          {busy === "sim" ? "Testing…" : "Test message"}
        </button>
        {simResult && (
          <div data-testid="wa-bot-sim-result"
            className="rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] p-3 text-[14px] leading-6">
            <p>
              <strong>Decision:</strong> {simResult.decision}
              {simResult.draft?.intent ? <> · <strong>Type:</strong> {simResult.draft.intent}</> : null}
              {simResult.draft?.language ? <> · <strong>Language:</strong> {simResult.draft.language}</> : null}
            </p>
            {simResult.draft?.draft_text && (
              <p className="mt-1 whitespace-pre-wrap">{simResult.draft.draft_text}</p>
            )}
            {simResult.decision === "business_gate" && (
              <p>Blocked: WhatsApp Business is not confirmed for the linked number.</p>
            )}
            {simResult.decision === "bot_disabled" && (
              <p>The bot is off. Turn it on above and save first.</p>
            )}
            {simResult.decision === "kill_switch" && (
              <p>The kill switch is ON, so the bot did nothing.</p>
            )}
          </div>
        )}
      </Section>

      {canUpdate && (
        <div className="flex items-center justify-end gap-3 pb-2">
          <span className="text-[13px] text-[#8E8E93]">
            Saves only the AI reply assistant settings on this page.
          </span>
          <button type="button" onClick={save} disabled={saving}
            data-testid="wa-bot-save"
            className="rounded-[12px] bg-[#008069] px-5 py-3 text-[15px] font-semibold text-white cursor-pointer disabled:opacity-60">
            {saving ? "Saving…" : "Save bot settings"}
          </button>
        </div>
      )}
    </div>
  );
}
