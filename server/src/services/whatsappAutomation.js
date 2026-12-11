// WhatsApp Product Inquiry Automation — deterministic engine (Phase 2.1 Phase A).
//
// Answers "Do you have Panadol?", "Brufen 400 ka rate kya hai?", "5 pack
// mil jayenge?" from Karobar's real DB. NO AI, no Cube/Groq/Gemini, no
// orders/invoices/stock changes/payments/medical advice/substitution/bulk.
//
// Worker B's services (dedicated modules, required directly — there are
// NO local fallbacks: if a dependency module fails to load, this module
// fails to load too, and the worker treats that as a fatal engine error,
// never a silent send. If a service THROWS during matching or pricing,
// the job fails closed with no automated reply; a missing/invalid price
// VALUE (null prices) is different — it still answers "price on request".
// A stock-service throw keeps its existing behaviour: an
// unable-to-check reply with no stock quoted.)
//   whatsappProductMatch.parseInquiry(text) ->
//     { normalized, barcode, quantity, unit ('pack'|'unit'|null), unitWord,
//       strengthTokens, formTokens, productText }
//   whatsappProductMatch.matchProduct(conn, parsed) ->
//     { decision, method, candidates, selectedId, matchedQuery }
//     decisions: 'exact_barcode' | 'exact_name' | 'unique_prefix' |
//                'ambiguous' | 'unsafe_match' | 'unmatched'
//     candidates: [{ id, name, formulation, pack_size, unit_sale_price,
//                    pack_sale_price, available_units? }]
//     matchedQuery: the product query that actually matched (the
//       successful prefix attempt, e.g. 'brufen 400'), or null when
//       nothing matched — the engine echoes THIS in its
//       ambiguous/unmatched replies, never the whole incoming message.
//   whatsappRetailPricing.getRetailPrice(conn, product) ->
//     { unit_price, pack_price, source ('product'|'fefo_batch'|'none'),
//       batch_id, batch_expiry }
//   whatsappStock.getSellableStock(conn, ids) ->
//     Map(id -> { available_units, available_packs, pack_size, ... })
//   whatsappUnits: packsToUnits / unitsToPacks / validatePackSize — pack
//     sizes are validated strictly (an invalid pack_size throws, never a
//     silent default of 1); strips have NO known size in the catalogue, so
//     a "5 strips" request is never converted to units or packs.
//   whatsappAutomationLimits.reserveReplyAttempt(pool, phone, job) —
//     at most 10 automated reply attempts per phone per rolling hour
//     (DB-persisted, survives restarts; the check+insert is atomic per
//     phone — see that module); acquire/releaseDispatchLock — a
//     per-phone lock held only across the send() call, so two workers
//     can never dispatch to the same conversation concurrently.
//
// Stock rule: available_units = MAX(0, products.quantity - expired batch
// qty), i.e. bookerOrders.availableStockForProducts — never raw
// products.quantity, which still counts expired batches.
//
// Pricing rule (final gate, Items 1 + 2): RETAIL only — the stored
// pack_sale_price is NOT authoritative for a retail quote, because the
// retail POS never charges it. Traced from the real POS path and proven
// with controlled sales (see whatsappRetailPricing.js header and
// ~/workspace/karobar-whatsapp-crm/whatsapp-automation/final-gate/POS-TRACE.md):
// the retail form submits ONE price per row — the UNIT price — and has no
// pack_price input; invoiceCalc charges lineGross = r2(qty-in-units x
// unit price), and the line's pack_price is derived FROM the unit price
// (r2(price x packSize)) or ignored when supplied. So the amount a
// customer actually pays for N packs is packs x pack_size units at the
// FEFO unit price(s) — e.g. Panadol on the -num test-DB copy (unit 3.81,
// stored pack 762.92): Rs 762.00 per pack, Rs 3,810.00 for 5 packs, NOT
// Rs 762.92 / Rs 3,814.60. (On the older copy the stored unit is 3.8146,
// so 200 x 3.8146 = 762.92 exactly and the two rules coincide for that
// product — the engine computes from the stored unit price either way, so
// it follows whichever value the live DB holds.)
// Every quantity total therefore comes from getRetailPriceForQuantity's
// FEFO breakdown (live batches + unbatched stock at the product unit
// price), never from requestedPacks x packPrice. The stored pack price is
// still recorded in the audit log (retail_pack_price) but is NEVER quoted
// to a customer — not in a total, not as a "per pack" phrase. A missing
// or invalid UNIT price fails closed to "price on request": no unit price
// is ever derived from a pack price (the POS derivation is path-dependent
// — form toFixed(2) vs invoiceCalc r4 — so it cannot be established
// reliably). The one known divergence: invoiceCalc integer-rounds the
// WHOLE invoice total and bill discount/tax are bill-level, so the quote
// is the POS line total before those bill-level steps (at most Rs 0.50
// per invoice from rounding).
//
// Send contract (verified in server/src/services/whatsappAgent.js):
// sendWhatsAppMessage() returns { ok:true, status:'sent',
// recorded_message_id } on success. On failure it returns ok:false with
// status 'not_connected' ONLY when no channel exists at all (sidecar down
// AND no Cloud API configured) — dispatch was then impossible, so that is
// the one DEFINITIVE failure and the only one ever retried (once).
// status 'failed' means the sidecar answered with an error OR stayed
// unreachable after the one allowed retry: the message MAY already have
// gone out, so it is AMBIGUOUS — logged 'uncertain', never retried, never
// re-sent. A thrown send error is ambiguous too. The real sender also
// records its own outbound whatsapp_messages row (status sent/failed),
// which is why the staff-takeover check below excludes rows the automation
// log already claims as its own sends.
//
// B2.2-RU Roman Urdu First Language (2026-12-09) — every automated
// customer-facing reply is Roman Urdu (TEMPLATES below, selection list
// text, split-price phrase, request text). English understanding is
// preserved: the matcher and the follow-up recogniser still accept
// English phrasing, and English product names / strengths / barcodes /
// catalogue identifiers are never translated. The language layer is
// whatsappRomanUrdu.js (closed spelling map + number-word conversion,
// greeting and medical-question detection) — deterministic, no AI, no
// fuzzy matching. What was deliberately NOT added: a greeting is
// answered only when the message is greeting-only; there is NO
// rate-limit reply, NO automation-off reply and NO per-customer
// language switch (the rate limit is a safety cap — replying to it
// would defeat it — and automation OFF means silence by design).
// A medical question (dosage / purpose / side effects, closed
// patterns) gets the Roman Urdu handover reply, never advice.
// Phase B2.2-RU Phase 2 (§§15–24): conversational intents — thanks,
// confirmation, negation/correction, farewell, small talk, delivery /
// payment handover and human-support handover — are recognised
// deterministically (whatsappRomanUrduIntents.js, discourse view +
// whole-phrase patterns + conversation context) and answered from
// the templates below, before product matching, so a pleasantry can
// never be searched as a medicine name and haan / nahi / acha / ok /
// shukriya can never consume a pending selection.

// B2.2-variant Final Corrective Pass (2026-12-09) — selection
// reservation lifecycle (whatsappPendingSelection.js). A bare-number
// job RESERVES the pending selection (one owner = its queue job id)
// instead of claiming (deleting) it before the pre-send gate: a
// temporary gate rejection (rate_limited, automation_disabled)
// releases the reservation back to pending, so a valid selection is
// never lost. The selection is CONSUMED at the dispatch-acceptance
// boundary — gate passed, dispatch lock held, immediately before
// send() in sendReply — so once dispatched it is GONE and a later
// bare number can never re-pick it (override A, refined not
// abandoned). Reprocessing the SAME list reuses the stored row with
// its original listed_at / expires_at (Correction 2); only a
// genuinely different inquiry gets a fresh window. Superseding is
// post-match now: any match decision except 'unmatched' supersedes —
// an unmatched message ("thank you", "hello") never destroys the
// pending list.
//
// Requiring this module starts NOTHING (no timers, no sends at load).
'use strict';

const queue = require('./whatsappAutomationQueue');
const limits = require('./whatsappAutomationLimits');
// Dedicated services, required directly at module top (no try/catch
// fallback — see the header comment). These are the ONLY implementations
// of matching, pricing, stock and unit conversion.
const { parseInquiry, matchProduct: dedicatedMatchProduct, matchExactProductName, canonicalStrengthToken, strengthTokensInText } = require('./whatsappProductMatch');
const { getRetailPrice: dedicatedGetRetailPrice, getRetailPriceForQuantity: dedicatedGetRetailPriceForQuantity } = require('./whatsappRetailPricing');
const { getSellableStock: dedicatedGetSellableStock } = require('./whatsappStock');
const { validatePackSize, packsToUnits, unitsToPacks } = require('./whatsappUnits');
const contextService = require('./whatsappConversationContext');
// Phase B2.2-variant — numbered product-variant selection store.
const pendingSelection = require('./whatsappPendingSelection');
// Phase B2.2-RU — Roman Urdu first language: closed spelling
// normalisation, number-word conversion, greeting and medical-question
// detection (whatsappRomanUrdu.js). The engine normalises the raw
// inbound text ONCE with it (see processAutomationJob) and uses the
// normalised text for every parse decision; all customer-facing
// templates below are Roman Urdu.
const romanUrdu = require('./whatsappRomanUrdu');
// Phase B2.2-RU Phase 4 — privacy-safe unknown-token measurement
// (whatsappRomanUrduMeasurement.js). Aggregate counts only, disabled
// by default; see that module's header for the privacy rules.
const measurement = require('./whatsappRomanUrduMeasurement');
const units = { validatePackSize, packsToUnits, unitsToPacks };

// ---------------------------------------------------------------------------
// Templates — replies are built from these ONLY, with verified DB values.
// (Wordings authored here: the parent brief's exact wordings were not in
// this worker's task packet. Product name is always the DB name; internal
// IDs, prices-as-guesses and wholesale prices never appear.)
// ---------------------------------------------------------------------------

function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtMoney(n) {
  return `Rs ${r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Per-UNIT display price. Totals are always 2dp (fmtMoney), but a stored
// unit price can carry 4dp (Panadol: 3.8146 on the older test-DB copy), and
// rounding it to 2dp for display would make the reply arithmetically
// false (1000 x "Rs 3.81" is Rs 3,810, not the quoted Rs 3,814.60). So a
// unit price is shown with 2dp when it has none beyond that, else with
// up to 4dp — exactly the rate the total was computed from.
function fmtUnit(n) {
  return `Rs ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

function fmtNum(n) {
  return String(Number(n || 0).toLocaleString('en-US'));
}

function validPrice(n) {
  return n !== null && n !== undefined && Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : null;
}

// Display name: the DB name with irregular spacing collapsed (the
// catalogue holds names like "BRUFEN  200MG TAB"). Applied to the `name`
// argument of EVERY template call, and to the ambiguous names list — a
// customer-facing reply never shows a double-spaced name.
function displayName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim();
}

// Price phrase for a SPLIT quote (Pass 2, item 2): the requested quantity
// spans live batches with different retail unit prices, so no single "per
// unit" price is true. Lists each priced segment in FEFO order, e.g.
// "Rs 10.00 per unit pehle 100 units ke liye, Rs 12.00 per unit agle
// 50 units ke liye". Unit prices use fmtUnit (up to 4dp) so the phrase stays
// arithmetically true for 4dp stored prices (see fmtUnit). "per unit" is
// kept as-is: it is the phrase Pakistani pharmacy customers use.
function splitPricePhrase(segments) {
  return segments.map((s, i) => {
    const when = i === 0 ? 'pehle' : 'agle';
    return `${fmtUnit(s.unit_price)} per unit ${when} ${fmtNum(s.units)} units ke liye`;
  }).join(', ');
}

// Price phrase from VERIFIED UNIT prices only — never a pack price. The
// retail POS charges units x unit price (see the header), so a stored
// pack price is not a quotable price: quoting "Rs 762.92 per pack" would
// promise a pack charge the till never makes (it charges Rs 762.00 on a
// DB whose unit price is 3.81). Returns '' when no unit price is verified.
function pricePhrase(unitPrice) {
  const unit = validPrice(unitPrice);
  if (unit === null) return '';
  return `${fmtUnit(unit)} per unit`;
}

