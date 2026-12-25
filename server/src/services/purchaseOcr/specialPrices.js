'use strict';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Special deal prices (Malik 2026-12-24, Hafiz 339974): some rows
// print a second amount at the start/middle/end of the row — the real
// deal rate (SHINE-D 51.00 beside Pack, Rate column 170.00; PD-CRAN
// 90.00 vs 340.00) — or a free-bonus count (CESTONIL "1" = 2+1).
//
// Total intelligence (Malik 2026-12-24): the invoice total itself says
// which prices are correct. If the printed Rate column is used the
// rows will not add up to the printed invoice total; if the special
// prices are used they will. So every combination of candidate prices
// (printed rate or a special amount, per row) is scored against every
// printed money target we have — invoice/grand total, Adjustment,
// printed gross/net — and the combination that makes the invoice add
// up is picked, even when the saved product price disagrees. The
// saved price is only a tie-break between combinations that both add
// up, and a fallback when the invoice prints no usable total. If the
// printed total already matches the printed rates, no special price
// is picked, however close it is to the saved price. Ambiguous
// combinations (two different picks add up equally well and nothing
// breaks the tie) are flagged, never guessed. Everything applied is
// flagged; review fields stay editable.
function savedPackPrices(product) {
  if (!product) return [];
  const pack = Math.max(1, Number(product.pack_size) || 1);
  return [Number(product.pack_purchase_price || 0),
    Number(product.unit_purchase_price || 0) * pack,
    Number(product.avg_price || 0) * pack]
    .filter((v) => v > 0);
}

// targets: adjustment number (legacy) or
// { adjustment, invoiceTotal, printedAmount, printedNet,
//   advanceTax, advInNet }
function normalizeTargets(targets) {
  if (targets == null) return {};
  if (typeof targets === 'number') return { adjustment: targets };
  return targets;
}

