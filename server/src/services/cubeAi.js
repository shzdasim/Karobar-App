// Cube AI Assistant & Task Executor service (Groq + Gemini via fetch).
const { pool } = require('../db');
const { can } = require('../auth');

async function getCubeConfig(overrides = {}) {
  const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
  const s = rows[0] || {};
  const merged = { ...s, ...overrides };
  const provider = String(merged.cube_ai_provider || (merged.cube_gemini_api_key ? 'gemini' : 'groq')).toLowerCase();
  const groqKey = String(merged.cube_groq_api_key || '').trim();
  const geminiKey = String(merged.cube_gemini_api_key || '').trim();
  const groqModel = String(merged.cube_groq_model || 'llama-3.3-70b-versatile').trim();
  const geminiModel = String(merged.cube_gemini_model || 'gemini-2.5-flash').trim();
  const storeName = String(merged.store_name || 'Karobar App').trim();
  return { provider, groqKey, geminiKey, groqModel, geminiModel, storeName };
}

async function callProvider(cfg, messages) {
  if (cfg.provider === 'gemini') {
    if (!cfg.geminiKey) {
      throw Object.assign(new Error('Cube Gemini API key is not configured in Settings.'), { status: 422 });
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}:generateContent?key=${encodeURIComponent(cfg.geminiKey)}`;
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }],
    }));
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw Object.assign(new Error(json?.error?.message || `Gemini API error (${resp.status})`), { status: 502 });
    }
    return json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  if (!cfg.groqKey) {
    throw Object.assign(new Error('Cube Groq API key is not configured in Settings.'), { status: 422 });
  }
  const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.groqKey}`,
    },
    body: JSON.stringify({
      model: cfg.groqModel,
      messages,
      temperature: 0.3,
      max_tokens: 1024,
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw Object.assign(new Error(json?.error?.message || `Groq API error (${resp.status})`), { status: 502 });
  }
  return json?.choices?.[0]?.message?.content || '';
}

async function askCube(body, user) {
  const cfg = await getCubeConfig();
  if (!cfg.groqKey && !cfg.geminiKey) {
    return {
      status: 'not_configured',
      ok: false,
      message: 'Cube AI API key is not configured in Settings.',
      answer: null,
      language: body.language || 'en',
    };
  }
  const lang = body.language || 'en';
  const sysPrompt = `You are Cube, the built-in ERP assistant for ${cfg.storeName} (Karobar App — Pharmacy & Wholesale/Retail ERP). `
    + `Answer concisely and accurately in ${lang === 'ur' ? 'Urdu' : lang === 'both' ? 'English and Urdu' : 'English'}. `
    + (body.current_route ? `Current screen route: ${body.current_route}. ` : '')
    + (body.element_context?.label ? `Focused UI control: ${body.element_context.label}.` : '');

  const messages = [{ role: 'system', content: sysPrompt }];
  if (Array.isArray(body.history)) {
    for (const h of body.history.slice(-6)) {
      if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
        messages.push({ role: h.role, content: String(h.content) });
      }
    }
  }
  messages.push({ role: 'user', content: String(body.question) });

  const answer = await callProvider(cfg, messages);
  return {
    ok: true,
    status: 'ok',
    provider: cfg.provider,
    language: lang,
    answer,
    answer_en: answer,
  };
}

async function testCubeAi(overrides = {}) {
  const cfg = await getCubeConfig(overrides);
  const reply = await callProvider(cfg, [{ role: 'user', content: 'Reply with OK.' }]);
  return { ok: true, provider: cfg.provider, message: `Cube AI (${cfg.provider}) connected successfully.`, reply };
}

const ENTITY_TASK_PERMS = {
  create_brands: { table: 'brands', perm: 'brand.create', mode: 'create' },
  update_brands: { table: 'brands', perm: 'brand.update', mode: 'update' },
  create_categories: { table: 'categories', perm: 'category.create', mode: 'create' },
  update_categories: { table: 'categories', perm: 'category.update', mode: 'update' },
  create_suppliers: { table: 'suppliers', perm: 'supplier.create', mode: 'create' },
  update_suppliers: { table: 'suppliers', perm: 'supplier.update', mode: 'update' },
  create_customers: { table: 'customers', perm: 'customer.create', mode: 'create' },
  update_customers: { table: 'customers', perm: 'customer.update', mode: 'update' },
  create_user_demands: { table: 'user_demands', perm: 'user-demand.create', mode: 'create' },
  create_storage_locations: { table: 'storage_locations', perm: 'storage-location.create', mode: 'create' },
  create_expense_categories: { table: 'expense_categories', perm: 'expense-category.create', mode: 'create' },
};

