// New-order WhatsApp alert to Malik (2026-12-19): shop PC stays live
// 24/7 instead of an Oracle cloud watcher, so when an app order lands
// on the desk the shop WhatsApp (linked companion on this PC) sends
// Malik an alert — default to the shop number's self-chat, or a
// configured personal number. Exactly-once per order via a DB claim
// (whatsapp_alert_claimed_at): watcher replay, prescription-pending
// retry and supervisor retry can never double-send. A failed send
// (WhatsApp down) clears the claim, stamps the error for the health
// banner, and the supervisor retries throttled — never silently lost,
// never spammed. Alert failure NEVER fails order import.
'use strict';

const health = {
  last_alert_at: null, last_alert_reference: null,
  last_alert_error: null, last_alert_error_at: null,
};

function getOrderAlertHealth() {
  return { ...health };
}

function formatLocalDatetime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function money(v) {
  const n = Number(v);
  return Number.isFinite(n) ? `Rs. ${n.toLocaleString('en-PK')}` : 'Rs. —';
}

// Plain layman message: reference, customer, items, total, fulfilment,
// prescription hold warning. No stock quantities, ever.
function buildOrderAlertMessage(order, items = []) {
  const lines = [
    `🔔 New City Pharmacy app order ${order.reference || ''}`.trim(),
    `Customer: ${order.customer_name || '—'} (${order.customer_phone || '—'})`,
  ];
  const shown = (items || []).slice(0, 8);
  for (const it of shown) {
    const qty = Number(it.unit_quantity ?? it.quantity_units ?? it.quantity ?? 0)
      || Number(it.pack_quantity || 0) * Number(it.pack_size || 1);
    lines.push(`• ${it.product_name || it.name || 'Item'}`
      + (qty ? ` × ${qty}` : '')
      + (Number(it.is_free) ? ' (FREE)' : ''));
  }
  if ((items || []).length > shown.length) {
    lines.push(`• …and ${(items.length - shown.length)} more item(s)`);
  }
  const total = order.confirmed_total ?? order.total_amount ?? order.total;
  lines.push(`Total to collect: ${money(total)}`);
  lines.push((order.fulfilment || order.fulfilment_type) === 'pickup'
    ? 'Pickup from shop' : 'Home delivery (COD)');
  if (order.prescription_doctor_name || order.prescription_patient_name) {
    lines.push(`Prescription: Dr. ${order.prescription_doctor_name || '—'}`
      + ` · Patient: ${order.prescription_patient_name || '—'}`);
  }
  if (['pending_review', 'rejected', 'reference_only']
    .includes(order.prescription_status)) {
    lines.push('⚠️ Prescription awaiting pharmacist review — order is HELD.');
  }
  lines.push('Open Karobar → Online Orders to confirm.');
  return lines.join('\n');
}

function resolveAlertPhone(settings) {
  const configured = String(settings?.order_alert_whatsapp_phone || '').trim();
  if (configured) return configured;
  // Blank = shop WhatsApp self-chat: Malik sees it on his iPhone.
  return String(settings?.effective?.whatsapp_phone
    || settings?.display_whatsapp || settings?.display_phone || '').trim()
    || null;
}

