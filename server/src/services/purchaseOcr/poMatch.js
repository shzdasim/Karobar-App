'use strict';
// Purchase-order-first matching for purchase-invoice OCR (Malik idea,
// 2026-12-25): the shop makes a proper PO first, so a scanned supplier
// invoice should be checked against open/partial POs before the human
// reviews rows. PO lines improve product matching and flag quantity /
// rate / bonus differences, but the PRINTED invoice always wins —
// batch, expiry, quantity and price come from the invoice, never the
// PO. Nothing here saves or posts anything.
const { pool } = require('../../db');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function closeness(a, b) {
  if (a == null || b == null || !(a > 0) || !(b > 0)) return null;
  return Math.max(0, 1 - Math.abs(a - b) / Math.max(a, b));
}

function dateScore(invoiceDate, po) {
  const inv = invoiceDate ? Date.parse(String(invoiceDate).slice(0, 10)) : NaN;
  const poDate = po.date ? Date.parse(String(po.date).slice(0, 10)) : NaN;
  if (!Number.isFinite(inv) || !Number.isFinite(poDate)) return 0.5;
  const days = (inv - poDate) / 86400000;
  if (days < -2) return 0.15; // invoice before the order: suspicious
  if (days <= 60) return 1;
  if (days <= 180) return 0.6;
  return 0.35;
}

/**
 * Score one PO against scanned rows.
 * scanRows: [{invoice_name, product_id, candidate_ids[], qty (packs),
 *   bonus (packs), tp (pack rate), disc_pct, batch, expiry, pack_size}]
 * po.items: PO lines with remaining_quantity / remaining_bonus in
 * UNITS (ordered_quantity is units), unit_purchase_price per unit.
 */