function applySpecialPrices(entries, rawTargets) {
  const targets = normalizeTargets(rawTargets);
  const adjustment = Number(targets.adjustment) || 0;
  const invoiceTotal = Number(targets.invoiceTotal) || 0;
  const printedAmount = Number(targets.printedAmount) || 0;
  const printedNet = Number(targets.printedNet) || 0;
  const advanceTax = Number(targets.advanceTax) || 0;

  // Per-row candidate options with the saving each would make.
  // amountSaving: goods/amount reduction (Adjustment, printed gross).
  // netSaving: net reduction — bigger when GST/Further/Add GST on the
  // row are percentages of the amount and shrink with the price.
  const options = entries.map(({ row, product }) => {
    const tp = Number(row.tp) || 0; const qty = Number(row.qty) || 0;
    const pack = Math.max(1, Number(product && product.pack_size) || Number(row.pack) || 1);
    const amount = Number(row.amount) || qty * tp;
    const taxOnRow = (Number(row.gst) || 0) + (Number(row.further) || 0) +
      (Number(row.add_gst) || 0);
    const taxRatio = amount > 0 && taxOnRow > 0 ? taxOnRow / amount : 0;
    const saved = savedPackPrices(product);
    // Clipped-digit variants (209 read as 20): arithmetic may repair
    // a candidate only when the repaired value makes the printed
    // total match exactly; variants carry a heavy penalty and are
    // never used by the saved-price fallback.
    const raw = (row.special_prices || []).filter((v) => v > 0);
    // Smart OCR candidates (separate provenance, already filtered in
    // smartOcr.attachCandidates): stricter solver rules below —
    // exact total proof or very close saved price only, never a
    // partial match, never clipped-digit variants, never lone guess.
    const smartRaw = (row.smart_prices || []).filter((v) => v > 0 && !raw.includes(v));
    const variants = [];
    for (const v of raw) {
      if (Number.isInteger(v) && v >= 10 && v < 1000) {
        for (let d = 0; d <= 9; d++) variants.push({ v: v * 10 + d, from: v });
      }
    }
    return [...raw.map((v) => ({ v, from: null, smart: false })),
      ...smartRaw.map((v) => ({ v, from: null, smart: true })), ...variants]
      .filter(({ v, smart }) => v > 0 && tp > 0 && qty > 0 && v < tp * 0.98 &&
        (!smart || (v > 10 && v >= tp * 0.05)))
      // A stray unit price (tp/pack) is not a special pack price.
      .filter(({ v }) => !(pack > 1 && Math.abs(v - tp / pack) <= Math.max(0.5, (tp / pack) * 0.05)))
      .map(({ v, from, smart }) => {
        const adjSaving = r2(qty * (tp - v) * (1 - (Number(row.disc_pct) || 0) / 100));
        // Special rate already inside printed Amount (Amount =
        // qty x special, Gross/Adjustment printed separately):
        // picking it changes TP only, never amount/net again.
        const alreadyApplied = Math.abs(amount - qty * v *
          (1 - (Number(row.disc_pct) || 0) / 100)) <= Math.max(1.5, amount * 0.01) &&
          amount < qty * tp - Math.max(1.5, amount * 0.01);
        const saving = alreadyApplied ? 0 : adjSaving;
        // Distance to the closest saved price (tie-break only).
        let dCand = null; let savedHit = null;
        for (const s of saved) {
          const d = Math.abs(v - s) / s;
          if (dCand == null || d < dCand) { dCand = d; savedHit = s; }
        }
        return { value: v, saving, adjSaving, alreadyApplied,
          netSaving: r2(saving * (1 + taxRatio)),
          dCand, saved: savedHit, repairedFrom: from, smart: Boolean(smart) };
      });
  });

  const currentAmount = r2(entries.reduce((s, { row }) =>
    s + (Number(row.amount) || (Number(row.qty) || 0) * (Number(row.tp) || 0)), 0));
  const currentNet = r2(entries.reduce((s, { row }) =>
    s + (row.net != null ? Number(row.net)
      : (Number(row.amount) || (Number(row.qty) || 0) * (Number(row.tp) || 0))), 0));
  // Is advance tax already inside the row nets? Compare each row's net
  // with amount - discount + taxes (+ adv). Hafiz row nets equal the
  // amount and advance tax is added after, whatever adv_in_net says.
  // Aggregate, not per-row: small per-row advance amounts fall inside
  // any per-row tolerance and would vote the wrong way (Hafiz).
  let baseSum = 0; let netSum = 0; let advSum = 0;
  for (const { row } of entries) {
    if (row.net == null || row.amount == null) continue;
    baseSum += Number(row.amount) - (Number(row.disc_amt) || 0) +
      (Number(row.gst) || 0) + (Number(row.further) || 0) +
      (Number(row.add_gst) || 0) - (Number(row.wht) || 0);
    netSum += Number(row.net);
    advSum += Number(row.adv) || 0;
  }
  const advInRowNet = advSum > 0
    ? Math.abs(baseSum + advSum - netSum) < Math.abs(baseSum - netSum)
    : Boolean(targets.advInNet);
  const rowsAdv = r2(entries.reduce((s, { row }) => s + (Number(row.adv) || 0), 0));
  // Printed advance tax is a fixed printed amount added to reach the
  // invoice total (Hafiz 4406.36 + 22.04 = 4428) when it is not
  // already inside the row nets.
  const advAddOn = advInRowNet ? 0 : (advanceTax || rowsAdv);
  const billDiscount = Number(targets.billDiscount) || 0;
  // Advance tax is a % of the (discounted) net, so it shrinks a
  // little when a special price is picked.
  const advRate = 0; // printed advance tax already reflects specials

  const tolFor = (target) => Math.max(2, Math.abs(target) * 0.001);
  // Money equations the chosen combination must satisfy. A printed
  // gross/net equal to the current row sum is the pre-adjustment
  // gross (Hafiz Gross Value 8726.36), not evidence against specials,
  // so amount/net targets count only when they imply a saving — or
  // when nothing else implies one and they confirm the printed rates.
  const equations = [];
  if (adjustment > 0) {
    equations.push({ label: `printed Adjustment ${adjustment}`,
      kind: 'saving', target: adjustment, weight: 3 });
  }
  if (invoiceTotal > 0) {
    equations.push({ label: `printed invoice total ${invoiceTotal}`,
      kind: 'total', target: invoiceTotal, weight: 3 });
  }
  if (printedAmount > 0 && printedAmount < currentAmount - tolFor(printedAmount)) {
    equations.push({ label: `printed gross ${printedAmount}`,
      kind: 'amount', target: printedAmount, weight: 2 });
  }
  if (printedNet > 0 && printedNet < currentNet - tolFor(printedNet)) {
    equations.push({ label: `printed net ${printedNet}`,
      kind: 'net', target: printedNet, weight: 2 });
  }
  const predicted = (saving, netSaving, amountSaving = saving) => ({
    saving,
    total: r2(currentNet - netSaving - billDiscount +
      advAddOn - netSaving * advRate),
    amount: r2(currentAmount - amountSaving),
    net: r2(currentNet - netSaving),
  });
  const errorOf = (saving, netSaving, amountSaving = saving) => {
    const p = predicted(saving, netSaving, amountSaving);
    let err = 0; let worst = 0;
    for (const eq of equations) {
      // Adjustment may be printed on goods saving or on net saving
      // (GST included) depending on the supplier — either proves it.
      const e = eq.kind === 'saving'
        ? Math.min(Math.abs(saving - eq.target), Math.abs(netSaving - eq.target),
            Math.abs(amountSaving - eq.target))
        : Math.abs(p[eq.kind] - eq.target);
      err += e * eq.weight;
      worst = Math.max(worst, e - tolFor(eq.target));
    }
    return { err, worst, predicted: p };
  };
  const printedError = errorOf(0, 0);
  // Discount evidence: some printed target is below what the printed
  // rates add up to. Total already matches: a target exists and the
  // printed rates satisfy it.
  const discountEvidence = equations.some((eq) => {
    const p = predicted(0, 0)[eq.kind];
    return eq.kind === 'saving' ? eq.target > tolFor(eq.target)
      : p - eq.target > tolFor(eq.target);
  });
  const totalAlreadyMatches = equations.length > 0 && !discountEvidence &&
    printedError.worst <= 0;

  const picked = new Map(); // entry index -> {value, saving, reason}
  let evidence = null; let ambiguous = false;

  if (discountEvidence && options.some((o) => o.length)) {
    // Enumerate every combination (printed rate or one candidate per
    // row). Savings only grow, so prune branches already past every
    // target; cap the search so a 50-page invoice cannot hang review.
    const idx = options.map((o, i) => (o.length ? i : -1)).filter((i) => i >= 0);
    const maxSaving = Math.max(...equations.map((eq) => {
      const p = predicted(0, 0)[eq.kind];
      return eq.kind === 'saving' ? eq.target : p - eq.target;
    })) + Math.max(...equations.map((eq) => tolFor(eq.target))) + 1;
    const combos = [];
    let visited = 0;
    const search = (k, saving, netSaving, chosen, amountSaving = saving) => {
      if (visited > 400000) return;
      visited += 1;
      if (saving > maxSaving && netSaving > maxSaving) return;
      if (k === idx.length) {
        if (!chosen.length) return;
        const { err, worst, predicted: p } = errorOf(saving, netSaving, amountSaving);
        // Smart candidates may only be picked by an exact match;
        // a partial ("closest") combination containing one is how
        // forced Smart destroyed Hafiz specials in the 14-invoice
        // test, so it is never eligible.
        if (worst > 0 && chosen.some(([, o]) => o.smart)) return;
        // Saved-price closeness breaks ties between combinations
        // that both make the invoice add up; it never outweighs a
        // real total difference (penalty is a few rupees at most).
        let penalty = chosen.length * 0.01;
        for (const [, o] of chosen) {
          penalty += o.dCand == null ? 2 : Math.min(o.dCand, 2) * 2;
          if (o.repairedFrom != null) penalty += 5;
          if (o.smart) penalty += 1; // old-OCR exact pick beats Smart exact pick
        }
        combos.push({ chosen: [...chosen], saving, netSaving,
          err, worst, score: err + penalty, predicted: p });
        return;
      }
      search(k + 1, saving, netSaving, chosen, amountSaving);
      for (const o of options[idx[k]]) {
        chosen.push([idx[k], o]);
        search(k + 1, r2(saving + (o.adjSaving ?? o.saving)),
          r2(netSaving + o.netSaving), chosen, r2(amountSaving + o.saving));
        chosen.pop();
      }
    };
    search(0, 0, 0, [], 0);
    combos.sort((a, b) => a.score - b.score);
    const best = combos[0];
    // Partial proof: one candidate may be clipped/missed entirely,
    // so no combination matches exactly — but a combination that
    // removes most of the total error is still the intelligent pick
    // (flagged; remaining diff stays visible for the human).
    const partial = best && best.worst > 0 &&
      printedError.err > 0 && best.err < printedError.err * 0.35;
    if (best && (best.worst <= 0 || partial) && best.err < printedError.err) {
      const rival = combos.find((c) => c !== best && c.worst <= 0 &&
        c.chosen.map(([i, o]) => `${i}:${o.value}`).join() !==
          best.chosen.map(([i, o]) => `${i}:${o.value}`).join());
      if (rival && rival.score - best.score <= 0.05) {
        ambiguous = true; // two picks add up equally well: do not guess
      } else {
        const labels = equations.map((eq) => eq.label).join(' + ') +
          (partial ? ' (closest match — remaining difference to check)' : '');
        for (const [i, o] of best.chosen) {
          picked.set(i, { ...o, reason: `makes the invoice match ${labels}` });
        }
        evidence = { labels, predictedTotal: best.predicted.total,
          saving: best.saving, partial: Boolean(partial) };
      }
    }
  }

  // Fallback only when the printed total does not already settle it:
  // closest to the saved amount (Malik's earlier rule), or one clear
  // lone deal amount with no saved price to compare.
  if (!picked.size && !ambiguous && !totalAlreadyMatches) {
    entries.forEach(({ row, product }, i) => {
      if (!options[i].length) return;
      const saved = savedPackPrices(product);
      const tp = Number(row.tp) || 0;
      let choice = null;
      for (const o of options[i].filter((x) => x.repairedFrom == null)) {
        for (const s of saved) {
          const dCand = Math.abs(o.value - s) / s;
          const dTp = Math.abs(tp - s) / s;
          // Smart fallback needs a very close saved price; old-OCR
          // candidates keep the established 30% rule.
          if (dCand <= (o.smart ? 0.15 : 0.3) && dTp >= 0.2 && dCand < dTp * 0.5 &&
              (!choice || dCand < choice.dCand)) {
            choice = { ...o, dCand, saved: s };
          }
        }
      }
      if (choice) {
        // Never move the rows away from a printed total: if discount
        // evidence exists but no combination added up, a fallback
        // pick must at least bring the total closer.
        if (discountEvidence &&
            errorOf(choice.adjSaving ?? choice.saving, choice.netSaving, choice.saving).err >= printedError.err) return;
        picked.set(i, { value: choice.value, saving: choice.saving,
          adjSaving: choice.adjSaving, alreadyApplied: choice.alreadyApplied,
          netSaving: choice.netSaving,
          reason: `closest to saved price ${r2(choice.saved)}` });
      } else if (!saved.length &&
                 options[i].filter((x) => x.repairedFrom == null && !x.smart).length === 1 &&
                 options[i].filter((x) => x.repairedFrom == null && !x.smart)[0].value <= tp * 0.85 &&
                 !discountEvidence) {
        picked.set(i, { ...options[i].find((x) => x.repairedFrom == null && !x.smart),
          reason: 'special price printed on invoice' });
      }
    });
  }

  let appliedSaving = 0;
  entries.forEach(({ row }, i) => {
    row.flags = row.flags || [];
    const pick = picked.get(i);
    if (pick) {
      const printedTp = Number(row.tp);
      row.printed_tp = printedTp;
      row.tp = pick.value;
      if (row.amount != null) row.amount = r2(Number(row.amount) - pick.saving);
      if (row.net != null) {
        row.net = r2(Number(row.net) - (pick.netSaving ?? pick.saving));
      }
      appliedSaving = r2(appliedSaving + (pick.adjSaving ?? pick.saving));
      if (pick.repairedFrom != null) {
        row.flags.push(`special price digit clipped (${pick.repairedFrom} -> ${pick.value}) — repaired from invoice total, check invoice`);
      }
      row.flags.push(
        `${pick.smart ? 'Smart OCR special price' : 'special price'} ${pick.value.toFixed(2)} picked instead of printed rate ` +
        `${printedTp.toFixed(2)} (${pick.reason})${pick.alreadyApplied ? '; amount already at special rate' : ''} — check invoice`);
    } else if (((row.special_prices || []).length || (row.smart_prices || []).length) && options[i].length) {
      const extra = [...(row.special_prices || []), ...(row.smart_prices || [])];
      row.flags.push(ambiguous
        ? `extra amount ${extra.map((v) => v.toFixed(2)).join(', ')} ` +
          'printed on this row — more than one combination matches the ' +
          'invoice total, not picked, check invoice'
        : totalAlreadyMatches
          ? `extra amount ${extra.map((v) => v.toFixed(2)).join(', ')} ` +
            'printed on this row — not picked, printed total already ' +
            'matches the printed rates, check invoice'
          : `extra amount ${extra.map((v) => v.toFixed(2)).join(', ')} ` +
            'printed on this row — not picked, check invoice');
    }
    // Free-bonus deal: "2+1" anywhere, or the lone bonus count in the
    // deal column (CESTONIL qty 2 + "1").
    const deal = row.bonus_deal;
    const cand = (row.bonus_candidates || []).filter((v) => v > 0);
    if (!(Number(row.bonus) > 0)) {
      if (deal && deal.free > 0 &&
          (deal.context || (Number(row.qty) > 0 && Number(row.qty) >= deal.buy &&
            deal.free <= Number(row.qty) * 2))) {
        row.bonus = deal.free;
        row.flags.push(`${deal.buy}+${deal.free} deal picked — bonus ${deal.free} free, check invoice`);
      } else if (deal && deal.free > 0) {
        // Plus-strength (SAMULIN 70+30, qty 1): identity, not bonus.
        row.flags.push(`${deal.buy}+${deal.free} read as strength, not a bonus deal — check invoice`);
      } else if (cand.length === 1 && Number(row.qty) > 0 && cand[0] <= Number(row.qty) * 2) {
        row.bonus = cand[0];
        row.flags.push(
          `bonus ${cand[0]} picked from invoice (${row.qty}+${cand[0]} deal) — check invoice`);
      }
    }
  });
  return { appliedSaving, pickedCount: picked.size,
    totalMatched: Boolean(evidence), partial: Boolean(evidence && evidence.partial),
    ambiguous,
    totalAlreadyMatches,
    predictedTotal: evidence ? evidence.predictedTotal : null,
    evidence: evidence ? evidence.labels : null };
}


module.exports = { applySpecialPrices, savedPackPrices };
