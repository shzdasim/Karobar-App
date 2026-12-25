# WhatsApp AI reply assistant — Phase 1

Malik explicitly started this project on 2026-12-25, reversing the
earlier no-auto-replies rule for this bot only.

## Shape
- Default OFF. Settings home: WhatsApp page → Settings tab → AI reply
  assistant. Plain easy English, kill switch acts immediately.
- Draft-approve is the default mode: staff Approve / Edit / Reject /
  Human takeover on every draft (Chats tab, above the inbox).
- Auto-send needs Auto-send mode AND the per-intent tick AND a
  proven-safe intent with complete Karobar facts: shop hours/address,
  app download/offer (only if configured), product
  availability/price, order status (order number + customer number
  must match), delivery info (only if configured).
- Never auto-send: medical/dosage/diagnosis, prescription/narcotic,
  complaint/refund/angry, unknown, ambiguous product/order identity.
  Those become a human handoff draft.
- Facts only from Karobar DB/settings. Availability is
  Available / Not Available — quantity is never shown. Price is the
  exact retail unit price (pack price = unit × pack size, the POS
  charge), currency from Settings. Multiple product matches ask for
  clarification. Missing fact = human handoff, never invented.
- Languages: English, Urdu script, Roman Urdu (deterministic
  templates for all three).
- Optional local model: Qwen3.5-2B text-only Q4_K_M (1.28 GB,
  SHA-256 verified download, removable) in the same pinned llama.cpp
  sidecar bundle as Smart OCR help (`llama-server`). It may only
  reword a fact-locked template; a validator rejects changed
  numbers/names/links back to the template. Context 4096,
  parallel 1, thread cap, below-normal priority, 8 GB RAM gate,
  idle-kill after ~90 s (zero idle RAM), one model at a time shared
  with Smart OCR (OCR preempts chat). Model missing/slow/busy =
  template fallback, never a crash or a slow counter.
- Business WhatsApp only: if the linked account is not confirmed
  Business, the bot cannot be enabled or send. Baileys is unofficial;
  auto-replies raise ban risk on the shop number (warned in UI).
- Human takeover stops the bot for that conversation (persisted)
  until staff resume it. Per-contact + global hourly rate limits,
  duplicate provider-message prevention, full audit log
  (`whatsapp_bot_audit`) of every decision/draft/approve/reject/
  auto-send/handoff with facts, intent and model/template source.
- Simulate box in Settings tests messages with a capturing sender —
  it can never send a real WhatsApp message.


## Product inquiry conversation (2026-12-25)
- Customers can ask availability/price in English, Urdu script or
  Roman Urdu, with misspellings, brand + strength + form + pack
  size, and multiple products in one message. Exact Karobar facts
  only: Available / Not Available (quantity never shown, expired
  stock excluded), retail unit/pack price, requested-quantity total
  only when stock can fulfil it, configured app offer only.
- Ambiguous variants/strengths/forms/packs get a numbered
  clarification; replying "1", "doosra wala", a name or a strength
  resolves it. Follow-ups ("price?", "available hai?", "2 pack ka
  price?", "koi alternative hai?") use conversation context
  (12-hour expiry, stored per phone).
- Not Available: catalogue alternatives from DB only (same
  category/strength/form, available, priced, not controlled),
  worded as similar options — pharmacist/team confirms suitability,
  never a medical-equivalence claim. Explicit "demand note kar
  dein" creates a pending User Demand (deduped), with no
  procurement/date promise.
- Order/reserve requests collect product, quantity, name and
  pickup/delivery address across turns, then become a human
  handoff draft. The bot never confirms order, stock reservation,
  payment or delivery.
- Draft-approve remains default. Auto-send product replies only
  when Malik enables Auto-send mode + the product tick, and only
  for complete, unambiguous product facts. Clarification, partial,
  order, demand, controlled/medical/complaint/unknown never
  auto-send.

## Before auto-send goes live
Malik approval, push + build, full installer (sidecar), model
download + speed/RAM test on Mac and shop PC, real WhatsApp
acceptance on the shop number, and the ban-risk decision.

## Elegant product cards — reliable delivery (2026-12-25)
- Malik live test proved Baileys native-flow cards can be
  server-acked yet silently dropped by the customer's phone
  (Karobar showed sent, mobile received nothing). Reliable order:
  1. numbered/plain text first (guaranteed reply);
  2. elegant full-card images as NORMAL WhatsApp image messages
     (render on every client) — green header area (real catalogue
     picture when one exists, otherwise product name typed in white
     writing) over a white details area (name, Available/Not
     Available, pack, exact unit/pack price, reply instruction;
     stock quantity never shown; controlled products never get a
     card);
  3. interactive buttons/list last, enhancement only (View details /
     Order request / See alternative; several matches = single-
     select list). Tapping replies with full details and next
     actions; numbered replies ("1", "doosra wala") always work.
- Multiple products: individual numbered card images for the top 4
  choices (anti-spam limit); any further choices ride in the
  numbered text/list. Single product: one card image + buttons +
  text. Captions repeat name/availability/price/instruction.
- Card images are generated locally (sharp), cached in
  storage/wa-bot-cards/ with a hash covering name/facts/language, so
  changed prices get a fresh card. A bad catalogue picture falls
  back to the white-name green header — never a fake photo, shop
  logo not redrawn. Image/interactive failures are audited and can
  never leave the customer with nothing (text already delivered).
- Draft-approve: staff preview the exact card images above the
  inbox; Approve sends text + card images + buttons, an edited
  reply sends as text only. Clarification cards never auto-send; a
  complete unambiguous product reply auto-sends only with Auto-send
  mode + the product tick. Taps are token-bound to the issuing
  conversation, audited, duplicate taps ignored; stale cards ask
  the customer to type the name again instead of quoting.
- Real-phone acceptance on the shop number still owed after push/
  build; delivery is proven only by delivered/read receipts, never
  by the server ack.
- Real-DB benchmark 2026-12-25 (scratch copy, 14,122 products):
  808 generated cases + 33 conversation/card cases, all pass after
  fixes (transposed-letter misspellings, fuzzy retrieval limits,
  app/delivery intent precedence). Report:
  ~/workspace/karobar-wabot-benchmark/REPORT.md

## Prescription photo reading (2026-12-25)
- Customer sends a prescription photo or PDF document on WhatsApp.
  Two separate toggles, both default OFF: "Read prescription
  photos" (wa_bot_prescription_enabled) and "Auto-send clear
  prescription cards" (wa_bot_auto_prescription, Auto-send mode
  only). Reading uses the existing local PP-OCR engine (no paid
  API); sideways photos retry rotations when the read is garbled;
  PDF text layer or page images are read the same way.