function scorePoCandidate(scanRows, invoice, po) {
  const lines = (po.items || []).map((it) => ({ ...it }));
  const lineByProduct = new Map(lines.map((l) => [Number(l.product_id), l]));
  const matched = [];
  const extra = [];
  let matchedWeight = 0;
  const claimedLines = new Map(); // po item id -> first row_index
  const openLineCount = lines.filter((l) =>
    (Number(l.remaining_quantity ?? l.ordered_quantity) || 0) > 0 ||
    (Number(l.remaining_bonus ?? l.unit_bonus) || 0) > 0).length;
  scanRows.forEach((row, rowIndex) => {
    const pid = row.product_id ? Number(row.product_id) : null;
    let line = pid ? lineByProduct.get(pid) : null;
    let via = line ? 'product' : null;
    if (!line && Array.isArray(row.candidate_ids)) {
      for (const cid of row.candidate_ids) {
        // Candidate identity: a strength/form/variant blocker means
        // a different product (EXTOR 10/160 vs PO EXTOR 5/80) —
        // never preselect it from the PO.
        const cand = (row.candidates || []).find((c) => Number(c.product_id) === Number(cid));
        if (cand && (cand.blockers || []).some((b) =>
            /strength .* !=|form differs|variant differs/.test(b))) continue;
        const candLine = lineByProduct.get(Number(cid));
        if (!candLine) continue;
        // Fully-received line is not a candidate for a different
        // product; duplicate claim of one PO item is not either.
        const rem = Number(candLine.remaining_quantity ?? candLine.ordered_quantity) || 0;
        const remBonus = Number(candLine.remaining_bonus ?? candLine.unit_bonus) || 0;
        if (rem <= 0 && remBonus <= 0) continue;
        if (claimedLines.has(Number(candLine.id))) continue;
        line = candLine;
        via = 'candidate';
        break;
      }
    }
    // Duplicate PO item mapping guard: one PO line claimed by an
    // earlier row for a different product cannot claim this row.
    if (line && claimedLines.has(Number(line.id)) &&
        Number(line.product_id) !== pid) {
      line = null; via = null;
    }
    if (line && !claimedLines.has(Number(line.id))) {
      claimedLines.set(Number(line.id), rowIndex);
    }
    if (!line) {
      extra.push({
        row_index: rowIndex,
        invoice_name: row.invoice_name || null,
        product_id: pid,
        product_name: row.product_name || null,
        qty_packs: num(row.qty),
      });
      return;
    }
    // Fully-received exact lines are weak evidence this invoice
    // belongs to the PO (repeat orders share products); only open
    // lines carry full weight. Coverage below likewise counts only
    // matched OPEN lines — counting fully-received matches over
    // open lines gave confidence >100% on Muller/New Popular.
    const lineOpen = (Number(line.remaining_quantity ?? line.ordered_quantity) || 0) > 0 ||
      (Number(line.remaining_bonus ?? line.unit_bonus) || 0) > 0;
    matchedWeight += !lineOpen ? 0.25 : (via === 'product' ? 1 : 0.7);
    const packSize = Math.max(1, Number(row.pack_size) || Number(line.pack_size) || 1);
    const invPacks = num(row.qty);
    const invUnits = invPacks == null ? null : invPacks * packSize;
    const remainingUnits = Number(line.remaining_quantity ?? line.ordered_quantity) || 0;
    const orderedUnits = Number(line.ordered_quantity) || 0;
    const invBonusPacks = num(row.bonus) || 0;
    const invBonusUnits = invBonusPacks * packSize;
    const remainingBonusUnits = Number(line.remaining_bonus ?? line.unit_bonus) || 0;
    const poPackRate = (Number(line.unit_purchase_price) || 0) * packSize;
    const poNetRate = poPackRate * (1 - (Number(line.item_discount_percentage) || 0) / 100);
    const invNetRate = num(row.tp) == null
      ? null : num(row.tp) * (1 - (num(row.disc_pct) || 0) / 100);
    const qtyDiffUnits = invUnits == null ? null : invUnits - remainingUnits;
    const rateDiffPct = invNetRate != null && poNetRate > 0
      ? r2(((invNetRate - poNetRate) / poNetRate) * 100) : null;
    const flags = [];
    if (qtyDiffUnits != null && qtyDiffUnits > 0) {
      flags.push(`over-receive: invoice ${r2(invUnits / packSize)} pack(s), ` +
        `PO still to receive ${r2(remainingUnits / packSize)} pack(s)`);
    } else if (qtyDiffUnits != null && qtyDiffUnits < 0) {
      flags.push(`short: invoice ${r2(invUnits / packSize)} pack(s), ` +
        `PO still to receive ${r2(remainingUnits / packSize)} pack(s) — rest stays on PO`);
    }
    if (rateDiffPct != null && Math.abs(rateDiffPct) > 1) {
      flags.push(`rate changed: invoice ${r2(invNetRate)} vs PO ${r2(poNetRate)} ` +
        `(${rateDiffPct > 0 ? '+' : ''}${rateDiffPct}%) — invoice rate used`);
    }
    if (invBonusUnits !== remainingBonusUnits &&
        (invBonusUnits > 0 || remainingBonusUnits > 0)) {
      flags.push(`bonus differs: invoice ${r2(invBonusUnits / packSize)} pack(s), ` +
        `PO ${r2(remainingBonusUnits / packSize)} pack(s) — invoice bonus used`);
    }
    matched.push({
      row_index: rowIndex,
      invoice_name: row.invoice_name || null,
      product_id: Number(line.product_id),
      product_name: line.product_name || row.product_name || null,
      purchase_order_item_id: Number(line.id),
      via,
      pack_size: packSize,
      invoice_qty_packs: invPacks,
      invoice_bonus_packs: invBonusPacks,
      ordered_packs: r2(orderedUnits / packSize),
      received_packs: r2((Number(line.received_quantity) || 0) / packSize),
      remaining_packs: r2(remainingUnits / packSize),
      remaining_bonus_packs: r2(remainingBonusUnits / packSize),
      qty_diff_packs: qtyDiffUnits == null ? null : r2(qtyDiffUnits / packSize),
      invoice_tp: num(row.tp),
      po_tp: r2(poPackRate),
      rate_diff_pct: rateDiffPct,
      batch: row.batch || null,
      expiry: row.expiry || null,
      flags,
      _qtyScore: invUnits == null ? 0.5
        : Math.max(0, 1 - Math.abs(invUnits - remainingUnits) /
            Math.max(remainingUnits, invUnits, 1)),
      _rateScore: closeness(invNetRate, poNetRate),
    });
  });

  const openLines = lines.filter((l) =>
    (Number(l.remaining_quantity ?? l.ordered_quantity) || 0) > 0 ||
    (Number(l.remaining_bonus ?? l.unit_bonus) || 0) > 0);
  const matchedLineIds = new Set(matched.map((m) => m.purchase_order_item_id));
  const notOnInvoice = openLines
    .filter((l) => !matchedLineIds.has(Number(l.id)))
    .map((l) => ({
      product_id: Number(l.product_id),
      product_name: l.product_name || null,
      purchase_order_item_id: Number(l.id),
      remaining_packs: r2((Number(l.remaining_quantity) || 0) /
        Math.max(1, Number(l.pack_size) || 1)),
    }));
  const remainingValue = openLines.reduce((s, l) =>
    s + (Number(l.remaining_quantity) || 0) * (Number(l.unit_purchase_price) || 0) *
      (1 - (Number(l.item_discount_percentage) || 0) / 100), 0);
  const overlap = scanRows.length ? matchedWeight / scanRows.length : 0;
  const matchedOpenLineIds = new Set(matched
    .filter((m) => m.remaining_packs > 0 || m.remaining_bonus_packs > 0)
    .map((m) => m.purchase_order_item_id));
  const coverage = openLines.length
    ? Math.min(1, matchedOpenLineIds.size / openLines.length) : 0;
  const qtyScore = matched.length
    ? matched.reduce((s, m) => s + m._qtyScore, 0) / matched.length : 0;
  const rateScores = matched.map((m) => m._rateScore).filter((v) => v != null);
  const rateScore = rateScores.length
    ? rateScores.reduce((s, v) => s + v, 0) / rateScores.length : 0.5;
  const totalScore = closeness(num(invoice && invoice.total), remainingValue) ?? 0.5;
  const dScore = dateScore(invoice && invoice.date, po);
  let confidence = 0.38 * overlap + 0.18 * coverage + 0.16 * qtyScore +
    0.14 * rateScore + 0.08 * totalScore + 0.06 * dScore;
  if (po.supplier_differs) confidence *= 0.55;
  confidence = Math.round(Math.min(1, confidence) * 1000) / 1000;

  const differences = [];
  for (const m of matched) differences.push(...m.flags.map((f) => `${m.product_name}: ${f}`));
  for (const e of extra) {
    differences.push(`${e.product_name || e.invoice_name || 'Row'}: not on this PO — ` +
      'extra product, received on the same invoice without changing the PO');
  }
  for (const n of notOnInvoice) {
    differences.push(`${n.product_name}: on PO (${n.remaining_packs} pack(s) still to ` +
      'receive) but not on this invoice — stays on PO');
  }

  return {
    purchase_order_id: Number(po.id),
    number: po.number || `PO-${po.id}`,
    date: po.date ? String(po.date).slice(0, 10) : null,
    expected_received_date: po.expected_received_date
      ? String(po.expected_received_date).slice(0, 10) : null,
    status: po.status,
    supplier_id: Number(po.supplier_id),
    supplier_name: po.supplier_name || null,
    supplier_differs: Boolean(po.supplier_differs),
    confidence,
    matched_rows: matched.length,
    invoice_rows: scanRows.length,
    po_open_lines: openLines.length,
    remaining_value: r2(remainingValue),
    invoice_total: num(invoice && invoice.total),
    lines: matched.map(({ _qtyScore, _rateScore, ...rest }) => rest),
    extra,
    not_on_invoice: notOnInvoice,
    differences,
  };
}

