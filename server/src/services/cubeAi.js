// Cube AI Assistant, Agentic Tool Executor & Task Executor service (Groq + Gemini via fetch).
const { pool } = require('../db');
const { can } = require('../auth');
const { todayStr } = require('../helpers');
const { searchFormulationEverywhere } = require('./formulationSearch');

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
  // Enabled flags (Settings toggles) for consumers that must honour them
  // (Image Finder AI verification). Missing column = enabled, matching
  // the schema defaults; an explicit 0/'0'/false disables.
  const flag = (v) => !(v === 0 || v === '0' || v === false);
  return {
    provider, groqKey, geminiKey, groqModel, geminiModel, storeName,
    aiEnabled: flag(merged.cube_ai_enabled),
    groqEnabled: flag(merged.cube_groq_enabled),
    geminiEnabled: flag(merged.cube_gemini_enabled),
  };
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

async function runAgentTool(toolName, args, user, cfg) {
  const name = String(toolName || '').trim();
  const a = args && typeof args === 'object' ? args : {};

  if (name === 'search_products') {
    if (!can(user, 'product.view')) return { error: 'Missing permission: product.view' };
    const q = String(a.query || '').trim().toLowerCase();
    if (!q) return { results: [] };
    const like = `%${q}%`;
    const [rows] = await pool.query(
      `SELECT p.id, p.name, p.product_code, p.formulation, p.quantity, p.pack_size, p.unit_sale_price, p.pack_sale_price, p.rack
       FROM products p
       WHERE LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.formulation, '')) LIKE ? OR LOWER(COALESCE(p.product_code, '')) LIKE ?
       ORDER BY p.name ASC LIMIT 15`,
      [like, like, like]
    );
    return { count: rows.length, products: rows };
  }

  if (name === 'search_formulation') {
    if (!can(user, 'product.view')) return { error: 'Missing permission: product.view' };
    const f = String(a.formulation || a.query || '').trim();
    if (!f) return { error: 'formulation is required' };
    return searchFormulationEverywhere(f, { callAiFn: callProvider, aiConfig: cfg });
  }

  if (name === 'get_low_stock') {
    if (!can(user, 'product.view')) return { error: 'Missing permission: product.view' };
    const threshold = Math.max(0, Number(a.max_quantity ?? 10));
    const [rows] = await pool.query(
      `SELECT id, name, product_code, formulation, quantity, pack_size
       FROM products WHERE COALESCE(quantity, 0) <= ? ORDER BY quantity ASC LIMIT 15`,
      [threshold]
    );
    return { count: rows.length, products: rows };
  }

  if (name === 'get_near_expiry') {
    if (!can(user, 'batch-expiry.view', 'product.view')) return { error: 'Missing permission: batch-expiry.view' };
    const days = Math.max(1, Math.min(365, Number(a.days ?? 60)));
    const cutoff = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    const [rows] = await pool.query(
      `SELECT b.id, b.batch_number, b.expiry_date, b.quantity, p.name AS product_name
       FROM batches b JOIN products p ON p.id = b.product_id
       WHERE b.quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= ?
       ORDER BY b.expiry_date ASC LIMIT 15`,
      [cutoff]
    );
    return { days, count: rows.length, batches: rows };
  }

  if (name === 'get_today_sales') {
    if (!can(user, 'sale-invoice.view', 'dashboard.view')) return { error: 'Missing permission: sale-invoice.view' };
    const today = todayStr();
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS invoices_count, COALESCE(SUM(total), 0) AS total_sales, COALESCE(SUM(total_receive), 0) AS total_received
       FROM sale_invoices WHERE date = ? AND (status IS NULL OR status != 'reversed')`,
      [today]
    );
    return { date: today, ...row };
  }

  if (name === 'get_customer_due') {
    if (!can(user, 'customer.view', 'customer-ledger.view')) return { error: 'Missing permission: customer.view' };
    const q = String(a.query || '').trim().toLowerCase();
    const [rows] = await pool.query(
      `SELECT c.id, c.name, c.phone,
              COALESCE((SELECT SUM(si.total - si.total_receive) FROM sale_invoices si WHERE si.customer_id = c.id AND (si.status IS NULL OR si.status != 'reversed')), 0) AS due_balance
       FROM customers c WHERE LOWER(c.name) LIKE ? OR COALESCE(c.phone, '') LIKE ? LIMIT 10`,
      [`%${q}%`, `%${q}%`]
    );
    return { customers: rows };
  }

  return { error: `Unknown tool: ${name}` };
}

function parseAgentJson(raw) {
  const txt = String(raw || '').trim();
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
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
  const langName = lang === 'ur' ? 'Urdu' : lang === 'both' ? 'English and Urdu' : 'English';
  const sysPrompt = `You are Cube, an AI Agentic Copilot for ${cfg.storeName} (Karobar App — Pharmacy & Wholesale/Retail ERP). `
    + `Always respond in ${langName}. `
    + (body.current_route ? `Current screen route: ${body.current_route}. ` : '')
    + (body.element_context?.label ? `Focused UI control: ${body.element_context.label}. ` : '')
    + `\nYou have access to live ERP tools. To call a tool, respond ONLY with JSON:\n`
    + `{"type":"tool_call","tool":"<name>","args":{...}}\n`
    + `Available tools:\n`
    + `- search_products: {"query": string} — search local products, stock, price, formulation\n`
    + `- search_formulation: {"formulation": string} — double-verified software + online formulation lookup\n`
    + `- get_low_stock: {"max_quantity": number} — find low-stock products\n`
    + `- get_near_expiry: {"days": number} — find batches expiring within N days\n`
    + `- get_today_sales: {} — get today's total sales & receipts\n`
    + `- get_customer_due: {"query": string} — check customer due balance\n`
    + `\nWhen you have the final answer (or if no tool is needed), respond ONLY with JSON:\n`
    + `{"type":"final","answer":"<helpful concise response>","navigation_url":"<optional route like /bookers or /sale-invoices/create/retail>","navigation_label":"<optional button label>","proposed_task":null}\n`
    + `If the user wants to create records (brands, categories, suppliers, customers, user_demands, products), include "proposed_task":{"task_type":"create_user_demands|create_brands|create_categories|create_suppliers|create_customers|create_products","records":[...],"summary":"..."}. Never fabricate DB numbers—always call a tool first when asked about store data.`;

  const messages = [{ role: 'system', content: sysPrompt }];
  if (Array.isArray(body.history)) {
    for (const h of body.history.slice(-6)) {
      if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
        messages.push({ role: h.role, content: String(h.content) });
      }
    }
  }
  messages.push({ role: 'user', content: String(body.question) });

  const agentSteps = [];
  let finalPayload = null;
  let lastRaw = '';

  // Up to 4 agentic tool-calling steps
  for (let step = 0; step < 4; step++) {
    lastRaw = await callProvider(cfg, messages);
    const parsed = parseAgentJson(lastRaw);
    if (!parsed) {
      finalPayload = { answer: lastRaw };
      break;
    }
    if (parsed.type === 'tool_call' && parsed.tool) {
      const toolResult = await runAgentTool(parsed.tool, parsed.args, user, cfg);
      agentSteps.push({ tool: parsed.tool, args: parsed.args || {}, ok: !toolResult.error });
      messages.push({ role: 'assistant', content: JSON.stringify(parsed) });
      messages.push({ role: 'user', content: `TOOL_RESULT (${parsed.tool}): ${JSON.stringify(toolResult).slice(0, 6000)}` });
      continue;
    }
    if (parsed.type === 'final' || parsed.answer) {
      finalPayload = parsed;
      break;
    }
    finalPayload = { answer: lastRaw };
    break;
  }

  const answer = finalPayload?.answer || lastRaw;
  return {
    ok: true,
    status: 'ok',
    provider: cfg.provider,
    language: lang,
    answer,
    answer_en: answer,
    agent_steps: agentSteps,
    navigation_url: finalPayload?.navigation_url || null,
    navigation_label: finalPayload?.navigation_label || null,
    links: finalPayload?.navigation_url
      ? [{ path: finalPayload.navigation_url, label: finalPayload.navigation_label || 'Open Screen' }]
      : undefined,
    proposed_task: finalPayload?.proposed_task || null,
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
  create_storage_locations: { table: 'storage_locations', perm: 'storage-location.create', mode: 'create' },
  create_expense_categories: { table: 'expense_categories', perm: 'expense-category.create', mode: 'create' },
};

async function ensureUserDemandsNullableProductId() {
  if ((process.env.DB_DRIVER || 'sqlite').toLowerCase() === 'mysql') return;
  const [cols] = await pool.query('PRAGMA table_info(user_demands)');
  const prodCol = cols.find((c) => c.name === 'product_id');
  if (!prodCol || !prodCol.notnull) return;
  await pool.query('PRAGMA foreign_keys = OFF');
  try {
    await pool.query(`CREATE TABLE user_demands_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      product_id INTEGER NULL,
      requested_by INTEGER NULL,
      requested_name VARCHAR(255) NOT NULL,
      requested_quantity INTEGER NOT NULL DEFAULT 1,
      notes TEXT NULL,
      status VARCHAR(255) NOT NULL DEFAULT 'pending',
      last_notified_at TEXT NULL,
      created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
      customer_id INTEGER NULL,
      CONSTRAINT user_demands_requested_by_fk FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
      CONSTRAINT user_demands_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
      CONSTRAINT user_demands_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
    )`);
    await pool.query(`INSERT INTO user_demands_new (id, product_id, requested_by, requested_name, requested_quantity, notes, status, last_notified_at, created_at, updated_at, customer_id)
      SELECT id, product_id, requested_by, requested_name, requested_quantity, notes, status, last_notified_at, created_at, updated_at, customer_id FROM user_demands`);
    await pool.query('DROP TABLE user_demands');
    await pool.query('ALTER TABLE user_demands_new RENAME TO user_demands');
    await pool.query('CREATE INDEX IF NOT EXISTS user_demands_product_id_index ON user_demands ("product_id")');
    await pool.query('CREATE INDEX IF NOT EXISTS user_demands_status_index ON user_demands ("status")');
    await pool.query('CREATE INDEX IF NOT EXISTS user_demands_customer_id_index ON user_demands ("customer_id")');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_ud_product_status ON user_demands ("product_id", "status")');
    await pool.query(`CREATE TRIGGER IF NOT EXISTS trg_user_demands_updated_at AFTER UPDATE ON user_demands FOR EACH ROW BEGIN
      UPDATE user_demands SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
    END`);
  } finally {
    await pool.query('PRAGMA foreign_keys = ON');
  }
}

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
  if (taskType === 'create_user_demands') {
    if (!can(user, 'user-demands.create')) {
      return { ok: false, status: 'forbidden', executed: false, message: 'Missing permission: user-demands.create' };
    }
    const records = Array.isArray(body.records || body.items) ? (body.records || body.items) : [];
    if (!body.user_confirmed) {
      return { ok: true, status: 'confirmation_required', executed: false, task_type: taskType, preview_count: records.length };
    }
    await ensureUserDemandsNullableProductId();
    let inserted = 0;
    for (const r of records.slice(0, 25)) {
      const requestedName = String(r?.requested_name || r?.name || r?.product_name || '').trim();
      if (!requestedName) continue;
      let productId = r?.product_id ? Number(r.product_id) : null;
      if (!productId) {
        const lookupName = String(r?.name || requestedName).trim();
        const [matched] = await pool.query(
          'SELECT id FROM products WHERE LOWER(name) = LOWER(?) LIMIT 1',
          [lookupName]
        );
        if (matched.length) productId = Number(matched[0].id);
      }
      const requestedQuantity = Math.max(1, Number(r?.requested_quantity || r?.quantity || 1) || 1);
      const notes = r?.notes ? String(r.notes).trim() : null;
      const customerId = r?.customer_id ? Number(r.customer_id) : null;
      await pool.query(
        'INSERT INTO user_demands (product_id, requested_by, requested_name, requested_quantity, notes, status, customer_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [productId, user?.id || null, requestedName, requestedQuantity, notes, 'pending', customerId]
      );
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

module.exports = { askCube, testCubeAi, executeCubeTask, getCubeConfig, callProvider };