// Send the alert for one imported order. deps injectable for tests:
// { getSettings, loadOrder, sendWhatsAppMessage, now }.
async function sendOrderAlert(pool, orderId, deps = {}) {
  const getSettings = deps.getSettings
    || (() => require('./customerAppSettings').getSettings());
  const settings = await getSettings();
  if (!settings.order_alert_whatsapp_enabled) {
    return { outcome: 'disabled' };
  }
  const phone = resolveAlertPhone(settings);
  if (!phone) {
    health.last_alert_error = 'No alert WhatsApp number — set the shop '
      + 'WhatsApp number in Settings → Customer App.';
    health.last_alert_error_at = new Date().toISOString();
    return { outcome: 'no-phone' };
  }
  const nowMs = deps.now ? deps.now() : Date.now();
  const now = formatLocalDatetime(nowMs);
  const claimCutoff = formatLocalDatetime(nowMs - 10 * 60 * 1000);
  // Claim exactly once: only when never sent and not freshly claimed
  // by a concurrent/replayed handler. A stale claim (crash mid-send)
  // becomes retryable after 10 minutes.
  const [claim] = await pool.query(
    `UPDATE order_requests
        SET whatsapp_alert_claimed_at = ?,
            whatsapp_alert_last_attempt_at = ?,
            whatsapp_alert_attempts = whatsapp_alert_attempts + 1,
            updated_at = NOW()
      WHERE id = ? AND channel = 'customer_app'
        AND whatsapp_alert_sent_at IS NULL
        AND (whatsapp_alert_claimed_at IS NULL
             OR whatsapp_alert_claimed_at < ?)`,
    [now, now, orderId, claimCutoff]);
  if (!claim.affectedRows) return { outcome: 'already-sent-or-claimed' };

  const loadOrder = deps.loadOrder || (async () => {
    const svc = require('./customerAppOrders');
    const loaded = await svc.loadCustomerOrder(pool, orderId);
    return loaded ? { order: loaded.order, items: loaded.items } : null;
  });
  const send = deps.sendWhatsAppMessage
    || ((args) => require('./whatsappAgent').sendWhatsAppMessage(args));
  try {
    const loaded = await loadOrder();
    if (!loaded?.order) throw new Error('order not found for alert');
    const result = await send({
      phone, message: buildOrderAlertMessage(loaded.order, loaded.items),
    });
    if (result && result.ok === false) {
      throw new Error(result.message || 'WhatsApp send failed');
    }
    await pool.query(
      `UPDATE order_requests
          SET whatsapp_alert_sent_at = ?, whatsapp_alert_error = NULL,
              updated_at = NOW()
        WHERE id = ?`, [formatLocalDatetime(deps.now ? deps.now() : Date.now()), orderId]);
    health.last_alert_at = new Date().toISOString();
    health.last_alert_reference = loaded.order.reference || null;
    health.last_alert_error = null;
    health.last_alert_error_at = null;
    return { outcome: 'sent', reference: loaded.order.reference, phone };
  } catch (e) {
    // Release the claim so the supervisor retry can send once
    // WhatsApp is back; stamp the real error for the health banner.
    await pool.query(
      `UPDATE order_requests
          SET whatsapp_alert_claimed_at = NULL,
              whatsapp_alert_error = ?, updated_at = NOW()
        WHERE id = ? AND whatsapp_alert_sent_at IS NULL`,
      [String(e.message || e).slice(0, 500), orderId]).catch(() => {});
    health.last_alert_error = `Order WhatsApp alert failed: ${e.message}`;
    health.last_alert_error_at = new Date().toISOString();
    console.error('[customer-app] order WhatsApp alert failed:', e.message);
    return { outcome: 'failed', error: e.message };
  }
}

// Supervisor retry: only orders that already attempted (error or
// stale claim stamped) — never a backlog blast for orders imported
// before this feature existed. Throttled per order (5 min), capped
// attempts, recent orders only.
async function retryPendingOrderAlerts(pool, deps = {}) {
  const nowMs = deps.now ? deps.now() : Date.now();
  const attemptCutoff = formatLocalDatetime(nowMs - 5 * 60 * 1000);
  const recentCutoff = formatLocalDatetime(nowMs - 48 * 60 * 60 * 1000);
  const [rows] = await pool.query(
    `SELECT id FROM order_requests
      WHERE channel = 'customer_app'
        AND whatsapp_alert_sent_at IS NULL
        AND whatsapp_alert_attempts > 0
        AND whatsapp_alert_attempts < 50
        AND (whatsapp_alert_last_attempt_at IS NULL
             OR whatsapp_alert_last_attempt_at < ?)
        AND created_at >= ?
      ORDER BY id ASC LIMIT 20`,
    [attemptCutoff, recentCutoff]);
  const outcomes = [];
  for (const row of rows) {
    outcomes.push(await sendOrderAlert(pool, row.id, deps));
  }
  return outcomes;
}

module.exports = {
  buildOrderAlertMessage,
  resolveAlertPhone,
  sendOrderAlert,
  retryPendingOrderAlerts,
  getOrderAlertHealth,
  formatLocalDatetime,
};
