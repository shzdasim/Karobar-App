'use strict';
// Prescription-photo reading for the WhatsApp AI bot (Malik,
// 2026-12-25): customer sends a prescription photo, the bot reads
// the medicines with the existing local PP-OCR engine (no paid API),
// matches them against Karobar products, and replies with product
// cards. It NEVER invents a medicine, price or instruction: any
// uncertain/unreadable line, ambiguous variant, controlled/narcotic
// medicine, dosage instruction, or patient/doctor ambiguity goes to
// the pharmacist/human, and those medicines are not quoted or
// ordered until the pharmacist approves the draft. The bot never
// gives medical/dosage advice, never says a prescription is valid,
// and never confirms dispensing.
//
// Matching is deliberately stricter than customer product inquiry:
// a line becomes a quotable card only when OCR confidence is high
// AND the product match is exact (brand token essentially exact,
// strength/form in the line agree with the product). Fuzzy
// "close enough" matches become clarification/pharmacist lines.
const botProduct = require('./whatsappBotProduct');
const productMatch = require('./whatsappProductMatch');

const OCR_CONF_HIGH = 0.85; // line may be quoted (with exact match)
const OCR_CONF_READABLE = 0.6; // below this: unreadable -> human
const BRAND_SIM_HIGH = 0.9;