const TEMPLATES = {
  // Product found, in stock, no quantity asked.
  // B2.2-RU: every template is Roman Urdu. Product names, numbers and
  // prices are unchanged — only the surrounding language moved. The
  // stock quantities in these replies are the pre-existing behaviour
  // (B2.3 stock privacy is a later, unapproved phase — this pass
  // changes language only, never what is disclosed).
  available: ({ name, packs, units, priceText }) =>
    `Ji, ${name} dastiyab hai. Hamare paas ${fmtNum(packs)} pack (${fmtNum(units)} units) mojood hain. ` +
    `Qeemat: ${priceText}.`,
  // Quantity asked and fully available. reqText describes the ask
  // ("5 pack (1,000 units)" or "500 units"); totalFor matches it.
  availableQty: ({ name, reqText, packs, units, priceText, total, totalFor }) =>
    `Ji, ${name} dastiyab hai. Aap ne ${reqText} manga hai — ` +
    `hamare paas ${fmtNum(packs)} pack (${fmtNum(units)} units) mojood hain. ` +
    `Qeemat: ${priceText}, kul ${fmtMoney(total)} ${totalFor} ke liye.`,
  // Some stock, but less than asked for. reqText describes the ask
  // ("5 pack (1,000 units)" or "200 units"); priceText is the
  // per-batch phrase for the AVAILABLE quantity only (final gate, Item 2)
  // and total is the POS-equivalent total for that available quantity —
  // never a price for the requested quantity, which is not in stock.
  partial: ({ name, reqText, packs, units, priceText, total }) =>
    `${name} ke sirf ${fmtNum(packs)} pack (${fmtNum(units)} units) mojood hain, ` +
    `jo aap ke mange hue ${reqText} se kam hain. ` +
    `Mojood ${fmtNum(units)} units ki qeemat: ${priceText}, kul ${fmtMoney(total)}. ` +
    `Barah-e-karam tasdeeq karein ke kya aap ko mojood quantity chahiye?`,
  outOfStock: ({ name }) =>
    `Maazrat, ${name} filhal mojood nahi hai. Kya aap chahte hain ke hamari team aap ki madad kare?`,
  // Availability is verified, but no retail price exists (or pricing failed):
  // report stock, never invent a price, never fall back to wholesale.
  priceOnRequest: ({ name, packs, units }) =>
    `Ji, ${name} dastiyab hai. Hamare paas ${fmtNum(packs)} pack (${fmtNum(units)} units) mojood hain. ` +
    `Qeemat maloom karne ke liye tasdeeq karein — hum aap ko maujooda qeemat bata denge.`,
  priceOnRequestQty: ({ name, reqPacks, reqUnits, packs, units }) =>
    `Ji, ${name} dastiyab hai. Aap ne ${fmtNum(reqPacks)} pack (${fmtNum(reqUnits)} units) mange hain — ` +
    `hamare paas ${fmtNum(packs)} pack (${fmtNum(units)} units) mojood hain. ` +
    `Qeemat maloom karne ke liye tasdeeq karein — hum aap ko maujooda qeemat bata denge.`,
  // In-stock but the pack size is invalid, so no pack claim can be made:
  // report verified units only, never a pack count.
  availableUnitsOnly: ({ name, units, priceText }) =>
    `Ji, ${name} dastiyab hai. Hamare paas ${fmtNum(units)} units mojood hain. ` +
    (priceText ? `Qeemat: ${priceText}.` : 'Qeemat maloom karne ke liye tasdeeq karein — hum aap ko maujooda qeemat bata denge.'),
  // More than one candidate (or look-alikes that match nothing): list them,
  // select nothing, ask. (Store-failure fallback only — the numbered list
  // is the normal path.)
  ambiguous: ({ query, names }) =>
    `Is naam se aik se zyada products mil rahe hain: ${names.map((n) => displayName(n)).join(', ')}. Barah-e-karam apni required strength ya form batayein.`,
  // Nothing matched at all. Text only: the automation never asks for a
  // photo (Phase A processes text inquiries only).
  unmatched: ({ query }) =>
    `Maazrat, humein "${query}" hamare stock mein nahi mila. Barah-e-karam spelling check karein — hamari team aap ki madad karegi.`,
  // Stock could not be verified (stock service threw): never quote stock.
  unableToCheck: () =>
    `Maazrat, hum filhal stock check nahi kar sakte. Hamari team jald aap ko jawab degi.`,
  // Phase B1 — follow-up recognised ("One pack price?") but this contact
  // has no live context (never identified a product, or the context
  // expired, or the stored product no longer exists): ask the customer
  // to name the product instead of guessing from the follow-up words.
  followupNoContext: () =>
    `Barah-e-karam batayein ke aap ko kaunsi product chahiye — product ka naam aur strength?`,
  // Phase B1 — follow-up phrasing, but the quantity cannot be established
  // safely (two different quantities, a bare number with no unit):
  // clarify, never guess.
  followupClarifyQuantity: () =>
    `Barah-e-karam batayein ke aap ko kitne packs chahiye — masalan, 1 pack ya 2 packs?`,
  // Phase B2.2-variant — numbered selection list. `lines` are the exact
  // numbered display lines (verbatim DB names + " (Pack of N)" when
  // pack_size > 1); `total` is the full candidate count, so an overflow
  // line is shown when only the first 10 are listed. No product IDs,
  // prices, or stock quantities ever appear in a list.
  selectionList: ({ query, lines, total }) => selectionListText(query, lines, total),
  // Phase B2.2-variant — invalid option number: re-show the SAME list
  // (same lines, same fixed expiry — the row is never touched, so the
  // TTL cannot move).
  selectionInvalid: ({ query, lines, total }) =>
    `Ye option number list mein mojood nahi hai. Barah-e-karam list mein se sahi number bhejein.\n\n` + selectionListText(query, lines, total),
  // Phase B2.2-variant — the pending selection expired before the
  // customer answered: never resolve a stale number.
  selectionExpired: () =>
    `Aap ki selection ka waqt khatam ho gaya hai. Barah-e-karam product ka naam dobara bhejein.`,
  // Phase B2.2-RU — greeting-only message ("Assalam o alaikum").
  greeting: () =>
    `Wa alaikum assalam! Aap ko kaunsi product chahiye? Barah-e-karam product ka naam aur strength bhejein.`,
  // Phase B2.2-RU — medical question (dosage / purpose / side effects,
  // closed patterns in whatsappRomanUrdu.js): safe handover to staff,
  // never advice, never a product answer. Wording is the spec §23
  // exact reply (Phase 2 changed it from the earlier "hamari team
  // aap ki madad karegi" phrasing).
  medicalHandover: () =>
    `Maazrat, dawa ke istemal ya dose ke bare mein hamari team ya pharmacist se tasdeeq karna zaroori hai. Barah-e-karam un se rabta karein.`,
  // Phase B2.2-RU Phase 2 (§§17–22) — conversational intents. The
  // thanks, farewell, delivery/payment and medical wordings are the
  // spec's exact replies; the others are the spec's suggested
  // replies, standardised to the same Roman Urdu politeness
  // ("Barah-e-karam", "Maazrat"). No placeholders, product names,
  // prices or quantities appear in any of them.
  // Thanks (§17) — exact spec reply. A thanks message never triggers
  // product matching.
  thanks: () =>
    `Ji, khushi hui madad karke! Agar mazeed kisi cheez ki zaroorat ho to bata dein.`,
  // Confirmation (§18) — polite acknowledgement only. NEVER
  // permission to create an order, approve a medicine, change a
  // product or select a variant; a pending selection survives it.
  confirmation: () =>
    `Ji, theek hai! Agar mazeed kisi cheez ki zaroorat ho to bata dein.`,
  // Negation after a numbered list (§19) — the sentence that heads
  // the re-shown list (the engine appends the SAME stored list
  // text). Never infers the next variant, never selects option 2.
  negationReshowList: () =>
    `Koi baat nahi. Barah-e-karam list mein se apni required product ka number bhejein.`,
  // Negation after a product identification (§19) — ask for the
  // correct product name / strength. The engine also clears the B1
  // context, so a later follow-up cannot answer about the rejected
  // product.
  correctionAskProduct: () =>
    `Maazrat. Barah-e-karam sahi product ka naam aur strength bhejein.`,
  // Negation with no pending list and no identified product (§19) —
  // polite acknowledgement, ask what is needed, do not push.
  negationNoContext: () =>
    `Koi baat nahi. Barah-e-karam batayein ke aap ko kya chahiye?`,
  // Farewell (§20) — exact spec reply. Never a product inquiry.
  farewell: () =>
    `Allah hafiz! Dobara kisi madad ki zaroorat ho to humein message kar dein.`,
  // Small talk (§21) — brief, natural, and never a claim to be
  // human ("sab theek hai", not "main theek hoon"). Pivots to the
  // product question, as a shop reply should.
  smallTalk: () =>
    `Alhamdulillah, sab theek hai! Aap ko kaunsi product chahiye? Barah-e-karam product ka naam aur strength bhejein.`,
  // Delivery / payment handover (§22) — exact spec reply. No
  // invented delivery availability, charges, time, payment methods,
  // online payment or credit terms; no delivery/payment feature.
  deliveryPaymentHandover: () =>
    `Maazrat, is maloomat ke liye hamari team aap ki madad karegi. Barah-e-karam staff se rabta karein.`,
  // Human-support request (§15) — staff handover. Same shape as the
  // delivery/payment handover, worded for a request to talk to a
  // person rather than for information.
  staffHandover: () =>
    `Maazrat, is sawal ke liye hamari team aap ki madad karegi. Barah-e-karam staff se rabta karein.`,
};

// Phase B2.2-variant — one numbered display line for a candidate:
// "1. NOVIDAT TABLET 250MG (Pack of 10)". The DB name is shown
// verbatim (whitespace collapsed by displayName — catalogue typos such
// as SUSPENTION are never corrected); the pack suffix appears only
// when pack_size is a finite number greater than 1.
function formatSelectionLine(candidate, index) {
  const packSize = candidate?.pack_size !== null && candidate?.pack_size !== undefined
    ? Number(candidate.pack_size) : null;
  const pack = Number.isFinite(packSize) && packSize > 1 ? ` (Pack of ${packSize})` : '';
  return `${index}. ${displayName(candidate?.name)}${pack}`;
}

// Phase B2.2-variant — the full list message: header with the matched
// query (upper-cased, e.g. "Aap ko kaunsi NOVIDAT product chahiye?"),
// the numbered lines, an overflow line when the full candidate count
// exceeds the shown lines, and the reply instruction. B2.2-RU: the
// header, overflow line and instruction are Roman Urdu; the numbered
// lines (verbatim DB names) are unchanged.
function selectionListText(query, lines, total) {
  const shown = (lines || []).length;
  const overflow = Number(total) > shown
    ? `\n\n${total} mein se ${shown} products dikhaye gaye hain. Barah-e-karam apni required strength ya form batayein.`
    : '';
  return `Aap ko kaunsi ${String(query || '').toUpperCase()} product chahiye?\n\n` +
    (lines || []).join('\n') + overflow + `\n\nBarah-e-karam option ka number bhejein.`;
}

function buildAutomationReply(kind, data) {
  const fn = TEMPLATES[kind];
  if (!fn) throw new Error(`unknown automation reply template: ${kind}`);
  return fn(data);
}