async function executeCubeTask(user, body) {
  const taskType = String(body.task_type || '').trim();
  if (taskType.includes('delete') || taskType.includes('remove')) {
    return { ok: false, status: 'blocked', executed: false, message: 'Delete operations are blocked for Cube AI.' };
  }
  const spec = ENTITY_TASK_PERMS[taskType];
  if (spec) {
    if (!can(user, spec.perm)) {
      return { ok: false, status: 'forbidden', executed: false, message: `Missing permission: ${spec.perm}` };
    }
    const records = Array.isArray(body.records || body.items || body.updates) ? (body.records || body.items || body.updates) : [];
    if (!body.user_confirmed) {
      return { ok: true, status: 'confirmation_required', executed: false, task_type: taskType, preview_count: records.length };
    }
    if (spec.mode === 'update') {
      let updated = 0;
      for (const r of records.slice(0, 25)) {
        const id = Number(r?.id);
        const name = r?.name !== undefined ? String(r.name).trim() : null;
        if (!id || !name) continue;
        await pool.query(`UPDATE \`${spec.table}\` SET name = ? WHERE id = ?`, [name, id]);
        updated++;
      }
      return { ok: true, status: 'completed', executed: true, task_type: taskType, updated };
    }
    let inserted = 0;
    for (const r of records.slice(0, 25)) {
      const name = String(r?.name || '').trim();
      if (!name) continue;
      await pool.query(`INSERT IGNORE INTO \`${spec.table}\` (name) VALUES (?)`, [name]);
      inserted++;
    }
    return { ok: true, status: 'completed', executed: true, task_type: taskType, inserted };
  }
  if (taskType === 'update_products') {
    if (!can(user, 'product.update')) {
      return { ok: false, status: 'forbidden', executed: false, message: 'Missing permission: product.update' };
    }
    const updates = Array.isArray(body.updates) ? body.updates : [];
    if (!body.user_confirmed) {
      return { ok: true, status: 'confirmation_required', executed: false, task_type: taskType, preview_count: updates.length };
    }
    let updated = 0;
    const allowed = ['name', 'formulation', 'description', 'unit_purchase_price', 'unit_sale_price', 'pack_purchase_price', 'pack_sale_price'];
    for (const u of updates.slice(0, 25)) {
      const id = Number(u?.id);
      if (!id) continue;
      const sets = [];
      const vals = [];
      for (const k of allowed) {
        if (u[k] !== undefined) { sets.push(`\`${k}\` = ?`); vals.push(u[k]); }
      }
      if (!sets.length) continue;
      await pool.query(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
      updated++;
    }
    return { ok: true, status: 'completed', executed: true, task_type: taskType, updated };
  }
  if (taskType === 'bulk_assign_formulations') {
    if (!can(user, 'product.update')) {
      return { ok: false, status: 'forbidden', executed: false, message: 'Missing permission: product.update' };
    }
    const assignments = Array.isArray(body.assignments) ? body.assignments : [];
    if (!body.user_confirmed) {
      return { ok: true, status: 'confirmation_required', executed: false, task_type: taskType, preview_count: assignments.length };
    }
    let updated = 0;
    for (const a of assignments.slice(0, 50)) {
      const pid = Number(a?.product_id || a?.id);
      const form = String(a?.formulation || a?.formula_name || '').trim();
      if (!pid || !form) continue;
      await pool.query('UPDATE products SET formulation = ? WHERE id = ?', [form, pid]);
      updated++;
    }
    return { ok: true, status: 'completed', executed: true, task_type: taskType, updated };
  }
  if (taskType === 'create_products') {
    if (!can(user, 'product.create')) {
      return { ok: false, status: 'forbidden', executed: false, message: 'Missing permission: product.create' };
    }
    const products = Array.isArray(body.products) ? body.products : [];
    if (!body.user_confirmed) {
      return { ok: true, status: 'confirmation_required', executed: false, task_type: taskType, preview_count: products.length };
    }
    let inserted = 0;
    for (const p of products.slice(0, 25)) {
      const name = String(p?.name || '').trim();
      if (!name) continue;
      const code = String(p?.product_code || `PRD-${Date.now().toString().slice(-6)}${inserted}`).trim();
      await pool.query(
        `INSERT IGNORE INTO products (name, product_code, pack_size, unit_purchase_price, unit_sale_price, pack_purchase_price, pack_sale_price)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [name, code, Math.max(1, Number(p?.pack_size || 1)), Number(p?.unit_purchase_price || 0),
         Number(p?.unit_sale_price || 0), Number(p?.pack_purchase_price || 0), Number(p?.pack_sale_price || 0)]
      );
      inserted++;
    }
    return { ok: true, status: 'completed', executed: true, task_type: taskType, inserted };
  }
  return { ok: false, status: 'unsupported', executed: false, task_type: taskType, message: `Task "${taskType}" is not supported.` };
}

module.exports = { askCube, testCubeAi, executeCubeTask };
