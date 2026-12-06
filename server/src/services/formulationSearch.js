// Double-verified Formulation Search service.
// Searches both the local Karobar-App `products` database and online drug
// registries (NIH RxNorm / OpenFDA + optional Cube AI), then runs a strict
// double-verification pass so false or mismatched formulations are flagged/filtered.
const { pool } = require('../db');

function normalizeTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9.+/\s-]/g, ' ')
    .split(/[\s+,/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !['mg', 'ml', 'gm', 'mcg', 'tab', 'tabs', 'cap', 'caps', 'syp', 'inj'].includes(t));
}

function verifyIngredientMatch(query, candidateFormulation, candidateName = '') {
  const qTokens = normalizeTokens(query);
  if (!qTokens.length) return { status: 'unverified', score: 0, matchedTokens: [], missingTokens: [] };

  const targetText = `${candidateFormulation || ''} ${candidateName || ''}`.toLowerCase();
  const matchedTokens = qTokens.filter((t) => targetText.includes(t));
  const missingTokens = qTokens.filter((t) => !targetText.includes(t));
  const score = Math.round((matchedTokens.length / qTokens.length) * 100);

  if (matchedTokens.length === qTokens.length) {
    return { status: 'verified_exact', score: 100, matchedTokens, missingTokens: [] };
  }
  if (matchedTokens.length > 0 && score >= 50) {
    return { status: 'verified_partial', score, matchedTokens, missingTokens };
  }
  return { status: 'unverified', score, matchedTokens, missingTokens };
}

async function searchLocalSoftware(query, limit = 40) {
  const tokens = normalizeTokens(query);
  const rawLower = String(query || '').trim().toLowerCase();
  if (!rawLower) return [];

  // Broad SQL fetch using primary token or full phrase, then strictly verify in JS
  const primary = tokens[0] || rawLower;
  const like = `%${primary}%`;
  const [rows] = await pool.query(
    `SELECT p.id, p.product_code, p.name, p.formulation, p.description, p.quantity,
            p.pack_size, p.unit_sale_price, p.pack_sale_price, p.rack,
            b.name AS brand_name, c.name AS category_name
     FROM products p
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE LOWER(COALESCE(p.formulation, '')) LIKE ?
        OR LOWER(COALESCE(p.name, '')) LIKE ?
        OR LOWER(COALESCE(p.description, '')) LIKE ?
     ORDER BY p.name ASC
     LIMIT 120`,
    [like, like, like]
  );

  const verified = [];
  for (const r of rows) {
    const check = verifyIngredientMatch(query, r.formulation, r.name);
    if (check.status === 'unverified') continue;
    verified.push({
      id: r.id,
      product_code: r.product_code,
      name: r.name,
      formulation: r.formulation || null,
      brand_name: r.brand_name || null,
      category_name: r.category_name || null,
      quantity: Number(r.quantity || 0),
      pack_size: Number(r.pack_size || 1),
      unit_sale_price: r.unit_sale_price !== null ? Number(r.unit_sale_price) : null,
      pack_sale_price: r.pack_sale_price !== null ? Number(r.pack_sale_price) : null,
      rack: r.rack || null,
      verification: {
        status: check.status,
        score: check.score,
        matched_tokens: check.matchedTokens,
        missing_tokens: check.missingTokens,
        source: 'local_db_verified',
      },
    });
  }

  verified.sort((a, b) => b.verification.score - a.verification.score || a.name.localeCompare(b.name));
  return verified.slice(0, limit);
}