// Intent is derived by the ENGINE from the parse (the matcher's parse
// carries no intent field): a quantity phrase makes it a quantity inquiry.
function deriveIntent(parsed) {
  if (!parsed) return 'unknown';
  if (parsed.quantity !== null && parsed.quantity !== undefined && parsed.unit) return 'quantity_inquiry';
  if (parsed.productText) return 'product_inquiry';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Settings / contact reads (fresh every time — no caching)
// ---------------------------------------------------------------------------

async function isAutomationEnabled(pool) {
  const [rows] = await pool.query('SELECT whatsapp_automation_enabled FROM settings WHERE id = 1 LIMIT 1');
  return Number(rows?.[0]?.whatsapp_automation_enabled) === 1;
}

async function isConversationPaused(pool, phone) {
  const [rows] = await pool.query(
    'SELECT automation_paused FROM whatsapp_contacts WHERE phone = ? LIMIT 1',
    [phone],
  );
  return Number(rows?.[0]?.automation_paused || 0) === 1;
}

async function pauseConversation(pool, phone) {
  await pool.query(
    'UPDATE whatsapp_contacts SET automation_paused = 1, automation_paused_at = NOW(), updated_at = NOW() WHERE phone = ?',
    [phone],
  );
  // Phase B2.2-variant: a paused conversation must never act on a
  // pending selection afterwards — clear it here so both engine pause
  // paths (pre-send handover + post-send staff check) are covered.
  // Best-effort: the pause itself already landed, and a missing
  // selection table on an old DB must never break the pause.
  try {
    await pendingSelection.clearSelection(pool, phone);
  } catch { /* ignore */ }
}

// Staff takeover: any outbound row for this phone, timestamped AT OR
// AFTER the inbound message, that the automation log does NOT claim as
// its own send. (Automation's own sends are outbound rows too —
// sendWhatsAppMessage records them — so the NOT EXISTS on the log is
// what separates "staff replied" from "we replied".) A manual staff
// reply from the phone itself arrives the same way (history-sync
// fromMe rows are outbound too).
//
// `>=`, not `>`: timestamps are integer epoch seconds on both sides
// (the route floors inbound timestamps; recordOutboundMessage floors
// the outbound one), so a reply landing in the SAME second as the
// inbound shares its timestamp. Strict `>` missed that case: a first
// automated send whose process crashed before its log update (R3
// window W1) left an unclaimed outbound row that the net could not
// see, and recovery sent a duplicate. `>=` treats a same-second
// outbound row as a reply that already happened — staff's or our own
// — and blocks the re-send (safe direction). Residual trade-off: two
// inbounds from the same phone in the same second, where the first
// job's reply also lands in that second, can block the second job's
// reply — a lost inquiry, never a duplicate.
async function hasStaffRepliedSince(pool, phone, inboundTimestamp) {
  const [rows] = await pool.query(
    'SELECT m.id FROM whatsapp_messages m WHERE m.phone = ? AND m.direction = \'outbound\' AND m.message_timestamp >= ? ' +
    'AND NOT EXISTS (SELECT 1 FROM whatsapp_automation_log l WHERE l.outgoing_message_id = m.id) ' +
    'ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1',
    [phone, Number(inboundTimestamp) || 0],
  );
  return Boolean(rows?.length);
}

// Crash-after-send guard (R3 window W2): did a PREVIOUS attempt of this
// exact queue job already send its reply? Decision 'answered' /
// 'clarified' is written ONLY by sendReply's ok:true branch, after
// send() returned ok:true — so a log row with one of those decisions
// for this queue_job_id is proof the customer already got the reply,
// even when the process died after the log update but before
// completeJob ran. (The claimed outbound row is deliberately excluded
// from hasStaffRepliedSince, so without this check the gate would pass
// and recovery would send a SECOND time.)
// Deliberately keyed on the DECISION, not on outgoing_message_id: the
// not_connected branch also writes an outgoing_message_id (the FAILED
// row's id) with decision 'error', and a legitimate retry of that job
// must not be blocked. Returns the row ({ id, decision,
// outgoing_message_id }) or null.
async function findAlreadySentLogRow(pool, jobId) {
  const [rows] = await pool.query(
    "SELECT id, decision, outgoing_message_id FROM whatsapp_automation_log WHERE queue_job_id = ? AND decision IN ('answered', 'clarified') ORDER BY id DESC LIMIT 1",
    [jobId],
  );
  return rows?.[0] || null;
}

// Corrective pass (Correction 2): did THIS job already send a
// selection list? A log row with intent 'selection_list' for this
// job id proves it — the row is written by sendSelectionList's
// sendReply before the send, so it exists even if the process
// crashed between the send and completeJob (the crash window the
// lease recovery reprocesses). A reprocessed job must NOT supersede
// its own list: deleting the row would destroy the only copy before
// sendSelectionList can reuse it with its original expiry. A new
// inquiry is always a different job id, so it never matches here and
// still supersedes. On a log-read failure returns false (supersede
// as today — a fresh list the customer can answer, never a stuck
// row); the multi-failure corner (log write failed AND the job is
// reprocessed) can still refresh the window, and is documented in
// the corrective-pass report.
async function jobAlreadySentSelectionList(pool, jobId) {
  try {
    const [rows] = await pool.query(
      "SELECT id FROM whatsapp_automation_log WHERE queue_job_id = ? AND intent = 'selection_list' LIMIT 1",
      [jobId],
    );
    return (rows?.length || 0) > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Audit log (exactly one row per processed job)
// ---------------------------------------------------------------------------

const LOG_COLUMNS = [
  'shop_id', 'provider_message_id', 'phone', 'incoming_message_id', 'intent',
  'normalized_inquiry', 'matching_method', 'candidate_product_ids',
  'selected_product_id', 'match_decision', 'available_units', 'available_packs',
  'requested_quantity', 'requested_packs', 'pack_size', 'retail_unit_price',
  'retail_pack_price', 'price_source', 'automation_enabled',
  'conversation_paused', 'decision', 'queue_job_id', 'outgoing_message_id',
  'processing_ms', 'error_code', 'error_message',
];

async function insertLogRow(pool, fields) {
  const values = LOG_COLUMNS.map((c) => {
    const v = fields[c];
    if (c === 'candidate_product_ids') return v === undefined || v === null ? null : JSON.stringify(v);
    return v === undefined ? null : v;
  });
  const [res] = await pool.query(
    `INSERT INTO whatsapp_automation_log (${LOG_COLUMNS.join(', ')}) VALUES (${LOG_COLUMNS.map(() => '?').join(', ')})`,
    values,
  );
  return res?.insertId || null;
}

async function updateLogRow(pool, logId, fields) {
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!LOG_COLUMNS.includes(key)) continue;
    sets.push(`${key} = ?`);
    params.push(key === 'candidate_product_ids' && value !== null && value !== undefined ? JSON.stringify(value) : value);
  }
  if (!sets.length) return;
  params.push(logId);
  await pool.query(`UPDATE whatsapp_automation_log SET ${sets.join(', ')} WHERE id = ?`, params);
}

// ---------------------------------------------------------------------------
// Default sender (lazy — only resolved when no sendFn is injected)
// ---------------------------------------------------------------------------

function defaultSendFn(args) {
  const whatsappAgent = require('./whatsappAgent');
  return whatsappAgent.sendWhatsAppMessage(args);
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

// Process one claimed queue job. Returns { ok, decision, ... } and ALWAYS
// leaves the job in a terminal-or-retried state plus exactly one audit-log
// row — except when the DB itself is unavailable, in which case nothing is
// sent and the failure is reported to the caller (the worker parks it).
async function processAutomationJob(pool, job, { sendFn = null, matchFn = null, priceFn = null, priceForQuantityFn = null, stockFn = null } = {}) {
  const startedAt = Date.now();
  const send = sendFn || defaultSendFn;
  // NOTE: automation_enabled / conversation_paused are NOT NULL in the
  // Worker A migration — initialise to 0, never null.
  const base = {
    shop_id: 1,
    provider_message_id: job?.provider_message_id || null,
    phone: job?.phone || null,
    incoming_message_id: job?.message_id || null,
    intent: null,
    normalized_inquiry: null,
    matching_method: null,
    candidate_product_ids: null,
    selected_product_id: null,
    match_decision: null,
    available_units: null,
    available_packs: null,
    requested_quantity: null,
    requested_packs: null,
    pack_size: null,
    retail_unit_price: null,
    retail_pack_price: null,
    price_source: null,
    automation_enabled: 0,
    conversation_paused: 0,
    decision: 'error',
    queue_job_id: job?.id || null,
    outgoing_message_id: null,
    processing_ms: null,
    error_code: null,
    error_message: null,
  };
  const processingMs = () => Date.now() - startedAt;

  // Finalize helper: write the one log row (insert, or update the
  // pre-send 'pending' row when it exists) and settle the job.
  let logId = null;
  // Corrective pass — reservation owner for THIS job (set by the (d0a)
  // selection branch when it reserves the pending selection). finish()
  // is the settlement point for every path that ends WITHOUT dispatch
  // (gate blocks, dispatch_busy, price / engine errors), so it
  // releases the reservation here: the release is conditional (own
  // reservation only, still live), so it is a harmless no-op when the
  // selection was already consumed at dispatch or cleared by pause /
  // takeover / supersede. Paths that DID dispatch consumed already;
  // paths that settle inside sendReply without calling finish()
  // (uncertain / not_connected) consumed at dispatch too. A job that
  // settles must never leave a reservation held by a dead job — the
  // 60 s lease is only the backstop.
  let selectionReservationOwner = null;
  async function finish(decision, extra, settle) {
    if (selectionReservationOwner) {
      try { await pendingSelection.releaseSelection(pool, job.phone, selectionReservationOwner); } catch { /* best-effort; the lease is the backstop */ }
    }
    const fields = { ...base, ...extra, decision, processing_ms: processingMs() };
    try {
      if (logId) await updateLogRow(pool, logId, fields);
      else await insertLogRow(pool, fields);
    } catch (e) {
      console.error('[whatsapp-automation] audit log write failed:', e.message);
    }
    try {
      if (settle === 'complete') await queue.completeJob(pool, job.id);
      else if (settle === 'cancel') await queue.cancelJob(pool, job.id);
      else if (settle && settle.startsWith('fail')) {
        await queue.failJob(pool, job.id, {
          error: fields.error_message || fields.error_code || decision,
          retryable: settle === 'fail-retryable',
        });
      } else if (settle === 'uncertain') await queue.markUncertain(pool, job.id, { error: fields.error_message || fields.error_code });
    } catch (e) {
      console.error('[whatsapp-automation] job settle failed:', e.message);
    }
    return { ok: decision === 'answered' || decision === 'clarified', decision, ...extra };
  }

  try {
    if (!job || !job.provider_message_id || !job.phone) {
      return await finish('error', { error_code: 'bad_job', error_message: 'Queue job is missing provider_message_id or phone.' }, 'fail');
    }

    // (a) Load the inbound message row (by id, else by provider id).
    let inbound = null;
    try {
      if (job.message_id) {
        const [rows] = await pool.query('SELECT * FROM whatsapp_messages WHERE id = ? LIMIT 1', [job.message_id]);
        inbound = rows?.[0] || null;
      }
      if (!inbound) {
        const [rows] = await pool.query(
          'SELECT * FROM whatsapp_messages WHERE provider_message_id = ? LIMIT 1',
          [job.provider_message_id],
        );
        inbound = rows?.[0] || null;
      }
    } catch (e) {
      return await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
    }
    if (!inbound) {
      return await finish('error', { error_code: 'inbound_missing', error_message: 'Inbound message row not found.' }, 'fail');
    }
    base.incoming_message_id = inbound.id;
    const inboundTs = Number(inbound.message_timestamp) || 0;

    // Phase B2.2-RU Phase 4 — privacy-safe unknown-token measurement
    // (spec §§30–35). Runs BEFORE the automation-enabled gate below,
    // so it measures whether automation is on or off, and only for a
    // live inbound 1:1 text (the same eligibility the enqueue site
    // applies — step (c) re-checks it for the reply path). Isolated
    // by construction: recordInboundMeasurement() never throws, reads
    // only the message text + its own setting + the products table,
    // writes only aggregate (token, week) counts, and its return value
    // is ignored — no reply, selection, price or queue outcome can
    // change because of it. Disabled by default: with the setting off
    // it performs ZERO writes.
    if (inbound.direction === 'inbound' && inbound.source === 'live' &&
        !String(inbound.remote_jid || '').endsWith('@g.us') &&
        inbound.message_type === 'text') {
      try {
        await measurement.recordInboundMeasurement(pool, String(inbound.body || ''));
      } catch (e) {
        console.error('[whatsapp-measurement] counting failed (ignored):', e?.message || e);
      }
    }

    // (b) Eligibility, re-checked at process time, read fresh (no caching).
    let enabled;
    try {
      enabled = await isAutomationEnabled(pool);
    } catch (e) {
      return await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
    }
    base.automation_enabled = enabled ? 1 : 0;
    if (!enabled) {
      return await finish('skipped', { error_code: 'automation_disabled' }, 'complete');
    }
    let paused = false;
    try {
      paused = await isConversationPaused(pool, job.phone);
    } catch (e) {
      return await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
    }
    base.conversation_paused = paused ? 1 : 0;
    if (paused) {
      return await finish('skipped', { error_code: 'conversation_paused' }, 'cancel');
    }

    // (c) Skip anything that is not a live inbound text from a 1:1 chat.
    // (The enqueue hook already filters these; this is the process-time
    // re-check, so a job queued before a rule change can never reply.)
    if (inbound.direction !== 'inbound' || inbound.source !== 'live' ||
        String(inbound.remote_jid || '').endsWith('@g.us') ||
        inbound.message_type !== 'text') {
      return await finish('skipped', { error_code: 'not_eligible_message' }, 'complete');
    }

    // PRE-SEND GATE — built here, before matching, so the Phase B1
    // follow-up branch below can send its clarification replies through
    // the same gate (it used to live below the match; moved up, not
    // changed — the gate reads fresh DB state on every call).
    // (g) PRE-SEND SAFETY, re-checked immediately before EVERY send
    // (clarifications and unable-to-check replies included): global flag
    // off, conversation paused, or staff replied since the inbound arrived
    // -> no send; a staff reply also pauses the contact. Then the reply
    // rate limit: at most 10 automated reply attempts per customer per
    // rolling hour, reserved here at the dispatch gate, before send.
    // A denied reserve blocks the send terminally (decision 'skipped',
    // error_code 'rate_limited' — the log `decision` column is a plain
    // VARCHAR(32) with no CHECK constraint, so the existing 'skipped'
    // decision plus the error_code is the encoding; no new decision
    // value is invented). A reserve that THROWS (DB failure) propagates
    // out of the gate: sendReply treats it as presend_check_failed and
    // fails the job closed with no send.
    function makePreSendGate() {
      return async () => {
        // Crash-after-send (R3 window W2) FIRST, before the flag / pause
        // / staff checks and before the rate-limit reserve: a previous
        // attempt of this job already sent the reply (proof: the log row
        // below), so no further send may happen whatever the current
        // flag/pause state is, and no rate attempt may be consumed.
        // The caller settles the job quietly from the returned row.
        const alreadySent = await findAlreadySentLogRow(pool, job.id);
        if (alreadySent) return { block: true, reason: 'already_sent', alreadySent };
        const enabledNow = await isAutomationEnabled(pool);
        base.automation_enabled = enabledNow ? 1 : 0;
        if (!enabledNow) return { block: true, reason: 'automation_disabled' };
        const pausedNow = await isConversationPaused(pool, job.phone);
        base.conversation_paused = pausedNow ? 1 : 0;
        if (pausedNow) return { block: true, reason: 'conversation_paused' };
        const staffReplied = await hasStaffRepliedSince(pool, job.phone, inboundTs);
        if (staffReplied) {
          await pauseConversation(pool, job.phone);
          base.conversation_paused = 1;
          return { block: true, reason: 'handed_over', handover: true };
        }
        const reserve = await limits.reserveReplyAttempt(pool, job.phone, job);
        if (!reserve?.allowed) return { block: true, reason: 'rate_limited' };
        return { block: false };
      };
    }
    const sendOpts = { send, logIdRef: (id) => { logId = id; }, processingMs, finish, preSend: makePreSendGate(), inboundTs };

    // (d) Intent + matching via the dedicated services (injected
    // matchFn/priceFn/stockFn are the test seam for the same services).
    const doMatch = matchFn || dedicatedMatchProduct;
    const doPrice = priceFn || dedicatedGetRetailPrice;
    const doPriceForQuantity = priceForQuantityFn || dedicatedGetRetailPriceForQuantity;
    const doStock = stockFn || dedicatedGetSellableStock;
    const doParse = parseInquiry;

    // Phase B2.2-RU — Roman Urdu first language: normalise the raw
    // inbound text ONCE (closed spelling map + number-word conversion,
    // whatsappRomanUrdu.js) and use the normalised text for EVERY parse
    // decision below — selection number, follow-up, product inquiry,
    // greeting, medical. The raw text stays in the whatsapp_messages
    // row; the audit log's normalized_inquiry records the normalised
    // form the engine acted on. Digits are never touched by the
    // normalisation, so the bare-number selection branch is unaffected.
    const ruText = romanUrdu.normalizeMessage(String(inbound.body || ''));

    // (d0a) Phase B2.2-variant — numbered selection FIRST, before the
    // B1 follow-up branch. A bare digit with a live pending selection
    // is an option pick, never a quantity follow-up: parseFollowUp('2')
    // would swallow it as ambiguous_quantity, and the matcher would
    // search "2" as a product name. resolveSelectionNumber settles the
    // job itself for the expired / invalid-number replies, returns
    // { parsed, match } for a valid selection (the shared flow below
    // then answers about the stored product), or { continue: true }
    // when there is no live selection — the normal pipeline then runs
    // unchanged.
    let parsed;
    let match;
    const selectionNumber = pendingSelection.parseBareOptionNumber(ruText);
    if (selectionNumber !== null) {
      const sel = await resolveSelectionNumber(pool, job, base, selectionNumber, sendOpts, finish);
      if (sel.finished) return sel.finished;
      if (sel.parsed && sel.match) {
        parsed = sel.parsed;
        match = sel.match;
        // Corrective pass: the selection is RESERVED by this job (not
        // consumed yet). The owner is recorded here so finish() can
        // release it on any path that ends without dispatch, and
        // sendReply can consume it at dispatch acceptance.
        if (sel.reservationOwner) {
          selectionReservationOwner = sel.reservationOwner;
          sendOpts.selectionReservation = { owner: sel.reservationOwner };
        }
      }
    }

    if (!match) {
      // (d0) Phase B1 — follow-up FIRST. A recognised follow-up ("One pack
      // price?", "2 packs price?", "1 pack kitne ka hai?") is answered
      // about the contact's context product (resolveFollowUp below) and
      // NEVER reaches the matcher — that is what used to search "one" as
      // a new product. Only when the message is NOT follow-up phrasing
      // does the normal parse + match run. A follow-up with no live
      // context, or an ambiguous quantity, is answered with a
      // clarification inside resolveFollowUp (the job is settled there).
      const followUp = contextService.parseFollowUp(ruText);
      if (followUp) {
        const resolved = await resolveFollowUp(pool, job, base, followUp, sendOpts, finish);
        if (resolved.finished) return resolved.finished;
        parsed = resolved.parsed;
        match = resolved.match;
      } else if (romanUrdu.isGreeting(ruText)) {
        // Phase B2.2-RU — greeting-only message ("Assalam o alaikum"):
        // answer the greeting and ask what the customer needs. Checked
        // here, after the follow-up branch (a greeting is never a
        // follow-up) and before matching, so a greeting can never be
        // searched as a product name — and, because this returns before
        // the match, it never supersedes a pending selection.
        base.intent = 'greeting';
        base.normalized_inquiry = ruText;
        const reply = buildAutomationReply('greeting', {});
        return await sendReply(pool, job, base, reply, 'clarified', sendOpts);
      } else if (romanUrdu.detectMedicalQuestion(ruText)) {
        // Phase B2.2-RU — medical question (dosage / purpose / side
        // effects, closed patterns): safe Roman Urdu handover to staff,
        // never advice, never a product answer. Same placement as the
        // greeting: before matching, so it never supersedes a pending
        // selection and never answers a dosage question with a price.
        base.intent = 'medical_handover';
        base.normalized_inquiry = ruText;
        const reply = buildAutomationReply('medicalHandover', {});
        return await sendReply(pool, job, base, reply, 'clarified', sendOpts);
      } else if (romanUrdu.detectConversationalIntent(ruText)) {
        // Phase B2.2-RU Phase 2 (§§15–22) — conversational intent
        // (thanks, confirmation, negation/correction, farewell, small
        // talk, delivery/payment, human support): answered from the
        // templates by resolveConversationalIntent, before matching,
        // so it can never be searched as a product name and never
        // supersedes a pending selection. A bare digit never reaches
        // here (the (d0a) selection branch runs first), and a
        // follow-up never reaches here (the (d0) branch runs first).
        // resolveConversationalIntent always sends a reply, so this
        // branch always returns.
        const detected = romanUrdu.detectConversationalIntent(ruText);
        const handled = await resolveConversationalIntent(pool, job, base, detected, ruText, sendOpts);
        return handled.finished;
      } else {
        // Phase B2.2-RU Phase 2 — greeting / thanks / acknowledgement
        // words at the edges of a product inquiry ("Assalam o
        // alaikum, mujhe Panadol chahiye", "Shukriya, Panadol
        // chahiye") must never enter product matching as medicine
        // names. Strip exactly the recognised edge discourse tokens
        // (stripEdgeDiscourseTokens — exact positions, edges only,
        // middle tokens untouched) and parse the stripped text. A
        // greeting in front of a follow-up ("Assalam o alaikum, one
        // pack price?") is re-checked as a follow-up on the stripped
        // text, so it still reaches the context product. When nothing
        // was stripped the text is unchanged and this is a no-op.
        const stripped = romanUrdu.stripEdgeDiscourseTokens(ruText);
        const pipelineText = stripped || ruText;
        if (stripped) {
          const followUpAfterStrip = contextService.parseFollowUp(pipelineText);
          if (followUpAfterStrip) {
            const resolvedAfterStrip = await resolveFollowUp(pool, job, base, followUpAfterStrip, sendOpts, finish);
            if (resolvedAfterStrip.finished) return resolvedAfterStrip.finished;
            parsed = resolvedAfterStrip.parsed;
            match = resolvedAfterStrip.match;
          }
        }
        // Phase 2 (spec §6 P-1) — context-aware follow-up: a follow-up
        // that NAMES the context product ("Risek kitne ka hai?" with a
        // live RISEK context) is answered about that product. The plain
        // (d0) follow-up rejects product names by design, so this branch
        // strips the context product's name tokens first
        // (parseFollowUpWithProductName — pure recogniser, exact token
        // match; a different product's name fails the guard and the
        // message falls through to the matcher). It runs AFTER the
        // edge-strip re-check (a greeting in front of the product name
        // is stripped first) and BEFORE parse + match. Guard: a live
        // pending selection skips this branch — answering about one
        // variant while a list is pending would violate R6 (never
        // auto-select a variant not clearly identified); the message
        // falls through to the matcher and the list is re-offered
        // (Phase 1 behaviour). resolveFollowUp re-reads the context
        // itself and prices the context product, so this branch never
        // re-matches a product name.
        if (!match) {
          let ctxRow = null;
          try { ctxRow = await contextService.getContext(pool, job.phone); } catch { ctxRow = null; }
          if (ctxRow && ctxRow.product_name) {
            const namedFollowUp = contextService.parseFollowUpWithProductName(pipelineText, ctxRow.product_name);
            if (namedFollowUp) {
              let liveSelection = null;
              try { liveSelection = await pendingSelection.getSelection(pool, job.phone); } catch { /* best-effort: no selection means no guard */ }
              if (!liveSelection) {
                const resolvedNamed = await resolveFollowUp(pool, job, base, namedFollowUp, sendOpts, finish);
                if (resolvedNamed.finished) return resolvedNamed.finished;
                parsed = resolvedNamed.parsed;
                match = resolvedNamed.match;
              }
            }
          }
        }
        if (!match) {
          parsed = doParse(pipelineText);
          base.intent = deriveIntent(parsed);
          base.normalized_inquiry = parsed?.normalized || String(inbound.body || '').slice(0, 500);

          try {
            // F-1 fix: pass the message normaliser so the matcher can
            // try the whole normalised message as a product name
            // (matchByFullText in whatsappProductMatch.js) — the same
            // function that normalised the message, so query and name
            // can never drift apart. Callers that pass no opts keep
            // exactly the old behaviour.
            match = await doMatch(pool, parsed, { normalizeName: romanUrdu.normalizeMessage });
          } catch (e) {
            // Matching-service failure: fail closed — no reply, no retry.
            return await finish('error', { error_code: 'match_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
          }

          // F-1 fix: a full-text name match means the customer named
          // the product — any quantity parseInquiry extracted is
          // spurious (it came from the name itself); clear it so it
          // never reaches the reply math, the log, or the stored
          // selection quantity (see clearNameQuantity).
          if (match?.method === 'full_text_name' && parsed) {
            parsed = clearNameQuantity(parsed, base);
          }

          // Corrective pass (supersede narrowing, prompt §3): a genuine
          // new inquiry supersedes a pending selection ONLY when it
          // actually identifies (or nearly identifies) a product — any
          // match decision except 'unmatched' (exact_barcode /
          // exact_name / unique_prefix / ambiguous / unsafe_match). An
          // 'unmatched' message is NOT a product inquiry and must never
          // destroy the pending list: "thank you" / "hello" / "hi" /
          // "shukriya" / "ok" all parse to a non-empty productText
          // (those words are not FILLER), so the old pre-match hook —
          // any non-empty productText — deleted the selection for a
          // pleasantry and then answered with the no-context
          // clarification. Follow-ups never reach here, so they never
          // supersede. Same-job reprocessing skips the supersede: this
          // job already sent this list (a selection_list log row exists
          // for it), so deleting the row here would destroy the only
          // copy before sendSelectionList can reuse it (Correction 2 —
          // the fresh-window-on-reprocessing bug).
          if (match && match.decision && match.decision !== 'unmatched') {
            try {
              if (!(await jobAlreadySentSelectionList(pool, job.id))) {
                await pendingSelection.supersedeSelection(pool, job.phone);
              }
            } catch { /* best-effort */ }
          }
        }
      }
    }
    // Phase B2.2-strength — strength-only reply to a pending list
    // ("2/500mg"): the matcher returned 'unmatched' for that text,
    // but the strength may uniquely identify one pending candidate.
    // resolveStrengthSelection settles the job itself for the
    // expired-selection reply, returns { parsed, match } for a
    // unique strength match (the shared flow below then answers
    // about the stored product), or { continue: true } when the
    // strength matches none / more than one pending candidate — the
    // list survives and the unmatched reply is sent as before.
    // Only an unmatched message reaches here, so a message that
    // named a product can never be hijacked by this branch.
    if (match?.decision === 'unmatched' && parsed) {
      const strengthSel = await resolveStrengthSelection(pool, job, base, parsed, sendOpts, finish);
      if (strengthSel.finished) return strengthSel.finished;
      if (strengthSel.parsed && strengthSel.match) {
        parsed = strengthSel.parsed;
        match = strengthSel.match;
        // Corrective pass: the selection is RESERVED by this job (not
        // consumed yet). The owner is recorded here so finish() can
        // release it on any path that ends without dispatch, and
        // sendReply can consume it at dispatch acceptance.
        if (strengthSel.reservationOwner) {
          selectionReservationOwner = strengthSel.reservationOwner;
          sendOpts.selectionReservation = { owner: strengthSel.reservationOwner };
        }
      }
    }
    // The query echoed in clarification replies is the MATCHED query
    // (e.g. 'brufen 400'), never the whole incoming message — the raw
    // productText can still hold trailing filler words in Roman Urdu
    // phrasing. Fall back to productText only when the matcher returned
    // no matched query (unmatched).
    const queryText = match?.matchedQuery || parsed?.productText || parsed?.normalized || base.normalized_inquiry;
    base.matching_method = match?.method || null;
    base.match_decision = match?.decision || null;
    base.candidate_product_ids = (match?.candidates || []).map((c) => Number(c.id)).filter((n) => n > 0);
    const selected = match?.selectedId
      ? (match?.candidates || []).find((c) => Number(c.id) === Number(match.selectedId)) || null
      : null;
    base.selected_product_id = selected ? Number(selected.id) : null;

    // Ambiguous / unsafe / unmatched: clarification reply, no product
    // selected. 'unsafe_match' means look-alikes exist but none matches
    // the requested strength/form — list them so the customer can pick.
    // Phase B2.2-variant: ambiguous / unsafe now sends a NUMBERED list
    // the customer answers with a digit (sendSelectionList persists the
    // selection first, then sends); unmatched keeps today's reply.
    if (!selected) {
      if (match?.decision === 'ambiguous' || match?.decision === 'unsafe_match') {
        return await sendSelectionList(pool, job, base, match, queryText, parsed, sendOpts);
      }
      const reply = buildAutomationReply('unmatched', { query: queryText });
      return await sendReply(pool, job, base, reply, 'clarified', sendOpts);
    }

    const product = selected;
    // Phase B1: establish (or replace) the follow-up context after an
    // unambiguous match. Ambiguous / unsafe / unmatched never reach here
    // (no selected product), so context is only ever set for a clearly
    // identified product — the R6 rule is preserved. A follow-up use
    // refreshes the window via touchContext in resolveFollowUp instead,
    // so setContext here is for NEW identifications only (method !==
    // 'context'). Best-effort: a store failure must never lose the
    // customer's reply.
    if (match?.method !== 'context') {
      // Phase B1: establish (or replace) the follow-up context after an
      // unambiguous match. Ambiguous / unsafe / unmatched never reach
      // here (no selected product), so context is only ever set for a
      // clearly identified product — the R6 rule is preserved. A
      // follow-up use refreshes the window via touchContext in
      // resolveFollowUp instead, so setContext here is for NEW
      // identifications only (method !== 'context').
      //
      // NOT awaited on purpose: the store is best-effort (a store
      // failure must never lose the customer's reply), and awaiting
      // it adds a tick to the answered path that flips the dispatch
      // race in whatsapp-automation-pass2 5d — the concurrent
      // ambiguous job then reaches the dispatch lock first and the
      // winner sends a clarification instead of the answer. (The
      // lock itself still allows exactly one send; only the race
      // winner changes.) The write itself is not delayed: the SQLite
      // shim executes the upsert synchronously at the call, and on
      // MySQL it lands while the reply path below still has many
      // awaits to run, long before the job settles. Failures are
      // logged via .catch, never thrown.
      contextService.setContext(pool, job.phone, product).catch((e) => {
        console.error('[whatsapp-automation] context store failed:', e?.message || e);
      });
    }
    // Pack size is validated strictly (whatsappUnits): an invalid pack_size
    // throws and is never silently defaulted to 1. When it is invalid we
    // still answer from verified UNITS only — no pack claim is ever made.
    let packSize = null;
    let packSizeValid = true;
    try {
      packSize = units.validatePackSize(product.pack_size);
    } catch {
      packSizeValid = false;
    }
    base.pack_size = packSizeValid ? packSize : null;

    // Quantity math (whole units in the log — the Worker A columns are
    // INTEGER): "5 packs" of pack_size 200 = 1000 units. A strip request
    // ("5 strips") has NO known size in the catalogue, so it is never
    // converted to units or packs — the reply answers general availability.
    const isStripRequest = /^(strips?|strip|patta|pattay)$/i.test(String(parsed?.unitWord || ''));
    let requestedUnits = null;
    let requestedPacks = null;
    if (parsed?.quantity !== null && parsed?.quantity !== undefined && parsed?.unit && !isStripRequest) {
      try {
        if (parsed.unit === 'pack' && packSizeValid) {
          requestedUnits = units.packsToUnits(parsed.quantity, packSize);
          requestedPacks = Math.round(Number(parsed.quantity));
        } else if (packSizeValid) {
          requestedUnits = Math.round(Number(parsed.quantity));
          requestedPacks = units.unitsToPacks(requestedUnits, packSize);
        } else {
          requestedUnits = Math.round(Number(parsed.quantity));
          requestedPacks = null;
        }
      } catch {
        requestedUnits = null;
        requestedPacks = null;
      }
      base.requested_quantity = requestedUnits;
      base.requested_packs = requestedPacks;
    }

    // (e) Verification: stock first (failure -> unable-to-check, no stock
    // quoted, never products.quantity), then price (failure/missing ->
    // availability still reported, price "on request", never wholesale).
    let stock;
    try {
      const stockMap = await doStock(pool, [Number(product.id)]);
      stock = stockMap?.get ? stockMap.get(Number(product.id)) : stockMap?.[Number(product.id)];
    } catch (e) {
      const reply = buildAutomationReply('unableToCheck', {});
      return await sendReply(pool, job, base, reply, 'error', {
        ...sendOpts,
        extra: { error_code: 'stock_error', error_message: String(e?.message || e).slice(0, 500) },
      });
    }
    if (!stock) {
      const reply = buildAutomationReply('unableToCheck', {});
      return await sendReply(pool, job, base, reply, 'error', {
        ...sendOpts,
        extra: { error_code: 'stock_error', error_message: 'Stock lookup returned no row for the selected product.' },
      });
    }
    const availableUnits = Number(stock.available_units) || 0;
    const availablePacks = packSizeValid
      ? (Number(stock.available_packs ?? Math.floor(availableUnits / packSize)) || 0)
      : null;
    base.available_units = availableUnits;
    base.available_packs = availablePacks;

    let price = null;
    try {
      price = await doPrice(pool, product);
    } catch (e) {
      // Pricing-SERVICE failure: fail closed — no reply at all. This is
      // different from a missing/invalid price VALUE (null prices), which
      // still answers "price on request" below. Never fall back to
      // wholesale, never send an availability reply on an unverified
      // pricing dependency.
      return await finish('error', { error_code: 'price_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
    }
    const unitPrice = validPrice(price?.unit_price);
    // packPrice is recorded in the audit log below but NEVER quoted: the
    // retail POS never charges the stored pack price (see the header).
    // A product is quotable only when a UNIT price is verified — a pack
    // price alone cannot be turned into a charge without deriving a unit
    // price, and the POS derivation is path-dependent (see the pricing
    // header), so pack-only means "price on request".
    const packPrice = validPrice(price?.pack_price);
    const hasPrice = unitPrice !== null;
    base.retail_unit_price = unitPrice !== null ? r2(unitPrice) : null;
    base.retail_pack_price = packPrice !== null ? r2(packPrice) : null;
    base.price_source = price?.source || null;

    // (f) Build the reply from templates only, with verified values.
    // No price is ever derived. Every quantity total comes from the FEFO
    // breakdown (see below) — the POS-equivalent line total, never
    // requestedPacks x stored pack price.
    let reply;
    if (availableUnits <= 0) {
      reply = buildAutomationReply('outOfStock', { name: displayName(product.name) });
    } else if (!packSizeValid) {
      // Pack size invalid: unit price only (a pack price without a valid
      // pack size would be meaningless); no pack claim is ever made.
      const unitOnly = pricePhrase(unitPrice);
      reply = buildAutomationReply('availableUnitsOnly', {
        name: displayName(product.name), units: availableUnits, priceText: unitOnly,
      });
    } else if (!hasPrice) {
      reply = requestedUnits !== null
        ? buildAutomationReply('priceOnRequestQty', { name: displayName(product.name), reqPacks: requestedPacks, reqUnits: requestedUnits, packs: availablePacks, units: availableUnits })
        : buildAutomationReply('priceOnRequest', { name: displayName(product.name), packs: availablePacks, units: availableUnits });
    } else if (requestedUnits !== null && availableUnits < requestedUnits) {
      // (Final gate, Item 2) PARTIAL: price the AVAILABLE quantity the
      // way the POS would charge it — per-batch FEFO breakdown (+ the
      // unbatched segment) for exactly the available units. The reply
      // states how many were asked for vs how many exist, quotes the
      // breakdown for the available units ONLY (per-batch phrase + total),
      // and never implies the whole available quantity costs the first
      // batch's price. If the available quantity cannot be priced
      // reliably (an unpriced segment, or coverage moved between the
      // stock read and this read), fail closed to "price on request"
      // (option (b): staff confirmation) instead of quoting a price the
      // till would not charge.
      let availBreakdown = null;
      try {
        availBreakdown = await doPriceForQuantity(pool, product, availableUnits);
      } catch (e) {
        return await finish('error', { error_code: 'price_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
      }
      if (availBreakdown?.fully_covered && availBreakdown.total !== null) {
        const priced = availBreakdown.breakdown.filter((s) => Number.isFinite(Number(s.unit_price)));
        const distinct = new Set(priced.map((s) => Number(s.unit_price)));
        let priceText;
        if (distinct.size > 1) {
          priceText = splitPricePhrase(availBreakdown.breakdown);
          base.price_source = 'fefo_split';
        } else {
          priceText = pricePhrase(priced[0]?.unit_price ?? unitPrice);
        }
        const reqText = parsed.unit === 'pack'
          ? `${fmtNum(requestedPacks)} pack (${fmtNum(requestedUnits)} units)`
          : `${fmtNum(requestedUnits)} units`;
        reply = buildAutomationReply('partial', {
          name: displayName(product.name), reqText,
          packs: availablePacks, units: availableUnits,
          priceText, total: availBreakdown.total,
        });
      } else {
        reply = buildAutomationReply('priceOnRequestQty', { name: displayName(product.name), reqPacks: requestedPacks, reqUnits: requestedUnits, packs: availablePacks, units: availableUnits });
      }
    } else if (requestedUnits !== null) {
      // (Final gate, Item 1) POS-EQUIVALENT TOTAL: the total ALWAYS comes
      // from the FEFO breakdown (live batches + unbatched stock, each
      // segment at its unit price, per-segment r2 — mirroring the POS
      // per-line math). The stored pack price plays no part: a pack
      // request is priced as packs x pack_size units through the
      // breakdown, so Panadol 5 packs on a DB whose unit price is 3.81
      // totals Rs 3,810.00, not 5 x Rs 762.92. The breakdown is used for
      // EVERY quantity request now, not only multi-price splits — a
      // single-batch / single-price / unbatched request has one segment
      // and its total is units x that unit price. A throw from the
      // per-batch pricing dependency fails closed like any pricing-service
      // failure. When the breakdown does not fully cover the request or
      // its total is null (a segment has no valid unit price), the
      // POS-equivalent total cannot be established reliably — fail closed
      // to "price on request" rather than quoting a single-price total
      // that would silently price unpriced units at the first batch's
      // price. price_source stays the getRetailPrice source, except a
      // multi-price split, which is marked 'fefo_split' (the full split
      // reply text lives in the outbound whatsapp_messages row linked by
      // outgoing_message_id).
      let breakdown = null;
      try {
        breakdown = await doPriceForQuantity(pool, product, requestedUnits);
      } catch (e) {
        return await finish('error', { error_code: 'price_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
      }
      if (!breakdown?.fully_covered || breakdown.total === null) {
        reply = buildAutomationReply('priceOnRequestQty', { name: displayName(product.name), reqPacks: requestedPacks, reqUnits: requestedUnits, packs: availablePacks, units: availableUnits });
      } else {
        const priced = breakdown.breakdown.filter((s) => Number.isFinite(Number(s.unit_price)));
        const distinct = new Set(priced.map((s) => Number(s.unit_price)));
        let priceText;
        if (distinct.size > 1) {
          priceText = splitPricePhrase(breakdown.breakdown);
          base.price_source = 'fefo_split';
        } else {
          priceText = pricePhrase(priced[0]?.unit_price ?? unitPrice);
        }
        const total = breakdown.total;
        const totalFor = parsed.unit === 'pack'
          ? `${fmtNum(requestedPacks)} pack`
          : `${fmtNum(requestedUnits)} units`;
        const reqText = parsed.unit === 'pack'
          ? `${fmtNum(requestedPacks)} pack (${fmtNum(requestedUnits)} units)`
          : `${fmtNum(requestedUnits)} units`;
        reply = buildAutomationReply('availableQty', {
          name: displayName(product.name), reqText,
          packs: availablePacks, units: availableUnits,
          priceText, total, totalFor,
        });
      }
    } else {
      reply = buildAutomationReply('available', {
        name: displayName(product.name), packs: availablePacks, units: availableUnits,
        priceText: pricePhrase(unitPrice),
      });
    }

    return await sendReply(pool, job, base, reply, 'answered', {
      ...sendOpts,
      extra: { error_code: base.error_code, error_message: base.error_message },
    });
  } catch (e) {
    // Unexpected engine error: never send, park the job as failed.
    console.error('[whatsapp-automation] processAutomationJob failed:', e?.message || e);
    return await finish('error', { error_code: 'engine_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
  }
}

// Phase B2.2-RU Phase 2 — resolve a recognised conversational intent
// (whatsappRomanUrduIntents.detectConversationalIntent). ALWAYS
// returns { finished } — every intent sends its Roman Urdu reply
// through the same pre-send gate as every other reply, and no intent
// ever touches product matching, pricing or stock. Negation is the
// only context-dependent one (spec §19):
//   (1) a live pending selection is RE-SHOWN — the stored row is
//       never touched here, so the fixed expiry cannot move, and
//       nothing is ever inferred or selected from the negation
//       ("Nahi, doosri wali" does NOT mean option 2); an expired
//       selection gets the existing expiry reply; a 'reserved' row
//       (another job's live selection) is left exactly alone and the
//       generic replies below apply, which never touch the row;
//   (2) "Nahi chahiye, shukriya" with no list closes politely via
//       the thanks reply and never pushes the product;
//   (3) a rejected identified product (B1 context live — "Ye nahi
//       chahiye") asks for the correct name/strength and clears the
//       context, so a later follow-up cannot answer about the
//       rejected product;
//   (4) no list, no product, no thanks: a polite acknowledgement
//       that asks what is needed.
// Confirmation, thanks, farewell and small talk leave a pending
// selection and the B1 context exactly as they were — an
// acknowledgement is never a selection and never replaces context.
async function resolveConversationalIntent(pool, job, base, detected, ruText, sendOpts) {
  base.normalized_inquiry = ruText;
  const sendIt = (intent, kind, data) => {
    base.intent = intent;
    return sendReply(pool, job, base, buildAutomationReply(kind, data || {}), 'clarified', sendOpts);
  };
  switch (detected?.intent) {
    case 'thanks':
      return { finished: await sendIt('thanks', 'thanks') };
    case 'farewell':
      return { finished: await sendIt('farewell', 'farewell') };
    case 'small_talk':
      return { finished: await sendIt('small_talk', 'smallTalk') };
    case 'confirmation':
      return { finished: await sendIt('confirmation', 'confirmation') };
    case 'delivery':
      return { finished: await sendIt('delivery', 'deliveryPaymentHandover') };
    case 'payment':
      return { finished: await sendIt('payment', 'deliveryPaymentHandover') };
    case 'human_support':
      return { finished: await sendIt('human_support', 'staffHandover') };
    case 'negation': {
      let sel = null;
      try {
        sel = await pendingSelection.getSelection(pool, job.phone);
      } catch {
        sel = null;
      }
      if (sel && sel.status === 'expired') {
        return { finished: await sendIt('selection_expired', 'selectionExpired') };
      }
      if (sel && sel.status === 'pending') {
        base.intent = 'negation';
        const listText = selectionListText(
          sel.matched_query || sel.inquiry,
          sel.display_lines,
          sel.total_candidates || sel.product_ids.length,
        );
        const reply = buildAutomationReply('negationReshowList', {}) + '\n\n' + listText;
        return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
      }
      if (detected.thanks) {
        return { finished: await sendIt('thanks', 'thanks') };
      }
      let ctx = null;
      try {
        ctx = await contextService.getContext(pool, job.phone);
      } catch {
        ctx = null;
      }
      if (ctx) {
        try {
          await contextService.clearContext(pool, job.phone);
        } catch { /* best-effort; the reply is the correction ask either way */ }
        return { finished: await sendIt('negation', 'correctionAskProduct') };
      }
      return { finished: await sendIt('negation', 'negationNoContext') };
    }
    default:
      // Defence in depth: an intent label the switch does not know is
      // never guessed at — the unmatched clarification is the safe
      // reply, and the pending selection survives (this branch runs
      // before matching, so the supersede hook never sees it).
      return { finished: await sendIt('unknown', 'unmatched', { query: ruText }) };
  }
}

// Phase B2.2-variant — resolve a bare option number against the
// contact's pending selection. Returns { finished } when the job was
// settled inside here (expired reply, invalid-number re-show, or the
// selected product no longer exists), { parsed, match,
// reservationOwner } for the caller to continue the normal answer
// flow with the stored product (same stock / FEFO pricing / templates
// as a fresh identification — no duplicated pricing logic, no drift),
// or { continue: true } when there is no live selection — the normal
// pipeline then runs unchanged for the bare number (today's
// ambiguous-quantity clarification). Corrective pass: a valid number
// RESERVES the selection (it is not consumed here) — the caller
// records the owner so the reservation is released on any path that
// ends without dispatch and consumed at dispatch acceptance.
// The synthetic `parsed` carries the ORIGINAL inquiry's quantity in
// the same shape parseInquiry produces, so the shared flow prices N
// packs exactly as it would a fresh "N packs of <product>" inquiry.
async function resolveSelectionNumber(pool, job, base, optionNumber, sendOpts, finish) {
  let sel = null;
  try {
    sel = await pendingSelection.getSelection(pool, job.phone);
  } catch {
    // Store unreadable: fall through to the normal pipeline — the
    // bare number is then today's ambiguous-quantity clarification.
    // Never fail the job for a store it can live without.
    return { continue: true };
  }
  if (!sel) return { continue: true };
  if (sel.status === 'expired') {
    base.intent = 'selection_expired';
    base.matching_method = 'selection';
    base.match_decision = 'selection';
    const reply = buildAutomationReply('selectionExpired', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  if (sel.status !== 'pending') return { continue: true };
  const count = sel.product_ids.length;
  if (!Number.isInteger(optionNumber) || optionNumber < 1 || optionNumber > count) {
    // Invalid number: re-show the SAME stored list. The row is never
    // touched here, so the FIXED expiry cannot move (override B).
    base.intent = 'selection_invalid';
    base.matching_method = 'selection';
    base.match_decision = 'selection';
    const reply = buildAutomationReply('selectionInvalid', {
      query: sel.matched_query || sel.inquiry,
      lines: sel.display_lines,
      total: sel.total_candidates || count,
    });
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  // Valid number: atomically RESERVE the selection (corrective pass,
  // refines override A). Only the reserve whose conditional UPDATE
  // affects 1 row proceeds; the loser falls through to the normal
  // pipeline (safe direction — a clarification, never a wrong
  // selection). The row is NOT deleted here: the pre-send gate runs
  // next, and a rate-limit / pause rejection must be able to release
  // the reservation back to pending instead of losing a valid
  // selection. The reservation is consumed at the dispatch-acceptance
  // boundary (sendReply, after the gate and the dispatch lock), so
  // once the answer is dispatched there is NO retained state that
  // can hijack the customer's next reply. The reservation owner is
  // this queue job's id.
  const reservationOwner = String(job.id);
  let reserved = null;
  try {
    reserved = await pendingSelection.reserveSelection(pool, job.phone, reservationOwner);
  } catch {
    reserved = null;
  }
  if (!reserved) return { continue: true };
  const productId = sel.product_ids[optionNumber - 1];
  let productRow = null;
  try {
    const [rows] = await pool.query(
      'SELECT id, name, product_code, barcode, formulation, pack_size, unit_sale_price, pack_sale_price, quantity ' +
      'FROM products WHERE id = ? LIMIT 1',
      [Number(productId)],
    );
    productRow = rows?.[0] || null;
  } catch (e) {
    return { finished: await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail') };
  }
  if (!productRow) {
    // The selected product was deleted between list and selection:
    // CONSUME the reservation (never release it — the selection can
    // never resolve, so there must be no stuck row for a later bare
    // number to re-pick), then ask the customer to name the product
    // again — never answer about a product that is gone. If the
    // consume itself fails, the 60 s reservation lease is the
    // backstop: the row is released on the next read and the same
    // useful reply is sent again, never a wrong answer.
    try { await pendingSelection.consumeSelection(pool, job.phone, reservationOwner); } catch { /* best-effort; the row is spent either way */ }
    base.intent = 'selection_invalid';
    base.matching_method = 'selection';
    base.match_decision = 'selection';
    const reply = buildAutomationReply('followupNoContext', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  const product = {
    id: Number(productRow.id),
    name: productRow.name,
    formulation: productRow.formulation ?? null,
    pack_size: productRow.pack_size !== null && productRow.pack_size !== undefined ? Number(productRow.pack_size) : null,
    unit_sale_price: productRow.unit_sale_price !== null && productRow.unit_sale_price !== undefined ? Number(productRow.unit_sale_price) : null,
    pack_sale_price: productRow.pack_sale_price !== null && productRow.pack_sale_price !== undefined ? Number(productRow.pack_sale_price) : null,
    quantity: productRow.quantity !== null && productRow.quantity !== undefined ? Number(productRow.quantity) : null,
  };
  base.intent = 'selection_resolved';
  base.normalized_inquiry = sel.inquiry;
  base.matching_method = 'selection';
  base.match_decision = 'selection';
  base.candidate_product_ids = [...sel.product_ids];
  base.selected_product_id = product.id;
  const parsed = {
    normalized: sel.inquiry,
    barcode: null,
    quantity: sel.requested_quantity ?? null,
    unit: sel.requested_unit ?? null,
    unitWord: sel.requested_unit_word ?? null,
    strengthTokens: [],
    formTokens: [],
    productText: sel.matched_query || '',
  };
  const match = {
    decision: 'selection', method: 'selection',
    candidates: [product], selectedId: product.id,
    matchedQuery: sel.matched_query || product.name,
  };
  return { parsed, match, reservationOwner };
}

// Phase B2.2-strength — a strength-only reply ("2/500mg") to a pending
// list. The matcher found no product by that text (unmatched — no
// catalogue name starts with a strength token), but the strength may
// uniquely identify one pending candidate. Resolve it exactly like a
// digit selection: reserve atomically (corrective pass), consume at
// the dispatch-acceptance boundary (sendReply), same pricing /
// context / log. Returns { parsed, match, reservationOwner } for a
// unique strength match, { finished } for the expired-selection
// reply, or { continue: true } when there is no live selection, no
// strength token, or the strength matches none / more than one
// pending candidate — the list survives and the caller sends the
// unmatched reply as before. Never guesses.
//
// Why this only ever runs on an UNMATCHED message: a message that
// named a product was already resolved by the matcher (Fix 1
// strength narrowing) or superseded the list before this point, so a
// strength reply to a list about a DIFFERENT product can never
// hijack it — "Brufen 400mg" while a Novidat list is pending matches
// Brufen, never reaches here, and supersedes. A strength token is
// matched on its CANONICAL form (matcher's canonicalStrengthToken),
// so "2/500mg" matches the catalogue's "2mg/500mg", while "500mg"
// matches both Getformin variants and therefore matches neither.
async function resolveStrengthSelection(pool, job, base, parsed, sendOpts, finish) {
  const strengthTokens = Array.isArray(parsed?.strengthTokens) ? [...new Set(parsed.strengthTokens)] : [];
  if (!strengthTokens.length) return { continue: true };
  let sel = null;
  try {
    sel = await pendingSelection.getSelection(pool, job.phone);
  } catch {
    // Store unreadable: fall through to the normal pipeline — the
    // strength reply is then today's unmatched clarification.
    // Never fail the job for a store it can live without.
    return { continue: true };
  }
  if (!sel) return { continue: true };
  if (sel.status === 'expired') {
    base.intent = 'selection_expired';
    base.matching_method = 'selection';
    base.match_decision = 'selection';
    const reply = buildAutomationReply('selectionExpired', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  if (sel.status !== 'pending') return { continue: true };
  // Re-fetch the pending candidates by stored ID (same columns as
  // resolveSelectionNumber) and match the inquiry's strength tokens
  // against the strengths written in their catalogue names. A
  // candidate matches only when EVERY inquiry strength token has a
  // canonical equal among the candidate's name strengths.
  let rows = [];
  try {
    const placeholders = sel.product_ids.map(() => '?').join(',');
    if (!placeholders) return { continue: true };
    [rows] = await pool.query(
      'SELECT id, name, product_code, barcode, formulation, pack_size, unit_sale_price, pack_sale_price, quantity ' +
      `FROM products WHERE id IN (${placeholders})`,
      sel.product_ids.map((n) => Number(n)),
    );
  } catch (e) {
    return { finished: await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail') };
  }
  const matches = (rows || []).filter((r) => {
    const nameStrengths = strengthTokensInText(r.name);
    return strengthTokens.every((t) =>
      nameStrengths.some((n) => canonicalStrengthToken(n) === canonicalStrengthToken(t)));
  });
  // Zero or several matches: fall through unchanged — the list
  // survives, the customer gets the unmatched reply, and a later
  // digit still resolves. A product deleted between list and reply
  // simply is not among the fetched rows, so it can never match.
  if (matches.length !== 1) return { continue: true };
  const productRow = matches[0];
  // Valid strength: atomically RESERVE the selection (corrective
  // pass, same as the digit path). Only the reserve whose
  // conditional UPDATE affects 1 row proceeds; the loser falls
  // through to the normal pipeline. The row is NOT deleted here:
  // the pre-send gate runs next, and a rate-limit / pause rejection
  // must be able to release the reservation back to pending. The
  // reservation is consumed at the dispatch-acceptance boundary
  // (sendReply), so once the answer is dispatched there is NO
  // retained state that can hijack the customer's next reply.
  const reservationOwner = String(job.id);
  let reserved = null;
  try {
    reserved = await pendingSelection.reserveSelection(pool, job.phone, reservationOwner);
  } catch {
    reserved = null;
  }
  if (!reserved) return { continue: true };
  const product = {
    id: Number(productRow.id),
    name: productRow.name,
    formulation: productRow.formulation ?? null,
    pack_size: productRow.pack_size !== null && productRow.pack_size !== undefined ? Number(productRow.pack_size) : null,
    unit_sale_price: productRow.unit_sale_price !== null && productRow.unit_sale_price !== undefined ? Number(productRow.unit_sale_price) : null,
    pack_sale_price: productRow.pack_sale_price !== null && productRow.pack_sale_price !== undefined ? Number(productRow.pack_sale_price) : null,
    quantity: productRow.quantity !== null && productRow.quantity !== undefined ? Number(productRow.quantity) : null,
  };
  base.intent = 'selection_resolved';
  base.normalized_inquiry = sel.inquiry;
  base.matching_method = 'selection';
  base.match_decision = 'selection';
  base.candidate_product_ids = [...sel.product_ids];
  base.selected_product_id = product.id;
  // The synthetic parsed carries the FRESH message's quantity when
  // it has one ("2/500mg 2 packs" asks for 2 packs of the 2/500mg
  // variant), else the stored requested quantity from the original
  // inquiry — the same rule the digit path applies to its stored
  // quantity. The strength itself is never a quantity: "2/500mg"
  // parses to quantity null, so nothing here can turn the "2" in
  // the strength into 2 units.
  const strengthParsed = {
    normalized: parsed.normalized,
    barcode: null,
    quantity: parsed.quantity ?? sel.requested_quantity ?? null,
    unit: parsed.unit ?? sel.requested_unit ?? null,
    unitWord: parsed.unitWord ?? sel.requested_unit_word ?? null,
    strengthTokens,
    formTokens: Array.isArray(parsed.formTokens) ? [...parsed.formTokens] : [],
    productText: sel.matched_query || '',
  };
  const match = {
    decision: 'selection', method: 'selection',
    candidates: [product], selectedId: product.id,
    matchedQuery: sel.matched_query || product.name,
  };
  return { parsed: strengthParsed, match, reservationOwner };
}

// Phase B2.2-variant — send the numbered selection list for an
// ambiguous / unsafe match. The selection row is persisted BEFORE
// the list is sent (prompt §10): a list the system cannot map back
// to exact stored IDs is never sent — on a store failure the reply
// falls back to today's plain clarification. Corrective pass
// (Correction 2): reprocessing the SAME list reuses the stored row
// (findReusableSelection) instead of upserting a fresh window, so a
// crash / lease recovery never extends the 15-minute expiry; an
// expired stored row is never revived (plain clarification instead).
// After the send, the outcome decides the row's fate: confirmed
// success keeps it pending (with the list message correlation
// recorded best-effort); uncertain delivery keeps the bounded pending
// state (never blindly retried); a definitive failure or a pre-send
// gate block cancels it, because no list reached the customer (or the
// conversation was handed over).
async function sendSelectionList(pool, job, base, match, queryText, parsed, sendOpts) {
  const candidates = match?.candidates || [];
  const shown = candidates.slice(0, pendingSelection.SELECTION_MAX_OPTIONS);
  const lines = shown.map((c, i) => formatSelectionLine(c, i + 1));
  const total = candidates.length;
  const listText = buildAutomationReply('selectionList', { query: queryText, lines, total });
  const selectionData = {
    productIds: shown.map((c) => Number(c.id)),
    displayLines: lines,
    inquiry: parsed?.normalized || queryText,
    matchedQuery: match?.matchedQuery || null,
    requestedQuantity: parsed?.quantity ?? null,
    requestedUnit: parsed?.unit ?? null,
    requestedUnitWord: parsed?.unitWord ?? null,
    totalCandidates: total,
  };
  // Corrective pass (Correction 2): reprocessing the SAME list
  // REUSES the stored row — original listed_at / expires_at, exact
  // product IDs and lines — instead of upserting a fresh 15-minute
  // window. Only a genuinely different list creates a fresh window.
  // An expired stored row (or one reserved by another job's live
  // selection) is never revived: fall back to the plain clarification.
  let stored = false;
  try {
    const reuse = await pendingSelection.findReusableSelection(pool, job.phone, selectionData);
    if (reuse?.action === 'reuse') {
      stored = true;
    } else if (reuse?.action === 'none') {
      const reply = buildAutomationReply('ambiguous', {
        query: queryText,
        names: candidates.slice(0, 5).map((c) => c.name),
      });
      return await sendReply(pool, job, base, reply, 'clarified', sendOpts);
    } else {
      await pendingSelection.createSelection(pool, job.phone, selectionData);
      stored = true;
    }
  } catch (e) {
    console.error('[whatsapp-automation] selection store failed:', e?.message || e);
  }
  if (!stored) {
    const reply = buildAutomationReply('ambiguous', {
      query: queryText,
      names: candidates.slice(0, 5).map((c) => c.name),
    });
    return await sendReply(pool, job, base, reply, 'clarified', sendOpts);
  }
  base.intent = 'selection_list';
  // The list send must never consume a selection reservation: strip
  // it from the opts this send uses. A reservation is only ever held
  // on the selection-answer path, which never lists — this is defence
  // in depth, not a live path.
  const { selectionReservation, ...listSendOpts } = sendOpts;
  const result = await sendReply(pool, job, base, listText, 'clarified', listSendOpts);
  if (result?.ok === true) {
    try { await pendingSelection.setListMessageId(pool, job.phone, result.outgoing_message_id); } catch { /* best-effort */ }
  } else if (result?.decision === 'uncertain') {
    // Ambiguous delivery: the message may have gone out — keep the
    // bounded pending state (fixed 15-min expiry) so a customer who
    // actually received the list can still select. Never re-send.
  } else {
    // Definitive failure or gate block: no list was delivered (or the
    // conversation was handed over) — cancel the pending question so
    // no stale selection survives. A retried job re-derives the list.
    try { await pendingSelection.clearSelection(pool, job.phone); } catch { /* best-effort */ }
  }
  return result;
}

// Phase B1 — resolve a recognised follow-up against the contact's
// context. Returns { finished } when the job was settled inside here
// (a clarification reply — no context, expired context, ambiguous
// quantity, or a stored product that no longer exists), or
// { parsed, match } for the caller to continue the normal answer flow
// with the context product (same stock / FEFO pricing / templates as a
// fresh identification — no duplicated pricing logic, no drift).
// The synthetic `parsed` carries the follow-up quantity in the same
// shape parseInquiry produces, so the shared flow prices N packs
// exactly as it would a fresh "N packs of <product>" inquiry.
// F-1 fix (2026-12-10): when the matcher identifies a product by its
// full name, any quantity parseInquiry extracted is spurious — it came
// from the name itself ("DO ONE TAB" parses as quantity 1 of unit
// "tab") — and must not reach the reply math, the log, or the stored
// selection quantity. The customer asked for no quantity; the plain
// availability reply is the correct one. The intent is the product
// inquiry the name states (the parse's productText is empty here
// because the quantity ate the name, so re-deriving from the cleared
// parse would say 'unknown').
function clearNameQuantity(parsed, base) {
  if (!parsed) return parsed;
  if (base) base.intent = 'product_inquiry';
  return { ...parsed, quantity: null, unit: null, unitWord: null };
}

async function resolveFollowUp(pool, job, base, followUp, sendOpts, finish) {
  base.normalized_inquiry = followUp.normalized;
  // F-1 fix (2026-12-10): a message that IS a product name can be
  // misread by the follow-up grammar as a follow-up about the context
  // product — "DO ONE TAB" normalises to "do 1 tab", which
  // parseFollowUp reads as a unit-price request, and "DO ONE TAB 2
  // packs" as an ambiguous quantity — so the message would be
  // clarified (or answered about the WRONG product) and never reach
  // the matcher. Before answering any follow-up, check whether the
  // whole message exactly equals a catalogue name (same
  // trailing-token drop as the matcher). Exact only: a bare form
  // word ("cap", "1 tab") never exactly equals a product name, so a
  // genuine follow-up is unaffected, and the check is a direct
  // catalogue read — it never calls the injected matcher seam.
  // A product name wins over the follow-up reading. A failed lookup
  // falls through to the follow-up path, which surfaces DB errors
  // itself where they matter.
  let nameMatch = null;
  try {
    nameMatch = await matchExactProductName(pool, followUp.normalized, romanUrdu.normalizeMessage);
  } catch {
    nameMatch = null;
  }
  if (nameMatch) {
    const nameParsed = clearNameQuantity(parseInquiry(followUp.normalized), base);
    return { parsed: nameParsed, match: nameMatch };
  }
  if (followUp.kind === 'ambiguous_quantity') {
    base.intent = 'follow_up_ambiguous';
    const reply = buildAutomationReply('followupClarifyQuantity', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  base.intent = followUp.kind === 'pack_price' ? 'follow_up_pack_price'
    : followUp.kind === 'unit_price' ? 'follow_up_unit_price' : 'follow_up_availability';
  let ctx = null;
  try {
    ctx = await contextService.getContext(pool, job.phone);
  } catch {
    ctx = null;
  }
  if (!ctx) {
    const reply = buildAutomationReply('followupNoContext', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  let productRow = null;
  try {
    const [rows] = await pool.query(
      'SELECT id, name, product_code, barcode, formulation, pack_size, unit_sale_price, pack_sale_price, quantity ' +
      'FROM products WHERE id = ? LIMIT 1',
      [Number(ctx.product_id)],
    );
    productRow = rows?.[0] || null;
  } catch (e) {
    return { finished: await finish('error', { error_code: 'db_unavailable', error_message: String(e?.message || e).slice(0, 500) }, 'fail') };
  }
  if (!productRow) {
    // Stored product no longer valid: drop the stale context and ask
    // the customer to name the product again — never answer about a
    // product that is gone, never fall through to re-matching the
    // follow-up words as a product name.
    try {
      await contextService.clearContext(pool, job.phone);
    } catch { /* best-effort */ }
    const reply = buildAutomationReply('followupNoContext', {});
    return { finished: await sendReply(pool, job, base, reply, 'clarified', sendOpts) };
  }
  const product = {
    id: Number(productRow.id),
    name: productRow.name,
    formulation: productRow.formulation ?? null,
    pack_size: productRow.pack_size !== null && productRow.pack_size !== undefined ? Number(productRow.pack_size) : null,
    unit_sale_price: productRow.unit_sale_price !== null && productRow.unit_sale_price !== undefined ? Number(productRow.unit_sale_price) : null,
    pack_sale_price: productRow.pack_sale_price !== null && productRow.pack_sale_price !== undefined ? Number(productRow.pack_sale_price) : null,
    quantity: productRow.quantity !== null && productRow.quantity !== undefined ? Number(productRow.quantity) : null,
  };
  try {
    await contextService.touchContext(pool, job.phone);
  } catch { /* best-effort window refresh */ }
  const parsed = followUp.kind === 'pack_price'
    ? { normalized: followUp.normalized, barcode: null, quantity: followUp.packs, unit: 'pack', unitWord: 'packs', strengthTokens: [], formTokens: [], productText: '' }
    : { normalized: followUp.normalized, barcode: null, quantity: null, unit: null, unitWord: null, strengthTokens: [], formTokens: [], productText: '' };
  const match = {
    decision: 'context', method: 'context',
    candidates: [product], selectedId: product.id,
    matchedQuery: product.name,
  };
  return { parsed, match };
}

// Shared send path: pre-send safety, log-first, then send, then settle by
// the verified send contract (see the header comment).
// - ok:true -> log answered/clarified + complete.
// - ok:false + status 'not_connected' -> DEFINITIVE: log error + fail with
//   one retry (attempts < 2) then terminally failed.
// - ok:false otherwise, or a throw -> AMBIGUOUS: log 'uncertain' + mark
//   job 'uncertain'. No retry, no second send, ever.
// - selectionReservation set -> the reserved selection is CONSUMED at
//   the dispatch-acceptance boundary (gate passed, lock held, just
//   before send()); a consume that affects 0 rows aborts the send
//   (the selection is gone). Gate / lock rejections release the
//   reservation via finish(), never here.
async function sendReply(pool, job, base, reply, successDecision, { send, logIdRef, processingMs, finish, extra = {}, preSend = null, inboundTs = 0, selectionReservation = null }) {
  // (g) Pre-send safety.
  if (preSend) {
    let gate;
    try {
      gate = await preSend();
    } catch (e) {
      return await finish('error', { ...extra, error_code: 'presend_check_failed', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
    }
    if (gate?.block) {
      if (gate.reason === 'already_sent' && gate.alreadySent) {
        // The reply went out on a previous attempt; the crash happened
        // after the log update but before completeJob (R3 window W2).
        // Settle quietly: reuse the ORIGINAL log row (logIdRef, so
        // finish() UPDATEs it instead of inserting a second row), keep
        // its decision, complete the job. No send, no pause, no rate
        // attempt, no new log row.
        if (logIdRef) logIdRef(gate.alreadySent.id);
        return await finish(gate.alreadySent.decision, { ...extra, outgoing_message_id: gate.alreadySent.outgoing_message_id ?? null }, 'complete');
      }
      if (gate.handover) {
        return await finish('handed_over', { ...extra, error_code: 'staff_takeover' }, 'cancel');
      }
      return await finish('skipped', { ...extra, error_code: gate.reason || 'presend_blocked' }, gate.reason === 'conversation_paused' ? 'cancel' : 'complete');
    }
  }

  // Dispatch lock (item 5d): held ONLY across the send() call, so two
  // workers can never dispatch to the same conversation concurrently.
  // A job that cannot acquire the lock NEVER sends: it gets exactly one
  // bounded retry (failJob retryable, error_code 'dispatch_busy'), so
  // the inquiry gets one delayed chance, never a concurrent duplicate
  // and never a silent drop. The log `decision` column is a plain
  // VARCHAR(32) with no CHECK constraint, so 'error' + error_code
  // 'dispatch_busy' is the encoding (no new decision value invented).
  // What the gate does NOT guarantee: once send() has been invoked the
  // message may already be out — a staff reply arriving DURING an
  // in-flight send cannot recall it (see the post-send check below).
  let lock = null;
  try {
    lock = await limits.acquireDispatchLock(pool, job.phone);
  } catch (e) {
    return await finish('error', { ...extra, error_code: 'dispatch_lock_error', error_message: String(e?.message || e).slice(0, 500) }, 'fail');
  }
  if (!lock?.acquired) {
    return await finish('error', { ...extra, error_code: 'dispatch_busy', error_message: 'Another automated reply is being dispatched for this conversation.' }, 'fail-retryable');
  }

  // (h) Record the send attempt FIRST (decision 'pending'), then send.
  const pendingFields = { ...base, ...extra, decision: 'pending', processing_ms: processingMs() };
  let logId = null;
  try {
    logId = await insertLogRow(pool, pendingFields);
  } catch (e) {
    console.error('[whatsapp-automation] audit log write failed:', e.message);
  }
  if (logIdRef) logIdRef(logId);

  // Corrective pass — DISPATCH-ACCEPTANCE BOUNDARY: when this send
  // answers a reserved selection, the selection is CONSUMED here —
  // after the pre-send gate passed and the dispatch lock is held,
  // immediately before send(). Consuming before send (not after a
  // successful send) is what makes the override-A guarantee hold in
  // every crash window: if the process dies after send but before
  // completeJob, the reprocessing sees the already-sent log row and
  // never re-sends, and there is no row left for a later bare number
  // to re-pick. If the consume affects 0 rows the selection vanished
  // between reserve and dispatch (pause / takeover / supersede
  // cleared it, or it expired): never send an answer about a
  // selection that is no longer live. A consume that THROWS (DB
  // failure) fails the job closed instead — the reservation is
  // released by finish(), so the customer can re-send the number.
  if (selectionReservation) {
    let consumed = false;
    let consumeErr = null;
    try {
      consumed = await pendingSelection.consumeSelection(pool, job.phone, selectionReservation.owner);
    } catch (e) {
      consumeErr = e;
    }
    if (consumeErr) {
      return await finish('error', { ...extra, error_code: 'selection_consume_error', error_message: String(consumeErr?.message || consumeErr).slice(0, 500) }, 'fail');
    }
    if (!consumed) {
      return await finish('skipped', { ...extra, error_code: 'selection_consumed' }, 'complete');
    }
  }

  let result = null;
  let sendError = null;
  try {
    result = await send({ phone: job.phone, message: reply });
  } catch (e) {
    sendError = e;
  } finally {
    // Release in a finally block after send settles, even when send
    // threw — and only OUR token (releaseDispatchLock deletes WHERE
    // phone = ? AND token = ?, so a stale lock re-acquired by another
    // worker mid-send is never released by us).
    try { await limits.releaseDispatchLock(pool, job.phone, lock.token); } catch { /* best-effort; a stale lock expires in 120 s */ }
  }
  if (sendError) {
    // Thrown send error: ambiguous — the message may have gone out.
    const fields = { ...extra, error_code: 'send_ambiguous', error_message: String(sendError?.message || sendError).slice(0, 500) };
    if (logId) {
      try { await updateLogRow(pool, logId, { ...base, ...fields, decision: 'uncertain', processing_ms: processingMs() }); } catch { /* log already failed once */ }
    } else {
      try { await insertLogRow(pool, { ...base, ...fields, decision: 'uncertain', processing_ms: processingMs() }); } catch { /* ignore */ }
    }
    try { await queue.markUncertain(pool, job.id, { error: fields.error_message }); } catch { /* ignore */ }
    return { ok: false, decision: 'uncertain', error: fields.error_message };
  }

  const recordedId = result?.recorded_message_id || null;
  if (result?.ok === true) {
    // Crash window (R3): if the process dies after this log update but
    // before completeJob below, stale-lease recovery reprocesses the
    // job — and the claimed outbound row is excluded from
    // hasStaffRepliedSince by design, so that net cannot stop the
    // re-send. The pre-send gate's already-sent check
    // (findAlreadySentLogRow) closes it: it sees this 'answered' /
    // 'clarified' row for the job and completes without sending.
    if (logId) {
      try { await updateLogRow(pool, logId, { ...base, ...extra, decision: successDecision, outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
    } else {
      try { await insertLogRow(pool, { ...base, ...extra, decision: successDecision, outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
    }
    // Post-send staff check (item 5 boundary): a staff reply that
    // landed DURING the send cannot recall the message — it may already
    // be out, and this send still counts exactly once — but the
    // conversation must end paused so NO further automated reply follows
    // it. Best-effort: a failure here never un-sends or fails the job.
    try {
      if (inboundTs && await hasStaffRepliedSince(pool, job.phone, inboundTs)) {
        await pauseConversation(pool, job.phone);
      }
    } catch { /* ignore */ }
    try { await queue.completeJob(pool, job.id); } catch { /* ignore */ }
    return { ok: true, decision: successDecision, outgoing_message_id: recordedId, reply };
  }

  // ok:false — definitive only when status is 'not_connected' (no channel
  // existed, dispatch was impossible). Anything else is ambiguous.
  if (result?.status === 'not_connected') {
    const fields = { ...extra, error_code: 'send_not_connected', error_message: String(result?.message || 'not_connected').slice(0, 500) };
    if (logId) {
      try { await updateLogRow(pool, logId, { ...base, ...fields, decision: 'error', outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
    } else {
      try { await insertLogRow(pool, { ...base, ...fields, decision: 'error', outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
    }
    try { await queue.failJob(pool, job.id, { error: fields.error_message, retryable: true }); } catch { /* ignore */ }
    return { ok: false, decision: 'error', error: fields.error_message, retryable: true };
  }

  const fields = { ...extra, error_code: 'send_ambiguous', error_message: String(result?.message || `send failed (${result?.status || 'unknown'})`).slice(0, 500) };
  if (logId) {
    try { await updateLogRow(pool, logId, { ...base, ...fields, decision: 'uncertain', outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
  } else {
    try { await insertLogRow(pool, { ...base, ...fields, decision: 'uncertain', outgoing_message_id: recordedId, processing_ms: processingMs() }); } catch { /* ignore */ }
  }
  try { await queue.markUncertain(pool, job.id, { error: fields.error_message }); } catch { /* ignore */ }
  return { ok: false, decision: 'uncertain', error: fields.error_message };
}

module.exports = {
  TEMPLATES,
  buildAutomationReply,
  pricePhrase,
  parseInquiry,
  deriveIntent,
  matchProduct: dedicatedMatchProduct,
  getRetailPrice: dedicatedGetRetailPrice,
  getSellableStock: dedicatedGetSellableStock,
  isAutomationEnabled,
  isConversationPaused,
  pauseConversation,
  hasStaffRepliedSince,
  processAutomationJob,
  insertLogRow,
  updateLogRow,
  // Phase B1 follow-up context (re-exported so tests and the route layer
  // use the same service instance the engine uses).
  conversationContext: contextService,
  parseFollowUp: contextService.parseFollowUp,
  // Phase B2.2-variant numbered selection (same re-export discipline).
  pendingSelection,
  parseBareOptionNumber: pendingSelection.parseBareOptionNumber,
  formatSelectionLine,
  selectionListText,
  // Phase B2.2-RU Roman Urdu language layer (same re-export discipline).
  romanUrdu,
  detectConversationalIntent: romanUrdu.detectConversationalIntent,
  stripEdgeDiscourseTokens: romanUrdu.stripEdgeDiscourseTokens,
};
