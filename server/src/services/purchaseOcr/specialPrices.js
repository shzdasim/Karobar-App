'use strict';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Special deal prices (Malik 2026-12-24, Hafiz 339974): some rows
// print a second amount at the start/middle/end of the row — the real
// deal rate (SHINE-D 51.00 beside Pack, Rate column 170.00; PD-CRAN
// 90.00 vs 340.00) — or a free-bonus count (CESTONIL "1" = 2+1).
// Intelligent pick, never blind: a candidate is used only when it is
// the amount closest to the product's SAVED purchase price (SHINE D3
// saved 50, CRAN PD saved 90) or when the picked savings reconcile
// exactly with the printed Adjustment (30x119 + 3x250 = 4320).
// Everything applied is flagged; review fields stay editable.
function savedPackPrices(product) {
  if (!product) return [];
  const pack = Math.max(1, Number(product.pack_size) || 1);
  return [Number(product.pack_purchase_price || 0),
    Number(product.unit_purchase_price || 0) * pack,
    Number(product.avg_price || 0) * pack]
    .filter((v) => v > 0);
}
function applySpecialPrices(entries, adjustment) {
  // entries: [{row, product}] — row is the parsed OCR row (mutated copy)
  const options = entries.map(({ row, product }) => {
    const tp = Number(row.tp) || 0; const qty = Number(row.qty) || 0;
    const pack = Math.max(1, Number(product && product.pack_size) || Number(row.pack) || 1);
    return (row.special_prices || [])
      .filter((v) => v > 0 && tp > 0 && qty > 0 && v < tp * 0.98)
      // A stray unit price (tp/pack) is not a special pack price.
      .filter((v) => !(pack > 1 && Math.abs(v - tp / pack) <= Math.max(0.5, (tp / pack) * 0.05)))
      .map((v) => ({ value: v, saving: r2(qty * (tp - v)) }));
  });
  const picked = new Map(); // entry index -> {value, saving, reason}
  // 1) Printed Adjustment reconciliation: exact subset of savings.
  if (adjustment > 0) {
    const idx = options.map((o, i) => (o.length ? i : -1)).filter((i) => i >= 0);
    let best = null;
    const search = (k, sum, chosen) => {
      if (best) return;
      if (k === idx.length) {
        if (chosen.length && Math.abs(sum - adjustment) <= Math.max(1, adjustment * 0.005)) best = [...chosen];
        return;
      }
      search(k + 1, sum, chosen);
      for (const o of options[idx[k]]) {
        chosen.push([idx[k], o]);
        search(k + 1, r2(sum + o.saving), chosen);
        chosen.pop();
        if (best) return;
      }
    };
    if (idx.length <= 24) search(0, 0, []);
    if (best) {
      for (const [i, o] of best) {
        picked.set(i, { ...o, reason: `matches printed Adjustment ${adjustment}` });
      }
    }
  }
  // 2) Closest to the saved amount (Malik's rule).
  entries.forEach(({ row, product }, i) => {
    if (picked.has(i) || !options[i].length) return;
    const saved = savedPackPrices(product);
    const tp = Number(row.tp) || 0;
    let choice = null;
    for (const o of options[i]) {
      for (const s of saved) {
        const dCand = Math.abs(o.value - s) / s;
        const dTp = Math.abs(tp - s) / s;
        if (dCand <= 0.3 && dTp >= 0.2 && dCand < dTp * 0.5 &&
            (!choice || dCand < choice.dCand)) {
          choice = { ...o, dCand, saved: s };
        }
      }
    }
    if (choice) {
      picked.set(i, { value: choice.value, saving: choice.saving,
        reason: `closest to saved price ${r2(choice.saved)}` });
    } else if (!saved.length && options[i].length === 1 &&
               options[i][0].value <= tp * 0.85) {
      // No saved price to compare and one clear lower deal amount in
      // the unnamed column: pick it, flagged for the human check.
      picked.set(i, { ...options[i][0], reason: 'special price printed on invoice' });
    }
  });
  let appliedSaving = 0;
  entries.forEach(({ row }, i) => {
    row.flags = row.flags || [];
    const pick = picked.get(i);
    if (pick) {
      const printedTp = Number(row.tp);
      row.printed_tp = printedTp;
      row.tp = pick.value;
      if (row.amount != null) row.amount = r2(Number(row.amount) - pick.saving);
      if (row.net != null) row.net = r2(Number(row.net) - pick.saving);
      appliedSaving = r2(appliedSaving + pick.saving);
      row.flags.push(
        `special price ${pick.value.toFixed(2)} picked instead of printed rate ` +
        `${printedTp.toFixed(2)} (${pick.reason}) — check invoice`);
    } else if ((row.special_prices || []).length) {
      row.flags.push(
        `extra amount ${row.special_prices.map((v) => v.toFixed(2)).join(', ')} ` +
        'printed on this row — not picked, check invoice');
    }
    // Free-bonus deal: "2+1" anywhere, or the lone bonus count in the
    // deal column (CESTONIL qty 2 + "1").
    const deal = row.bonus_deal;
    const cand = (row.bonus_candidates || []).filter((v) => v > 0);
    if (!(Number(row.bonus) > 0)) {
      if (deal && deal.free > 0) {
        row.bonus = deal.free;
        row.flags.push(`${deal.buy}+${deal.free} deal picked — bonus ${deal.free} free, check invoice`);
      } else if (cand.length === 1 && Number(row.qty) > 0 && cand[0] <= Number(row.qty) * 2) {
        row.bonus = cand[0];
        row.flags.push(
          `bonus ${cand[0]} picked from invoice (${row.qty}+${cand[0]} deal) — check invoice`);
      }
    }
  });
  return { appliedSaving, pickedCount: picked.size };
}


module.exports = { applySpecialPrices, savedPackPrices };