- A medicine line becomes a quotable card only when OCR confidence
  is high AND the Karobar match is exact (brand near-exact,
  strength/form agree). Quantity/duration are shown to the
  pharmacist only when clearly printed. Cards carry Available /
  Not Available + exact price (generated green name card when no
  catalogue picture); stock quantity is never shown.
- Never invents: uncertain/unreadable line, ambiguous variant,
  unknown medicine, controlled/narcotic medicine, or any dosage
  instruction -> pharmacist handoff. The customer then receives
  only an acknowledgement (auto-sent in Auto-send mode; draft mode
  sends nothing by itself) and no medicine/price is quoted until
  the pharmacist approves the draft. The bot never gives
  medical/dosage advice, never says a prescription is valid, and
  never confirms dispensing or reservation.
- Pharmacist review above the inbox: original photo beside the
  extracted lines with per-line status/confidence; remove a line,
  pick the correct product for an unclear line, or add a missed
  medicine, then Approve (sends medicine list + cards), Reject, or
  Human takeover. Card taps (details/order request) still need
  human confirmation. Duplicate photo delivery is ignored once;
  every step is audited.
- Generated-prescription OCR test 2026-12-25 (real DB copy):
  clear 2/2, multi-medicine 4/4, rotated 2/2 after rotation retry,
  blurry 2/2 matched; ambiguous/unknown/controlled/dosage/
  scribble cases all went to the pharmacist with no quote. Real
  doctor handwriting is unproven — unclear handwriting hands off
  by design. Report: ~/workspace/karobar-wabot-prescription/

## Voice notes (2026-12-25)
- Customer sends a WhatsApp voice note (Ogg Opus) or audio file.
  Two toggles, both default OFF: "Listen to voice notes"
  (wa_bot_voice_enabled) and "Auto-send voice-note replies"
  (wa_bot_auto_voice; Auto-send mode + the intent tick + a clear
  transcript are also required, otherwise staff approve the draft).
- Listening is local and free: whisper.cpp sidecar (pinned b5907,
  fetched+verified in beforePack; macOS builds from pinned source
  because upstream publishes no macOS CLI) + Whisper small
  multilingual q5_1 model (~190 MB one-time download from Settings,
  SHA-256 verified, removable). No paid API; audio never leaves
  the computer. One local AI job at a time (shared lock with Smart
  OCR / reply model); bounded size/duration/timeout; child process
  only. Full installer required (sidecar + ogg-opus-decoder dep);
  patch updates cannot carry it. On a dev Mac pull: run
  `npm install` then `node scripts/fetch-whisper-sidecar.mjs`
  (needs cmake) and download the voice model in Settings.
- Transcript (English / Urdu script / Roman Urdu) runs through the
  exact same intent, product matching, clarification, cards,
  order-collection, draft/auto and audit path as typed text.
  Greetings, spoken quantities ("two packs of Panadol Extra") and
  common Urdu-script brand names (فیبرول، پیناڈول…) are understood.
- Never invents: low token-probability confidence, empty/garbled
  transcript, unsupported audio type, missing model/sidecar, or a
  medical/dosage request -> person-must-help handoff with the
  transcript shown to staff; no product/price is quoted.
- Generated voice-note test 2026-12-25 (real DB copy, TTS notes
  converted to WhatsApp Ogg Opus): English Febrol (incl. pink-noise
  version) -> FEBROL clarification choices, never M FER; Urdu
  Panadol/Febrol -> clarification choices; English order "two
  packs of Panadol Extra" -> order noted, asks name/pickup-address;
  misheard Betnovate -> clarification; garbled Caricef note and
  Urdu medical note -> handoff, no quote. VM transcription took
  ~32-38 s per short note (shared VM; shop PC/Mac speed unproven).
