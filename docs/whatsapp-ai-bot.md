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

## Clickable product cards (2026-12-25)
- Product inquiries also carry tappable WhatsApp cards: several
  matches = a single-select list (name, Available/Not Available,
  unit/pack price per row); one exact product = a card with View
  details / Order request / See alternative buttons. Tapping a card
  replies with full details (availability, unit/pack price,
  requested-quantity total, configured app offer) and next actions.
  Stock quantity is never shown; controlled/prescription products
  never get a card (human handoff).
- Image: only the real catalogue image (`products.image`, approved
  in Product Images) — never guessed. A single card carries it as
  the WhatsApp header image; WhatsApp list rows cannot carry images,
  so multi-product images show in the Karobar draft preview only.
- Transport is Baileys native-flow interactive (unofficial link):
  rendering is client-dependent (Android/iOS/Business versions
  differ, some show only the body text). Every card message carries
  the exact numbered-text fallback with the same choices; an
  explicit interactive-unsupported failure sends that text
  automatically (ambiguous failures never double-send). Real-phone
  acceptance on the shop number is still owed before relying on
  cards; numbered replies ("1", "doosra wala") always keep working.
- Draft-approve: staff preview the exact cards above the inbox;
  Approve sends the interactive payload, an edited reply sends as
  text only. Clarification cards never auto-send; a complete
  unambiguous product reply auto-sends cards only with Auto-send
  mode + the product tick. Taps are token-bound to the issuing
  conversation, audited (selected product/message ids), and
  duplicate taps are ignored; stale cards ask the customer to type
  the name again instead of quoting.

## Generated product card image (2026-12-25)
- No catalogue picture -> elegant generated name card: deep City
  green (#064E3B) background, white writing, product name typed on
  it (strength/form/pack from the Karobar name, pack line when pack
  size is not in the name), small City Pharmacy label, gold rule.
  Never a fake product photo; shop logo not redrawn. Real catalogue
  image always wins. Cached per product in storage/wa-bot-cards/
  (hash of id+name+pack+label); no price/availability printed on
  the image. Single card = WhatsApp header image; multi-product
  list rows cannot carry images, draft preview shows thumbnails.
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