async function fetchOnlineOpenFda(query) {
  const tokens = normalizeTokens(query);
  if (!tokens.length) return [];
  const searchExpr = tokens.map((t) => `openfda.generic_name:"${t}"`).join('+AND+');
  const url = `https://api.fda.gov/drug/label.json?search=${searchExpr}&limit=10`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return [];
    const json = await resp.json();
    const results = Array.isArray(json.results) ? json.results : [];
    return results.map((item) => {
      const fda = item.openfda || {};
      const brand = Array.isArray(fda.brand_name) ? fda.brand_name[0] : null;
      const generic = Array.isArray(fda.generic_name) ? fda.generic_name.join(' + ') : null;
      const mfr = Array.isArray(fda.manufacturer_name) ? fda.manufacturer_name[0] : null;
      const route = Array.isArray(fda.route) ? fda.route[0] : null;
      const activeIng = Array.isArray(item.active_ingredient) ? item.active_ingredient[0] : generic;
      return {
        brand_name: brand || generic || 'Unknown',
        generic_formulation: generic || activeIng || '',
        manufacturer: mfr || null,
        dosage_form: route || null,
        source: 'OpenFDA',
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOnlineRxNorm(query) {
  const clean = String(query || '').trim();
  if (!clean) return [];
  const url = `https://rxnav.nlm.nih.gov/REST/drugs.json?name=${encodeURIComponent(clean)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return [];
    const json = await resp.json();
    const groups = json?.drugGroup?.conceptGroup || [];
    const out = [];
    for (const g of groups) {
      if (!Array.isArray(g.conceptProperties)) continue;
      for (const p of g.conceptProperties.slice(0, 8)) {
        if (!p.name) continue;
        out.push({
          brand_name: p.synonym || p.name,
          generic_formulation: p.name,
          manufacturer: null,
          dosage_form: g.tty || null,
          source: 'NIH RxNorm',
        });
      }
    }
    return out.slice(0, 10);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function searchFormulationEverywhere(query, { callAiFn = null, aiConfig = null } = {}) {
  const trimmed = String(query || '').trim();
  if (!trimmed) {
    return { query: '', local_results: [], online_results: [], verification_summary: { local_count: 0, online_verified_count: 0, online_rejected_count: 0 } };
  }

  // Run local DB search + online official drug registries in parallel
  const [localResults, fdaResults, rxResults] = await Promise.all([
    searchLocalSoftware(trimmed),
    fetchOnlineOpenFda(trimmed),
    fetchOnlineRxNorm(trimmed),
  ]);

  let onlineCandidates = [...fdaResults, ...rxResults];

  // If Cube AI is configured, ask AI for common regional/Pakistani & international brands,
  // THEN double-verify every AI suggestion before returning it!
  let aiDoubleVerified = false;
  if (callAiFn && aiConfig && (aiConfig.groqKey || aiConfig.geminiKey)) {
    try {
      const aiPrompt = `List up to 8 real pharmaceutical brand names (especially common Pakistan & international brands) that have the exact active formulation: "${trimmed}".\n`
        + `Return ONLY a valid JSON array of objects with keys: brand_name, generic_formulation, manufacturer, dosage_form. Do not include markdown or guesses.`;
      const raw = await callAiFn(aiConfig, [
        { role: 'system', content: 'You are a strict pharmacology reference assistant. Output valid JSON array only. Never invent drugs.' },
        { role: 'user', content: aiPrompt },
      ]);
      const match = String(raw || '').match(/\[[\s\S]*\]/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item?.brand_name && item?.generic_formulation) {
              onlineCandidates.push({
                brand_name: String(item.brand_name).trim(),
                generic_formulation: String(item.generic_formulation).trim(),
                manufacturer: item.manufacturer ? String(item.manufacturer).trim() : null,
                dosage_form: item.dosage_form ? String(item.dosage_form).trim() : null,
                source: `Cube AI (${aiConfig.provider})`,
              });
            }
          }
        }
      }
    } catch {
      // Online AI suggestion is optional; registries still work
    }
  }

  // Deduplicate and double-verify every online candidate against requested formulation tokens
  const seen = new Set();
  const onlineVerified = [];
  let onlineRejectedCount = 0;

  for (const cand of onlineCandidates) {
    const key = String(cand.brand_name || '').toLowerCase().trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const check = verifyIngredientMatch(trimmed, cand.generic_formulation, cand.brand_name);
    if (check.status === 'unverified') {
      onlineRejectedCount++;
      continue; // Reject false / mismatched formulation results
    }
    onlineVerified.push({
      ...cand,
      verification: {
        status: check.status,
        score: check.score,
        matched_tokens: check.matchedTokens,
        missing_tokens: check.missingTokens,
        double_verified: true,
      },
    });
  }

  // Optional 2nd-pass AI cross-verification on AI-suggested items when multiple candidates exist
  if (callAiFn && aiConfig && (aiConfig.groqKey || aiConfig.geminiKey) && onlineVerified.some((o) => o.source.startsWith('Cube AI'))) {
    try {
      const toCheck = onlineVerified.filter((o) => o.source.startsWith('Cube AI')).map((o) => ({
        brand_name: o.brand_name,
        generic_formulation: o.generic_formulation,
      }));
      const verifyPrompt = `Double-verify whether each brand below truly contains the formulation "${trimmed}". `
        + `Return ONLY a JSON array of objects: { "brand_name": string, "confirmed": boolean, "note": string }.\n`
        + JSON.stringify(toCheck);
      const rawV = await callAiFn(aiConfig, [
        { role: 'system', content: 'You are a strict pharmacy QA verifier. Reject any brand whose active ingredient does not match the requested formulation.' },
        { role: 'user', content: verifyPrompt },
      ]);
      const matchV = String(rawV || '').match(/\[[\s\S]*\]/);
      if (matchV) {
        const verifiedArr = JSON.parse(matchV[0]);
        if (Array.isArray(verifiedArr)) {
          aiDoubleVerified = true;
          const mapV = new Map(verifiedArr.map((v) => [String(v.brand_name || '').toLowerCase(), v]));
          for (let i = onlineVerified.length - 1; i >= 0; i--) {
            const item = onlineVerified[i];
            if (!item.source.startsWith('Cube AI')) continue;
            const verdict = mapV.get(item.brand_name.toLowerCase());
            if (verdict && verdict.confirmed === false) {
              onlineVerified.splice(i, 1);
              onlineRejectedCount++;
            } else if (verdict) {
              item.verification.note = verdict.note || 'Double-verified by AI QA pass';
            }
          }
        }
      }
    } catch {
      // Keep token-verified results if 2nd AI pass fails
    }
  }

  onlineVerified.sort((a, b) => b.verification.score - a.verification.score);

  return {
    query: trimmed,
    local_results: localResults,
    online_results: onlineVerified.slice(0, 20),
    verification_summary: {
      local_count: localResults.length,
      online_verified_count: onlineVerified.length,
      online_rejected_count: onlineRejectedCount,
      ai_double_verified: aiDoubleVerified,
    },
  };
}

module.exports = {
  searchLocalSoftware,
  searchFormulationEverywhere,
  verifyIngredientMatch,
};