function rankPoCandidates(scanRows, invoice, pos) {
  return (pos || [])
    .filter((po) => (po.items || []).some((l) =>
      (Number(l.remaining_quantity ?? l.ordered_quantity) || 0) > 0 ||
      (Number(l.remaining_bonus ?? l.unit_bonus) || 0) > 0))
    .map((po) => scorePoCandidate(scanRows, invoice, po))
    .filter((c) => c.matched_rows > 0 && c.confidence >= 0.35 &&
      c.matched_rows / Math.max(1, c.invoice_rows) >= 0.34)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 5);
}

// Open/partial POs with remaining quantities, same received-qty rules
// as purchaseOrders.loadOrderWithItems (linked items first, unlinked
// same-product receipts allocated up to the ordered cap).
async function loadOpenPurchaseOrders(supplierId = null) {
  let orders;
  try {
    [orders] = await pool.query(
      `SELECT po.*, s.name AS supplier_name FROM purchase_orders po
         LEFT JOIN suppliers s ON s.id = po.supplier_id
        WHERE po.status IN ('ordered', 'partially_received')
          ${supplierId ? 'AND po.supplier_id = ?' : ''}
        ORDER BY po.date DESC, po.id DESC LIMIT 60`,
      supplierId ? [supplierId] : []);
  } catch (_) {
    return []; // older DB without PO tables: normal scan, unchanged
  }
  if (!orders.length) return [];
  const poIds = orders.map((o) => Number(o.id));
  const ph = poIds.map(() => '?').join(',');
  const [items] = await pool.query(
    `SELECT poi.*, p.name AS product_name, p.pack_size AS product_pack_size
       FROM purchase_order_items poi JOIN products p ON p.id = poi.product_id
      WHERE poi.purchase_order_id IN (${ph}) ORDER BY poi.id`, poIds);
  const itemIds = items.map((i) => Number(i.id));
  const receivedByItem = new Map();
  const unlinkedByPoProduct = new Map();
  if (itemIds.length) {
    const iph = itemIds.map(() => '?').join(',');
    const [rec] = await pool.query(
      `SELECT pii.purchase_order_item_id,
              COALESCE(SUM(pii.unit_quantity), 0) AS qty,
              COALESCE(SUM(pii.unit_bonus), 0) AS bonus
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
        WHERE pi.purchase_order_id IN (${ph})
          AND (pi.status IS NULL OR pi.status != 'reversed')
          AND pii.purchase_order_item_id IN (${iph})
        GROUP BY pii.purchase_order_item_id`, [...poIds, ...itemIds]);
    for (const r of rec) {
      receivedByItem.set(Number(r.purchase_order_item_id),
        { qty: Number(r.qty || 0), bonus: Number(r.bonus || 0) });
    }
    const [unl] = await pool.query(
      `SELECT pi.purchase_order_id, pii.product_id,
              COALESCE(SUM(pii.unit_quantity), 0) AS qty,
              COALESCE(SUM(pii.unit_bonus), 0) AS bonus
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
        WHERE pi.purchase_order_id IN (${ph})
          AND (pi.status IS NULL OR pi.status != 'reversed')
          AND (pii.purchase_order_item_id IS NULL
               OR pii.purchase_order_item_id NOT IN (${iph}))
        GROUP BY pi.purchase_order_id, pii.product_id`, [...poIds, ...itemIds]);
    for (const u of unl) {
      unlinkedByPoProduct.set(`${u.purchase_order_id}|${u.product_id}`,
        { qty: Number(u.qty || 0), bonus: Number(u.bonus || 0) });
    }
  }
  const itemsByPo = new Map(poIds.map((id) => [id, []]));
  for (const it of items) {
    const rec = receivedByItem.get(Number(it.id)) || { qty: 0, bonus: 0 };
    let received = rec.qty;
    let receivedBonus = rec.bonus;
    const unl = unlinkedByPoProduct.get(`${it.purchase_order_id}|${it.product_id}`);
    if (unl && unl.qty > 0) {
      const take = Math.min(Math.max(0, Number(it.ordered_quantity) - received), unl.qty);
      received += take; unl.qty -= take;
    }
    if (unl && unl.bonus > 0) {
      const takeB = Math.min(Math.max(0, Number(it.unit_bonus || 0) - receivedBonus), unl.bonus);
      receivedBonus += takeB; unl.bonus -= takeB;
    }
    itemsByPo.get(Number(it.purchase_order_id)).push({
      ...it,
      pack_size: Number(it.pack_size) || Number(it.product_pack_size) || 1,
      received_quantity: received,
      received_bonus: receivedBonus,
      remaining_quantity: Math.max(0, Number(it.ordered_quantity) - received),
      remaining_bonus: Math.max(0, Number(it.unit_bonus || 0) - receivedBonus),
    });
  }
  return orders.map((o) => ({ ...o, items: itemsByPo.get(Number(o.id)) || [] }));
}

/**
 * Find PO candidates for a scan. Supplier known -> only that
 * supplier's POs (a similar PO from another supplier never matches).
 * Supplier unknown -> all open POs, but only a strong overlap is
 * shown and it is marked supplier_differs; picking it sets supplier.
 */
async function findPoCandidates({ supplierId = null, rows = [], invoice = {} } = {}) {
  const pos = await loadOpenPurchaseOrders(supplierId || null);
  const tagged = supplierId
    ? pos
    : pos.map((po) => ({ ...po, supplier_differs: true }));
  let candidates = rankPoCandidates(rows, invoice, tagged);
  if (!supplierId) {
    candidates = candidates.filter((c) =>
      c.confidence >= 0.5 && (c.matched_rows >= 2 || c.invoice_rows === 1));
  }
  const best = candidates[0] || null;
  const ambiguous = Boolean(best && candidates[1] &&
    candidates[1].confidence >= 0.5 &&
    best.confidence - candidates[1].confidence <= 0.08);
  return { candidates, best, ambiguous };
}

module.exports = {
  scorePoCandidate, rankPoCandidates, loadOpenPurchaseOrders, findPoCandidates,
};