// Lines that are prescription furniture, never medicines.
const HEADER_PATTERNS = [
  /\b(clinic|hospital|medical\s+cent(er|re)|pharmacy|dispensary|doctor|dr\.?|mbbs|fcps|md\b|consultant|specialist|surgeon|physician)\b/i,
  /\b(patient|name|age|sex|gender|date|reg\.?\s*no|mr\s*no|opd|ward|bed|address|phone|mobile|tel|timing|appointment)\b/i,
  /\b(rx|prescription|advice|diagnosis|complaints?|history|examination|investigation|follow\s*up|review\s+after)\b/i,
  /^(sillanwali|sargodha|lahore|karachi|islamabad|punjab|pakistan)\b/i,
  /^[\d\s\-+/.:()]+$/, // pure numbers/dates/phones
  /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/, // ISO date
  /\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/, // date
  /\b0?3\d{2}[- ]?\d{7}\b/, // mobile number
];
const DOSAGE_PATTERNS = [
  /\b[012]\s*\+\s*[012]\s*\+\s*[012]\b/, // 1+0+1
  /\b(od|bd|tds|qid|hs|sos|stat|prn|om|on)\b/i,
  /\b(once|twice|thrice|daily|morning|evening|night|before\s+meals?|after\s+meals?|with\s+food|empty\s+stomach|subah|shaam|raat|khane\s+(se\s+)?(pehle|baad))\b/i,
  /\b\d+\s*(tab|tablet|cap|capsule|ml|tsf|tsp|spoon)s?\s+(daily|per\s+day|rozana)\b/i,
  /\b\d+\s*(tsf|tsp|teaspoons?|tablespoons?|spoons?)\b/i,
];
const DURATION_RE = /\b(?:for|x|×)\s*(\d{1,3})\s*(days?|din|weeks?|hafte?|months?|mahine?)\b/i;
const QTY_PATTERNS = [
  /\bqty\.?\s*[:#]?\s*(\d{1,4})\b/i,
  /\bquantity\s*[:#]?\s*(\d{1,4})\b/i,
  /[x×]\s*(\d{1,4})\s*(tab|tablet|tabs|cap|capsule|caps|pack|packs|bottle|strip)?s?\b/i,
  /\b(\d{1,4})\s*(tablets?|tabs?|capsules?|caps?|packs?|bottles?|strips?)\b/i,
  /#\s*(\d{1,4})\b/,
];
const FORM_RE = /\b(tab|tabs|tablet|tablets|cap|caps|capsule|capsules|syrup|syp|suspension|drops?|cream|ointment|gel|injection|inj|vial|ampoule|sachet|powder|spray|inhaler|solution|lotion)\b/i;
const STRENGTH_RE = /\b\d+(?:\.\d+)?\s*(mg|ml|gm|g|mcg|iu|%)\b/i;

function cleanOcrText(text) {
  return String(text || '')
    .replace(/[|_~^`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Merge OCR boxes into visual rows: boxes whose vertical centres
// are close belong to one printed line (name left, qty right).
function groupOcrRows(ocrLines) {
  const lines = (ocrLines || [])
    .map((l) => ({
      text: cleanOcrText(l.text),
      conf: Number(l.conf ?? l.confidence ?? 0),
      x: Number(l.x || 0), y: Number(l.y || 0),
      x1: Number(l.x1 || 0), y1: Number(l.y1 || 0),
    }))
    .filter((l) => l.text);
  const hasBoxes = lines.some((l) => l.y1 > l.y);
  if (!hasBoxes) return lines.map((l) => ({ ...l }));
  const sorted = [...lines].sort((a, b) => (a.y + a.y1) / 2 - (b.y + b.y1) / 2
    || a.x - b.x);
  const rows = [];
  for (const l of sorted) {
    const cy = (l.y + l.y1) / 2;
    const h = Math.max(8, l.y1 - l.y);
    const row = rows.find((r) => Math.abs(r.cy - cy) <= Math.max(h, r.h) * 0.6);
    if (row) {
      row.parts.push(l);
      row.cy = (row.cy * (row.parts.length - 1) + cy) / row.parts.length;
      row.h = Math.max(row.h, h);
    } else {
      rows.push({ cy, h, parts: [l] });
    }
  }
  return rows.map((r) => {
    const parts = r.parts.sort((a, b) => a.x - b.x);
    return {
      text: parts.map((p) => p.text).join(' '),
      // Weakest box decides: one garbled word poisons the line.
      conf: Math.min(...parts.map((p) => p.conf)),
      x: Math.min(...parts.map((p) => p.x)),
      y: Math.min(...parts.map((p) => p.y)),
    };
  }).sort((a, b) => a.y - b.y || a.x - b.x);
}

function isHeaderLine(text) {
  const t = cleanOcrText(text);
  if (!t) return true;
  if (HEADER_PATTERNS.some((re) => re.test(t))) {
    // A header word inside an otherwise medicine-shaped line
    // ("Panadol 500mg Tab") is not furniture.
    return !(STRENGTH_RE.test(t) && FORM_RE.test(t));
  }
  return false;
}

function parseMedicineLine(text) {
  const raw = cleanOcrText(text);
  const dosage = DOSAGE_PATTERNS.some((re) => re.test(raw));
  const dur = raw.match(DURATION_RE);
  const duration = dur ? `${dur[1]} ${dur[2].toLowerCase()}` : null;
  let quantity = null;
  let quantityUnit = null;
  for (const re of QTY_PATTERNS) {
    const m = raw.match(re);
    if (m) {
      quantity = Number(m[1]);
      quantityUnit = /pack/i.test(m[0]) ? 'pack' : 'unit';
      break;
    }
  }
  // Strip instruction/quantity furniture to get the product query.
  let query = raw
    .replace(/^\s*(rx|tab\.?|cap\.?|syp\.?|inj\.?|no\.?|\d{1,2}[.)])\s+/i, '')
    .replace(DURATION_RE, ' ')
    .replace(/\b[012]\s*\+\s*[012]\s*\+\s*[012]\b/g, ' ')
    .replace(/\b(od|bd|tds|qid|hs|sos|stat|prn)\b/gi, ' ')
    .replace(/\b(qty|quantity)\s*[:#]?\s*\d{1,4}\b/gi, ' ')
    .replace(/[x×]\s*\d{1,4}\s*(tab|tablet|tabs|cap|capsule|caps|pack|packs|bottle|strip)?s?\b/gi, ' ')
    .replace(/#\s*\d{1,4}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[-–—:,]+$/g, '')
    .trim();
  return { raw, query, quantity, quantityUnit, duration, dosage };
}

function looksLikeMedicineAttempt(text) {
  const t = cleanOcrText(text);
  if (!/[a-zA-Z]{3,}/.test(t)) return false;
  if (STRENGTH_RE.test(t) || FORM_RE.test(t)) return true;
  // Capitalised brand-like word(s) with a number: "Brufen 400".
  return /^[A-Z][a-zA-Z]{2,}/.test(t) && /\d/.test(t);
}

// Strict check: selected product must agree with every strength and
// form printed on the line, and the brand token must be near-exact.
function strictMatchOk(query, row, method, score) {
  const qTokens = botProduct.meaningfulTokens(query)
    .filter((t) => /^[a-z]{3,}$/.test(t));
  const nameTokens = productMatch.normalizeInquiry(row.name || '')
    .split(' ').filter(Boolean);
  const brand = qTokens[0];
  if (brand) {
    const sim = Math.max(...nameTokens.map(
      (nt) => botProduct.tokenSimilarity(brand, nt)), 0);
    if (sim < BRAND_SIM_HIGH) return { ok: false, reason: 'brand_not_exact' };
  }
  if (method === 'fuzzy' && !(score >= 0.95)) {
    return { ok: false, reason: 'fuzzy_match' };
  }
  const strengths = (productMatch.strengthTokensInText
    ? productMatch.strengthTokensInText(productMatch.normalizeInquiry(query))
    : []).map((s) => productMatch.canonicalStrengthToken(s));
  if (strengths.length) {
    const nameStrengths = (productMatch.strengthTokensInText
      ? productMatch.strengthTokensInText(productMatch.normalizeInquiry(row.name || ''))
      : []).map((s) => productMatch.canonicalStrengthToken(s));
    if (!strengths.every((s) => nameStrengths.includes(s))) {
      return { ok: false, reason: 'strength_mismatch' };
    }
  }
  return { ok: true };
}

// Analyse OCR lines against the catalogue. Returns per-line results
// plus the facts shape the card builder / draft UI already use.
async function analyzePrescription(pool, {
  ocrLines = [], settings, moneyFn, offerText = null,
} = {}) {
  const rows = groupOcrRows(ocrLines);
  const lines = [];
  const products = [];
  let pending = null;
  const reasons = [];

  for (const row of rows) {
    const parsed = parseMedicineLine(row.text);
    const line = {
      raw_text: row.text,
      ocr_confidence: Math.round(row.conf * 1000) / 1000,
      query: parsed.query,
      quantity: parsed.quantity,
      quantity_unit: parsed.quantityUnit,
      duration: parsed.duration,
      dosage_instruction: parsed.dosage || Boolean(parsed.duration),
      status: 'ignored',
      product_id: null,
      product_name: null,
      candidates: [],
      reason: null,
    };
    if (isHeaderLine(row.text)) {
      line.status = 'header';
      lines.push(line);
      continue;
    }
    if (parsed.dosage && !looksLikeMedicineAttempt(parsed.query)) {
      // Standalone instruction line ("1+0+1 after meals"): belongs
      // to the previous medicine; pharmacist must check it.
      line.status = 'instruction';
      line.reason = 'dosage_instruction';
      if (!reasons.includes('dosage_instruction')) reasons.push('dosage_instruction');
      lines.push(line);
      continue;
    }
    if (!looksLikeMedicineAttempt(parsed.query)
      && botProduct.meaningfulTokens(parsed.query).length < 1) {
      line.status = 'header';
      lines.push(line);
      continue;
    }
    if (row.conf < OCR_CONF_READABLE) {
      line.status = 'unreadable';
      line.reason = 'low_ocr_confidence';
      if (!reasons.includes('unreadable_line')) reasons.push('unreadable_line');
      lines.push(line);
      continue;
    }
    const m = await botProduct.matchSegment(pool, parsed.query);
    if (m.status === 'selected') {
      const strict = strictMatchOk(parsed.query, m.row, m.method, m.score);
      if (!strict.ok || row.conf < OCR_CONF_HIGH) {
        // Plausible but not proven: pharmacist/clarification line,
        // never a quoted card on the bot's own authority.
        line.status = 'uncertain';
        line.reason = !strict.ok ? strict.reason : 'ocr_confidence_below_high';
        line.candidates = [{
          product_id: Number(m.row.id),
          product_name: String(m.row.name || '').trim(),
          display_name: botProduct.candidateDisplay(m.row),
          pack_size: Math.max(1, Number(m.row.pack_size) || 1),
          controlled: botProduct.isControlled(m.row),
          image: m.row.image || null,
        }];
        if (!reasons.includes('uncertain_line')) reasons.push('uncertain_line');
        lines.push(line);
        continue;
      }
      const fact = await botProduct.productFact(pool, m.row, settings, moneyFn, {});
      fact.status = fact.controlled ? 'controlled' : 'selected';
      fact.query = parsed.query;
      fact.prescription_line = lines.length;
      if (parsed.quantity) {
        fact.prescription_quantity = parsed.quantity;
        fact.prescription_quantity_unit = parsed.quantityUnit;
      }
      products.push(fact);
      line.product_id = Number(m.row.id);
      line.product_name = fact.product_name;
      if (fact.controlled) {
        line.status = 'controlled';
        line.reason = 'controlled_medicine';
        if (!reasons.includes('controlled_medicine')) reasons.push('controlled_medicine');
      } else {
        line.status = 'matched';
        if (!fact.price_text && !reasons.includes('price_missing')) {
          reasons.push('price_missing');
        }
      }
      if (line.dosage_instruction
        && !reasons.includes('dosage_instruction')) {
        reasons.push('dosage_instruction');
      }
      lines.push(line);
      continue;
    }
    if (m.status === 'ambiguous' || m.status === 'unsafe') {
      const cands = [];
      for (const r of m.candidates) {
        const cand = {
          product_id: Number(r.id),
          product_name: String(r.name || '').trim(),
          display_name: botProduct.candidateDisplay(r),
          pack_size: Math.max(1, Number(r.pack_size) || 1),
          controlled: botProduct.isControlled(r),
          image: r.image || null,
        };
        if (!cand.controlled) {
          const cf = await botProduct.productFact(pool, r, settings, moneyFn, {});
          cand.availability = cf.availability || null;
          cand.unit_price = cf.unit_price ?? null;
          cand.price_text = cf.price_text || null;
          cand.alternatives = cf.alternatives || [];
        }
        cands.push(cand);
      }
      line.status = 'ambiguous';
      line.reason = m.status === 'unsafe' ? 'strength_or_form_unsafe' : 'multiple_variants';
      line.candidates = cands;
      if (cands.some((c) => c.controlled)
        && !reasons.includes('controlled_medicine')) {
        reasons.push('controlled_medicine');
      }
      if (!reasons.includes('ambiguous_line')) reasons.push('ambiguous_line');
      products.push({
        status: m.status, query: parsed.query, candidates: cands,
        prescription_line: lines.length,
      });
      if (!pending) {
        pending = {
          query: parsed.query,
          candidates: cands.filter((c) => !c.controlled),
          requested: null,
          unsafe: m.status === 'unsafe',
          purpose: 'product',
        };
        if (!pending.candidates.length) pending = null;
      }
      lines.push(line);
      continue;
    }
    // Unmatched: a medicine we cannot prove. Never invent a match.
    if (looksLikeMedicineAttempt(parsed.query)) {
      line.status = 'unknown';
      line.reason = 'medicine_not_in_catalogue';
      if (!reasons.includes('unknown_medicine')) reasons.push('unknown_medicine');
      products.push({
        status: 'unmatched', query: parsed.query,
        prescription_line: lines.length,
      });
    } else {
      line.status = 'uncertain';
      line.reason = 'line_not_understood';
      if (!reasons.includes('uncertain_line')) reasons.push('uncertain_line');
    }
    lines.push(line);
  }

  const medicineLines = lines.filter(
    (l) => !['header', 'ignored'].includes(l.status));
  const matched = lines.filter((l) => l.status === 'matched');
  const selected = products.filter((p) => p.status === 'selected');
  if (!medicineLines.length && !reasons.includes('no_medicine_read')) {
    reasons.push('no_medicine_read');
  }
  const needsHuman = reasons.length > 0;
  const facts = {
    protected_names: [],
    products,
    queries: medicineLines.map((l) => l.query),
    pending_candidates: pending,
    clarification: Boolean(pending),
    partial: needsHuman,
    complete: !needsHuman && selected.length > 0
      && selected.every((p) => p.complete),
    controlled: lines.some((l) => l.status === 'controlled'
      || (l.candidates || []).some((c) => c.controlled)),
    last_product_ids: selected.map((p) => p.product_id),
    last_alternative_ids: selected
      .flatMap((p) => (p.alternatives || []).map((a) => a.product_id)),
    prescription: {
      lines,
      medicine_line_count: medicineLines.length,
      matched_count: matched.length,
      needs_human: needsHuman,
      reasons,
      all_high_confidence: !needsHuman && matched.length > 0
        && matched.length === medicineLines.length,
    },
  };
  for (const p of products) {
    if (p.product_name && p.status === 'selected') {
      facts.protected_names.push(p.product_name);
    }
    for (const c of p.candidates || []) {
      if (!c.controlled) facts.protected_names.push(c.display_name);
    }
  }
  if (offerText && selected.some((p) => p.availability === 'Available')) {
    facts.offer_text = offerText;
  }
  return facts;
}

const T = {
  en: {
    ack: 'Thank you, we received your prescription photo. Our pharmacist/team will check it and reply here shortly. Please do not start or change any medicine on the basis of this message.',
    ackChecking: 'Thank you, we received your prescription photo. Our pharmacist is checking it carefully and will reply here shortly.',
    intro: 'These are the medicines we could read clearly on your prescription:',
    line: (name, availability, price) => `${name} — ${availability}${price ? `. Price: ${price}` : ''}`,
    pharmacistConfirm: 'Our pharmacist will confirm everything with you before anything is prepared. Nothing is confirmed or reserved yet.',
    tap: 'Tap a card to see details or send an order request. Our team will confirm before preparing anything.',
    unclear: 'Some part of the prescription was not clear to our system, so our pharmacist will check the photo personally and reply here. We will not guess any medicine.',
  },
  ur: {
    ack: 'شکریہ، آپ کے نسخے کی تصویر مل گئی ہے۔ ہمارے فارماسسٹ/ٹیم اسے چیک کر کے جلد یہیں جواب دیں گے۔ براہ کرم اس پیغام کی بنیاد پر کوئی دوائی شروع یا تبدیل نہ کریں۔',
    ackChecking: 'شکریہ، آپ کے نسخے کی تصویر مل گئی ہے۔ ہمارے فارماسسٹ اسے غور سے چیک کر رہے ہیں اور جلد یہیں جواب دیں گے۔',
    intro: 'یہ وہ دوائیاں ہیں جو آپ کے نسخے پر واضح پڑھی جا سکیں:',
    line: (name, availability, price) => `${name} — ${availability === 'Available' ? 'دستیاب ہے (Available)' : 'دستیاب نہیں ہے (Not Available)'}${price ? `۔ قیمت: ${price}` : ''}`,
    pharmacistConfirm: 'کچھ بھی تیار کرنے سے پہلے ہمارے فارماسسٹ آپ سے ہر چیز کی تصدیق کریں گے۔ ابھی کچھ بھی کنفرم یا ریزرو نہیں ہے۔',
    tap: 'تفصیل دیکھنے یا آرڈر درخواست بھیجنے کے لیے کارڈ پر ٹیپ کریں۔ کچھ بھی تیار کرنے سے پہلے ہماری ٹیم تصدیق کرے گی۔',
    unclear: 'نسخے کا کچھ حصہ ہمارے سسٹم کو واضح نہیں ہوا، اس لیے ہمارے فارماسسٹ تصویر خود چیک کر کے یہیں جواب دیں گے۔ ہم کسی دوائی کا اندازہ نہیں لگائیں گے۔',
  },
  roman_ur: {
    ack: 'Shukriya, aap ki prescription ki photo mil gayi hai. Hamari pharmacist/team isay check kar ke jald yahin jawab degi. Barah-e-karam is message ki bunyad par koi dawa shuru ya change na karein.',
    ackChecking: 'Shukriya, aap ki prescription ki photo mil gayi hai. Hamaray pharmacist isay ghaur se check kar rahe hain aur jald yahin jawab denge.',
    intro: 'Yeh woh dawaiyan hain jo aap ki prescription par wazeh parhi ja sakein:',
    line: (name, availability, price) => `${name} — ${availability}${price ? `. Price: ${price}` : ''}`,
    pharmacistConfirm: 'Kuch bhi tayyar karne se pehle hamaray pharmacist aap se har cheez confirm karenge. Abhi kuch bhi confirm ya reserve nahi hai.',
    tap: 'Details dekhne ya order request bhejne ke liye card par tap karein. Kuch bhi tayyar karne se pehle hamari team confirm karegi.',
    unclear: 'Prescription ka kuch hissa hamaray system ko wazeh nahi hua, is liye hamaray pharmacist photo khud check kar ke yahin jawab denge. Hum kisi dawa ka andaza nahi lagayenge.',
  },
};

// Customer wording. When a human must check, the customer gets the
// acknowledgement only — no medicine names/prices are quoted until
// the pharmacist approves the draft (approval sends cards + list).
function prescriptionReply(facts, language = 'en', { pharmacistApproved = false } = {}) {
  const t = T[language] || T.en;
  const rx = facts.prescription || {};
  const selected = (facts.products || []).filter((p) => p.status === 'selected');
  if (rx.needs_human && !pharmacistApproved) {
    return rx.reasons?.includes('no_medicine_read') ? t.unclear : t.ackChecking;
  }
  if (!selected.length) return t.unclear;
  const lines = [t.intro];
  selected.forEach((p, i) => {
    lines.push(`${i + 1}. ${t.line(p.product_name, p.availability, p.price_text)}`);
  });
  if (facts.offer_text) lines.push(`App offer: ${facts.offer_text}`);
  lines.push(t.tap);
  lines.push(t.pharmacistConfirm);
  return lines.join('\n');
}

function acknowledgement(language = 'en') {
  return (T[language] || T.en).ack;
}

module.exports = {
  OCR_CONF_HIGH, OCR_CONF_READABLE,
  groupOcrRows, isHeaderLine, parseMedicineLine,
  looksLikeMedicineAttempt, strictMatchOk, analyzePrescription,
  prescriptionReply, acknowledgement,
};
