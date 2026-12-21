// City Pharmacy customer app — order desk API (Phase 1 Slice C,
// 2026-12-15). Mounted at /api (paths carry /customer-app/...), sibling
// of routes/customerApp.js (settings, Slice A). Slice B's publisher
// routes live elsewhere and are not touched here.
//
// Permission model (architecture §4.2):
// - customer channel: customer_app.orders.view (read) /
//   customer_app.orders.manage (mutate, import, convert).
// - booker channel in the shared list: booker.orders.view/manage, the
//   existing desk permissions. The existing booker desk endpoints
//   (/api/booker/desk/order-requests) are unchanged; this list is the
//   channel-aware unified queue for the new desk UI (Slice E).
// - A customer order can never convert through the wholesale path and
//   vice versa: convert here rejects channel != 'customer_app', and the
//   booker convert only ever sees orders it loads by id (desk UI must
//   route by channel; convert below is the retail path).
//
// Import endpoint auth: POST /customer-app/orders/import requires a desk
// login with customer_app.orders.manage. The booker watcher has no
// system-token pattern (it replays phone requests with device tokens);
// the future Firebase watcher runs on the shop PC and will call this
// with a desk/service login token, or importCustomerOrder() in-process.
// Documented choice — no new shared secret is invented in Phase 1.
'use strict';

const express = require('express');
const fs = require('fs');
const { authMiddleware, requirePerm, can } = require('../auth');
const { pool } = require('../db');
const { serialize, paginate, pageParams } = require('../helpers');
const svc = require('../services/customerAppOrders');
const rxFiles = require('../services/customerAppPrescriptions');
const { syncOrderStatus } = require('../services/customerAppStatus');
const customerAppWatcher = require('../services/customerAppWatcher');
const customerAppSettings = require('../services/customerAppSettings');
const { resolveRelayMode } = require('../services/customerAppRelay');
const { serializeOrder, loadOrder } = require('../services/bookerOrders');

const router = express.Router();
router.use(authMiddleware);

const actorOf = (req, source) => ({
  userId: req.user?.id ?? null,
  terminalId: req.terminal?.id ?? null,
  source: source || 'desk',
});

function sendError(res, e) {
  if (e instanceof svc.OrderError || (e.status && e.code)) {
    return res.status(e.status).json({
      message: e.message, code: e.code, errors: e.errors || {},
    });
  }
  if (e.status === 422 && e.errors) {
    return res.status(422).json({ message: e.message, errors: e.errors });
  }
  throw e;
}

function parseId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(404).json({ message: 'Order not found' });
    return null;
  }
  return id;
}

async function loadCustomerOr404(req, res) {
  const id = parseId(req, res);
  if (id === null) return null;
  const loaded = await svc.loadCustomerOrder(pool, id);
  if (!loaded || loaded.order.channel !== 'customer_app') {
    res.status(404).json({ message: 'Customer app order not found' });
    return null;
  }
  return loaded;
}

async function respondOrder(res, loaded, status = 200, extra = {}) {
  // Full live invoice snapshot: invoice_total / discount_amount /
  // delivery_fee / invoice_items are the invoice's current values,
  // so an invoice edit shows on the desk immediately.
  const invoice = await svc.loadInvoiceSnapshot(pool, loaded.order.sale_invoice_id);
  return res.status(status).json(serialize({
    ...svc.serializeCustomerOrder(loaded.order, loaded.items, invoice),
    ...extra,
  }));
}

// ---- import (relay watcher entry point) ---------------------------------
router.post('/customer-app/orders/import',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      let result = await svc.importCustomerOrder(
        pool, req.body || {}, actorOf(req, 'system-import'));
      // Pull uploaded prescription bytes into local storage now
      // (Admin SDK). Best-effort here: the order imports HELD either
      // way, per-file download_status records the outcome, and the
      // desk file endpoint retries on view.
      if ((result.prescription_files || []).length && result.id) {
        const loadedRx = await svc.loadCustomerOrder(pool, result.id).catch(() => null);
        if (loadedRx) {
          await rxFiles.ensureLocalPrescriptionFiles(loadedRx.order)
            .catch(() => null);
          const reloaded = await svc.loadCustomerOrder(pool, result.id);
          const invoice = await svc.loadInvoiceSnapshot(
            pool, reloaded.order.sale_invoice_id).catch(() => null);
          result = {
            ...svc.serializeCustomerOrder(reloaded.order, reloaded.items, invoice),
            already_submitted: result.already_submitted,
          };
        }
      }
      // Relay status writeback (best-effort; never fails the import).
      if (result.id) await syncOrderStatus(result.id);
      return res.status(result.already_submitted ? 200 : 201).json(serialize(result));
    } catch (e) {
      try { return sendError(res, e); } catch { return next(e); }
    }
  });

// ---- unified desk list with channel filter + counts ----------------------
router.get('/customer-app/orders', async (req, res, next) => {
  try {
    const channel = String(req.query.channel || 'customer_app').trim().toLowerCase();
    if (!['customer_app', 'booker', 'all'].includes(channel)) {
      return res.status(422).json({
        message: 'channel must be customer_app, booker or all.',
        errors: { channel: ['channel must be customer_app, booker or all.'] },
      });
    }
    const canCustomer = can(req.user, 'customer_app.orders.view', 'customer_app.orders.manage');
    const canBooker = can(req.user, 'booker.orders.view', 'booker.orders.manage');
    if (channel === 'customer_app' && !canCustomer) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    if (channel === 'booker' && !canBooker) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    if (channel === 'all' && !canCustomer && !canBooker) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    // 'all' only ever shows channels the caller may see.
    const visibleChannels = channel === 'all'
      ? [canCustomer ? 'customer_app' : null, canBooker ? 'booker' : null].filter(Boolean)
      : [channel];

    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = [`o.channel IN (${visibleChannels.map(() => '?').join(',')})`];
    const params = [...visibleChannels];
    const statuses = String(req.query.status || '').split(',')
      .map((s) => s.trim()).filter(Boolean);
    if (statuses.length === 1) { where.push('o.status = ?'); params.push(statuses[0]); }
    else if (statuses.length > 1) {
      where.push(`o.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM order_requests o WHERE ${where.join(' AND ')}`, params);
    const [rows] = await pool.query(
      `SELECT o.* FROM order_requests o WHERE ${where.join(' AND ')}
        ORDER BY CASE o.status
          WHEN 'received' THEN 0 WHEN 'under_review' THEN 1 WHEN 'accepted' THEN 2
          WHEN 'packing' THEN 3 WHEN 'invoiced' THEN 4 WHEN 'dispatched' THEN 5
          WHEN 'delivered' THEN 6 WHEN 'rejected' THEN 7 ELSE 8 END, o.id DESC
        LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);

    // Perf Batch 3 (audit Q11): whole page in 3 queries (items,
    // customer invoice snapshots, booker invoice links) instead of
    // ~4 sequential queries per row. The page rows already carry
    // o.*, so no per-row order re-fetch. Output identical.
    const itemsByOrder = await svc.loadOrderItemsForOrders(
      pool, rows.map((r) => r.id));
    const snapshots = await svc.loadInvoiceSnapshots(
      pool, rows.filter((r) => r.channel === 'customer_app')
        .map((r) => r.sale_invoice_id));
    const invoiceLinks = await svc.loadSaleInvoiceLinks(
      pool, rows.filter((r) => r.channel !== 'customer_app')
        .map((r) => r.sale_invoice_id));
    const out = rows.map((row) => {
      const items = itemsByOrder.get(Number(row.id)) || [];
      if (row.channel === 'customer_app') {
        const invoice = row.sale_invoice_id
          ? (snapshots.get(Number(row.sale_invoice_id)) || null) : null;
        return svc.serializeCustomerOrder(row, items, invoice);
      }
      const invoice = row.sale_invoice_id
        ? (invoiceLinks.get(Number(row.sale_invoice_id)) || null) : null;
      return { ...serializeOrder(row, items, invoice), channel: 'booker' };
    });

    // Badge counts per channel (open = awaiting desk action), only for
    // channels the caller may see.
    const counts = {};
    for (const ch of visibleChannels) counts[ch] = { open: 0, by_status: {} };
    if (visibleChannels.length) {
      const [cRows] = await pool.query(
        `SELECT channel, status, COUNT(*) AS n FROM order_requests
          WHERE channel IN (${visibleChannels.map(() => '?').join(',')})
          GROUP BY channel, status`, visibleChannels);
      for (const r of cRows) {
        const bucket = counts[r.channel];
        if (!bucket) continue;
        bucket.by_status[r.status] = Number(r.n);
        if (['received', 'under_review'].includes(r.status)) {
          bucket.open += Number(r.n);
        }
      }
    }

    const body = paginate(req, Number(cnt.n), out, perPage, page);
    body.counts = counts;
    body.channel = channel;
    // Relay health on the desk list itself (2026-12-18): staff with
    // only orders.view must still see WHY app orders are not arriving
    // (ordering OFF / watcher down / held pending) instead of a bare
    // "No orders here yet". Best-effort: never fail the list for it.
    if (canCustomer) {
      try {
        const settings = await customerAppSettings.getSettings();
        body.relay_health = {
          relay_mode: resolveRelayMode(),
          ordering_enabled: Boolean(settings.ordering_enabled),
          ...customerAppWatcher.getWatcherHealth(),
        };
      } catch { body.relay_health = null; }
    }
    return res.json(serialize(body));
  } catch (e) { return next(e); }
});

// ---- detail ---------------------------------------------------------------
router.get('/customer-app/orders/:id',
  requirePerm('customer_app.orders.view', 'customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      return await respondOrder(res, loaded);
    } catch (e) { return next(e); }
  });

// ---- prescription view (every view audited, no exceptions) ---------------
router.post('/customer-app/orders/:id/prescription-view',
  requirePerm('customer_app.orders.view', 'customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const refs = svc.parseRefs(loaded.order.prescription_refs);
      const names = svc.prescriptionNamesFromOrder(loaded.order);
      const hasNames = svc.hasPrescriptionDetails(loaded.order);
      const ref = String((req.body || {}).ref || refs[0] || '').trim();
      if ((!ref || !refs.includes(ref)) && !hasNames) {
        return res.status(422).json({
          message: 'No prescription details on this order to view.',
          errors: { ref: ['No prescription details on this order.'] },
        });
      }
      // Audit BEFORE returning the ref: if the audit write fails, the
      // prescription is not revealed (architecture §5.3, no exceptions).
      await svc.auditOrder(actorOf(req), loaded.order, 'prescription_viewed',
        `Prescription viewed by ${req.user?.name || req.user?.id} for order ${loaded.order.reference}`,
        null, {
          reference: loaded.order.reference, ref: ref || null,
          prescription_doctor_name: names.doctor || null,
          prescription_patient_name: names.patient || null,
          viewer_user_id: req.user?.id ?? null,
          viewer_name: req.user?.name || null,
        });
      // Viewing stamps viewed_by/at — pharmacist accept requires the
      // acceptor to have viewed the prescription details themselves.
      await pool.query(
        'UPDATE order_requests SET prescription_viewed_by = ?, prescription_viewed_at = NOW(), updated_at = NOW() WHERE id = ?',
        [req.user.id, loaded.order.id]);
      return res.json({
        order_id: loaded.order.id,
        reference: loaded.order.reference,
        ref: ref || null,
        prescription_doctor_name: names.doctor || null,
        prescription_patient_name: names.patient || null,
        // Typed details / legacy reference evidence: no uploaded file
        // behind it. Marked as such everywhere so it is never
        // mistaken for a pharmacist-reviewed upload, and it never
        // lifts the hold without view + accept. No public/guessable
        // URL is ever minted.
        evidence: hasNames ? 'details_only' : 'reference_only',
        prescription_status: svc.prescriptionStatusFor(loaded.order),
        path: null,
        available: false,
        message: 'Prescription details viewed and audited. Accept the prescription to lift the narcotic hold.',
      });
    } catch (e) { return next(e); }
  });

// ---- uploaded prescription files: view/download, accept, reject --------
// Bytes are served ONLY here: authenticated, permission-gated,
// audit-before-reveal, private/no-store. The Firebase storage_path
// and the local path never leave the server; the desk addresses a
// file by its index on the order.
router.get('/customer-app/orders/:id/prescription-files/:index',
  requirePerm('customer_app.orders.view', 'customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const index = Number(req.params.index);
      let files = rxFiles.parsePrescriptionFiles(loaded.order.prescription_files);
      if (!Number.isInteger(index) || index < 0 || index >= files.length) {
        return res.status(404).json({ message: 'Prescription file not found on this order.' });
      }
      // Download on demand if the watcher has not (or could not) yet.
      if (files[index].download_status !== 'downloaded' || !rxFiles.localFilePath(files[index])) {
        const ensured = await rxFiles.ensureLocalPrescriptionFiles(loaded.order);
        files = ensured.files;
      }
      const file = files[index];
      const localPath = rxFiles.localFilePath(file);
      if (!localPath) {
        return res.status(502).json({
          message: 'Prescription file could not be downloaded yet. '
            + 'It stays held — try again, or ask the customer to re-upload.'
            + (file.download_error ? ` (${file.download_error})` : ''),
          code: 'prescription_download_failed',
          download_status: file.download_status || 'pending',
          download_error: file.download_error || null,
        });
      }
      const download = ['1', 'true'].includes(String(req.query.download || '').toLowerCase());
      // Audit BEFORE revealing bytes: if the audit write fails, the
      // prescription is not served (no exceptions). Viewing also
      // stamps prescription_viewed_by/at — accept requires it.
      await svc.auditOrder(actorOf(req), loaded.order,
        download ? 'prescription_file_downloaded' : 'prescription_file_viewed',
        `Prescription file ${index + 1} (${file.file_name}) ${download ? 'downloaded' : 'viewed'} `
        + `by ${req.user?.name || req.user?.id} for order ${loaded.order.reference}`,
        null, {
          reference: loaded.order.reference, file_index: index,
          file_name: file.file_name, content_type: file.content_type,
          viewer_user_id: req.user?.id ?? null,
          viewer_name: req.user?.name || null,
        });
      await pool.query(
        'UPDATE order_requests SET prescription_viewed_by = ?, prescription_viewed_at = NOW(), updated_at = NOW() WHERE id = ?',
        [req.user.id, loaded.order.id]);
      const safeName = String(file.file_name || 'prescription')
        .replace(/[^A-Za-z0-9._-]/g, '_');
      res.set('Content-Type', file.content_type);
      res.set('Content-Disposition',
        `${download ? 'attachment' : 'inline'}; filename="${safeName}"`);
      res.set('Cache-Control', 'private, no-store');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Security-Policy', "sandbox");
      return res.send(fs.readFileSync(localPath));
    } catch (e) { return next(e); }
  });

// Pharmacist accept: the ONLY way a narcotic hold is released —
// uploaded files, typed doctor/patient names, and legacy typed
// references all need it. The acceptor must have viewed the
// prescription themselves (viewed stamp + audit), and every attached
// file must be downloaded — nobody accepts a prescription they could
// not see.
router.post('/customer-app/orders/:id/prescription-accept',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const order = loaded.order;
      const files = rxFiles.parsePrescriptionFiles(order.prescription_files);
      const hasEvidence = files.length > 0
        || svc.hasPrescriptionDetails(order)
        || svc.parseRefs(order.prescription_refs).length > 0;
      if (!hasEvidence) {
        return res.status(422).json({
          message: 'This order has no prescription to accept. Ask the customer to upload it, or record the doctor and patient names first.',
          errors: { prescription_files: ['No prescription on this order.'] },
        });
      }
      if (['delivered', 'rejected', 'cancelled', 'invoiced'].includes(order.status)) {
        return res.status(422).json({
          message: `A prescription cannot be accepted on a ${order.status} order.`,
          errors: { status: [`Order is ${order.status}.`] },
        });
      }
      const status = svc.prescriptionStatusFor(order);
      if (status === 'accepted') {
        return await respondOrder(res, loaded, 200, { already_accepted: true });
      }
      if (Number(order.prescription_viewed_by) !== Number(req.user.id)
        || !order.prescription_viewed_at) {
        return res.status(422).json({
          message: 'View the prescription first — the pharmacist who accepts it must have seen it.',
          code: 'prescription_not_viewed',
          errors: { prescription_files: ['Prescription not viewed by you yet.'] },
        });
      }
      if (files.some((f) => f.download_status !== 'downloaded' || !f.local_path)) {
        return res.status(422).json({
          message: 'Not every prescription file has downloaded yet — view each file before accepting.',
          code: 'prescription_files_unavailable',
          errors: { prescription_files: ['A prescription file is not available yet.'] },
        });
      }
      const wasHeld = svc.prescriptionHoldFor(order, loaded.items);
      const flags = svc.parseFlags(order.desk_flags)
        .filter((f) => !['narcotic_prescription_hold',
          'prescription_pending_review', 'prescription_rejected'].includes(f));
      if (!flags.includes('narcotic_prescription_attached')
        && loaded.items.some((i) => svc.isNarcotic(i))) {
        flags.push('narcotic_prescription_attached');
      }
      await pool.query(
        `UPDATE order_requests SET prescription_status = 'accepted',
           prescription_reviewed_by = ?, prescription_reviewed_at = NOW(),
           prescription_reject_reason = NULL, desk_flags = ?, updated_at = NOW()
         WHERE id = ?`,
        [req.user.id, JSON.stringify(flags), order.id]);
      await svc.auditOrder(actorOf(req), order, 'prescription_accepted',
        `Prescription accepted for ${order.reference} by ${req.user?.name || req.user?.id}`
        + (wasHeld ? ' — narcotic hold lifted' : ''),
        { prescription_status: status, prescription_hold: wasHeld },
        { prescription_status: 'accepted', prescription_hold: false,
          files: files.length,
          prescription_doctor_name: order.prescription_doctor_name || null,
          prescription_patient_name: order.prescription_patient_name || null,
          viewed_by: order.prescription_viewed_by,
          viewed_at: order.prescription_viewed_at });
      const final = await svc.loadCustomerOrder(pool, order.id);
      await syncOrderStatus(final);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// Pharmacist reject: reason required, order returns to (or stays on)
// narcotic hold with the reason visible to desk + customer status.
router.post('/customer-app/orders/:id/prescription-reject',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const order = loaded.order;
      const files = rxFiles.parsePrescriptionFiles(order.prescription_files);
      if (!files.length) {
        return res.status(422).json({
          message: 'This order has no uploaded prescription files to reject.',
          errors: { prescription_files: ['No uploaded prescription files.'] },
        });
      }
      if (['delivered', 'rejected', 'cancelled', 'invoiced'].includes(order.status)) {
        return res.status(422).json({
          message: `A prescription cannot be rejected on a ${order.status} order.`,
          errors: { status: [`Order is ${order.status}.`] },
        });
      }
      const reason = String((req.body || {}).reason || '').trim().slice(0, 1000);
      if (!reason) {
        return res.status(422).json({
          message: 'A reason is required to reject a prescription (the customer is told plainly).',
          errors: { reason: ['A rejection reason is required.'] },
        });
      }
      const status = svc.prescriptionStatusFor(order);
      const flags = svc.parseFlags(order.desk_flags)
        .filter((f) => f !== 'prescription_pending_review');
      if (!flags.includes('prescription_rejected')) flags.push('prescription_rejected');
      await pool.query(
        `UPDATE order_requests SET prescription_status = 'rejected',
           prescription_reviewed_by = ?, prescription_reviewed_at = NOW(),
           prescription_reject_reason = ?, desk_flags = ?, updated_at = NOW()
         WHERE id = ?`,
        [req.user.id, reason, JSON.stringify(flags), order.id]);
      const final = await svc.loadCustomerOrder(pool, order.id);
      await svc.auditOrder(actorOf(req), order, 'prescription_rejected',
        `Prescription rejected for ${order.reference} by ${req.user?.name || req.user?.id}: ${reason}`,
        { prescription_status: status },
        { prescription_status: 'rejected', reason,
          prescription_hold: svc.prescriptionHoldFor(final.order, final.items) });
      await syncOrderStatus(final);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// ---- narcotic prescription hold -------------------------------------------
// Malik policy 2026-12-16: only narcotics require a prescription. A
// narcotic order without one is HELD — it can be reviewed, rejected or
// cancelled, and a prescription can be recorded, but it can never be
// accepted, packed, invoiced or dispatched (i.e. never dispensed)
// until then. The hold is computed live from current product
// classification (svc.prescriptionHoldFor), so legacy orders and
// re-classified products are guarded too.
const HOLD_BLOCKED_TARGETS = ['accepted', 'packing', 'dispatched', 'delivered'];
function sendHoldError(res, order, items) {
  return res.status(422).json({
    message: `Order ${order.reference} is held: `
      + (svc.prescriptionHoldReasonFor(order, items)
        || 'a narcotic is never dispensed without an accepted prescription.'),
    code: 'narcotic_prescription_required',
    errors: { prescription_refs: ['An accepted prescription is required for the narcotic medicine on this order.'] },
    prescription_hold: true,
    prescription_status: svc.prescriptionStatusFor(order),
  });
}

// Record prescription details against a held (or any open) order:
// doctor name + patient name (Malik 2026-12-21, replacing the single
// prescription-reference field; a legacy ref may still be sent by old
// clients and is stored as before). Recording typed details NEVER
// lifts the narcotic hold — the pharmacist must view the prescription
// and explicitly accept it. Audited.
router.post('/customer-app/orders/:id/prescription-refs',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const order = loaded.order;
      if (['delivered', 'rejected', 'cancelled', 'invoiced'].includes(order.status)) {
        return res.status(422).json({
          message: `A prescription cannot be recorded on a ${order.status} order.`,
          errors: { status: [`Order is ${order.status}.`] },
        });
      }
      const body = req.body || {};
      const doctorName = String(body.prescription_doctor_name
        ?? body.doctor_name ?? '').trim().slice(0, 255);
      const patientName = String(body.prescription_patient_name
        ?? body.patient_name ?? '').trim().slice(0, 255);
      const incoming = (Array.isArray(body.refs) ? body.refs : [body.ref])
        .map((r) => String(r || '').trim().slice(0, 500)).filter(Boolean);
      if (Boolean(doctorName) !== Boolean(patientName)) {
        return res.status(422).json({
          message: doctorName
            ? 'Enter the patient name on the prescription.'
            : 'Enter the doctor name on the prescription.',
          errors: {
            [doctorName ? 'prescription_patient_name'
              : 'prescription_doctor_name']: ['Both doctor and patient names are required.'],
          },
        });
      }
      if (!doctorName && !incoming.length) {
        return res.status(422).json({
          message: 'Enter the doctor name and patient name on the prescription.',
          errors: { prescription_doctor_name: ['Doctor and patient names are required.'] },
        });
      }
      const wasHeld = svc.prescriptionHoldFor(order, loaded.items);
      const refs = [...svc.parseRefs(order.prescription_refs)];
      for (const ref of incoming) if (!refs.includes(ref)) refs.push(ref);
      if (refs.length > 10) {
        return res.status(422).json({
          message: 'At most 10 prescription references can be recorded on an order.',
          errors: { ref: ['Too many prescription references.'] },
        });
      }
      const hasFiles = rxFiles.parsePrescriptionFiles(order.prescription_files).length > 0;
      const flags = svc.parseFlags(order.desk_flags);
      const hasNarcotic = loaded.items.some((i) => svc.isNarcotic(i));
      if (hasNarcotic && !flags.includes('narcotic_prescription_attached')) {
        flags.push('narcotic_prescription_attached');
      }
      if (!hasFiles && !flags.includes('prescription_reference_only')) {
        flags.push('prescription_reference_only');
      }
      // The hold flag is NOT removed here: typed details never lift
      // it. Serializer recomputes the live hold from review state.
      const nextDoctor = doctorName || order.prescription_doctor_name || null;
      const nextPatient = patientName || order.prescription_patient_name || null;
      await pool.query(
        `UPDATE order_requests SET prescription_refs = ?, desk_flags = ?,
           prescription_doctor_name = ?, prescription_patient_name = ?,
           prescription_status = ?, updated_at = NOW() WHERE id = ?`,
        [JSON.stringify(refs), JSON.stringify(flags),
          nextDoctor, nextPatient,
          hasFiles || svc.prescriptionStatusFor(order) === 'accepted'
            ? svc.prescriptionStatusFor(order) : 'reference_only',
          order.id]);
      const afterRefs = await svc.loadCustomerOrder(pool, order.id);
      const stillHeld = svc.prescriptionHoldFor(afterRefs.order, afterRefs.items);
      await svc.auditOrder(actorOf(req), order, 'prescription_recorded',
        `Prescription details recorded for ${order.reference} by ${req.user?.name || req.user?.id}`
        + ' (typed details — hold lifts only on pharmacist view + accept)',
        { prescription_refs: svc.parseRefs(order.prescription_refs),
          prescription_doctor_name: order.prescription_doctor_name || null,
          prescription_patient_name: order.prescription_patient_name || null,
          prescription_hold: wasHeld },
        { prescription_refs: refs,
          prescription_doctor_name: nextDoctor,
          prescription_patient_name: nextPatient,
          prescription_hold: stillHeld,
          evidence: hasFiles ? 'files' : (nextDoctor ? 'details_only' : 'reference_only') });
      const final = await svc.loadCustomerOrder(pool, order.id);
      // Relay status writeback (best-effort; never fails the desk action).
      await syncOrderStatus(final);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// ---- line confirmation ----------------------------------------------------
router.patch('/customer-app/orders/:id/lines/:lineId',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      if (!['received', 'under_review', 'accepted'].includes(loaded.order.status)) {
        return res.status(422).json({
          message: `Lines can only be confirmed while received/under review/accepted (current: ${loaded.order.status}).`,
        });
      }
      const lineId = Number(req.params.lineId);
      const item = loaded.items.find((i) => Number(i.id) === lineId);
      if (!item) return res.status(404).json({ message: 'Order line not found' });
      const body = req.body || {};
      const state = String(body.line_state || '').trim().toLowerCase();
      if (!['pending', 'confirmed', 'reduced', 'unavailable', 'substitute'].includes(state)) {
        return res.status(422).json({
          message: 'line_state must be pending, confirmed, reduced, unavailable or substitute.',
          errors: { line_state: ['Invalid line_state.'] },
        });
      }
      let confirmedQty = null;
      if (state === 'reduced') {
        confirmedQty = Number(body.confirmed_qty);
        const ordered = svc.lineQty(item);
        if (!Number.isInteger(confirmedQty) || confirmedQty < 0 || confirmedQty >= ordered) {
          return res.status(422).json({
            message: `confirmed_qty for a reduced line must be a whole number below the ordered quantity (${ordered}).`,
            errors: { confirmed_qty: ['Invalid confirmed_qty for a reduced line.'] },
          });
        }
      } else if (state === 'confirmed' || state === 'substitute') {
        confirmedQty = svc.lineQty(item);
      } else if (state === 'unavailable') {
        confirmedQty = 0;
      }
      const note = body.note === undefined ? (item.line_note || null)
        : (String(body.note || '').trim().slice(0, 1000) || null);
      if (state === 'substitute' && !note) {
        return res.status(422).json({
          message: 'A substitute line needs a note naming the substitute agreed with the customer. No silent substitution.',
          errors: { note: ['Substitute note is required.'] },
        });
      }
      await pool.query(
        'UPDATE order_request_items SET line_state = ?, confirmed_qty = ?, line_note = ?, updated_at = NOW() WHERE id = ?',
        [state, confirmedQty, note, lineId]);
      const reloaded = await svc.loadCustomerOrder(pool, loaded.order.id);
      const totals = await svc.recomputeConfirmedTotal(pool, reloaded.order, reloaded.items);
      await svc.auditOrder(actorOf(req), loaded.order, 'line_confirmed',
        `Line ${lineId} (${item.product_name || item.product_id}) marked ${state} on ${loaded.order.reference}`,
        { line_state: item.line_state, confirmed_qty: item.confirmed_qty },
        { line_id: lineId, line_state: state, confirmed_qty: confirmedQty, note, ...totals });
      const final = await svc.loadCustomerOrder(pool, loaded.order.id);
      // Relay status writeback (best-effort; never fails the desk action).
      await syncOrderStatus(final);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// ---- confirm-call log -------------------------------------------------------
router.post('/customer-app/orders/:id/confirm-call',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const note = String((req.body || {}).note || '').trim().slice(0, 1000) || null;
      await pool.query(
        'UPDATE order_requests SET confirm_call_at = NOW(), confirm_call_by = ?, confirm_call_note = ?, updated_at = NOW() WHERE id = ?',
        [req.user.id, note, loaded.order.id]);
      await svc.auditOrder(actorOf(req), loaded.order, 'confirm_call',
        `Confirmation call logged for ${loaded.order.reference} by ${req.user?.name || req.user.id}`,
        null, { note, confirm_call_by: req.user.id });
      const final = await svc.loadCustomerOrder(pool, loaded.order.id);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// ---- refuse COD -------------------------------------------------------------
router.post('/customer-app/orders/:id/refuse-cod',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const body = req.body || {};
      const addToBlocklist = body.blocklist === true || body.blocklist === 1;
      const reason = String(body.reason || '').trim().slice(0, 1000) || null;
      await pool.query(
        'UPDATE order_requests SET refused_cod = 1, updated_at = NOW() WHERE id = ?',
        [loaded.order.id]);
      if (addToBlocklist && loaded.order.customer_phone) {
        await pool.query(
          `INSERT IGNORE INTO customer_app_blocklist (phone, reason, created_by)
           VALUES (?, ?, ?)`,
          [loaded.order.customer_phone, reason || 'Refused COD', req.user.id]);
      }
      await svc.auditOrder(actorOf(req), loaded.order, 'refused_cod',
        `COD refusal recorded for ${loaded.order.reference}${addToBlocklist ? ' and phone blocklisted' : ''}`,
        null, { reason, blocklisted: addToBlocklist, phone: loaded.order.customer_phone });
      const final = await svc.loadCustomerOrder(pool, loaded.order.id);
      return await respondOrder(res, final);
    } catch (e) { return next(e); }
  });

// ---- status transitions (booker lifecycle) ---------------------------------
const TRANSITIONS = {
  received: ['under_review', 'accepted', 'rejected', 'cancelled'],
  under_review: ['accepted', 'rejected', 'cancelled'],
  accepted: ['packing', 'cancelled'],
  packing: ['cancelled'], // -> invoiced only via convert-to-invoice
  invoiced: ['dispatched', 'delivered'], // pickup: invoiced -> delivered at counter
  dispatched: ['delivered'],
  delivered: [],
  rejected: [],
  cancelled: [],
};

async function transition(req, res, target) {
  const loaded = await loadCustomerOr404(req, res);
  if (!loaded) return undefined;
  const order = loaded.order;
  const reason = String((req.body || {}).reason
    || (req.body || {}).rejected_reason || '').trim();
  if (target === 'rejected' && !reason) {
    return res.status(422).json({
      message: 'A rejection reason is required.',
      errors: { rejected_reason: ['A rejection reason is required.'] },
    });
  }
  if (target === 'dispatched' && order.fulfilment === 'pickup') {
    return res.status(422).json({
      message: 'Pickup orders are not dispatched; mark delivered at collection.',
      errors: { stage: ['Pickup orders cannot be dispatched.'] },
    });
  }
  if (HOLD_BLOCKED_TARGETS.includes(target)
    && svc.prescriptionHoldFor(order, loaded.items)) {
    return sendHoldError(res, order, loaded.items);
  }
  const allowed = TRANSITIONS[order.status] || [];
  if (!allowed.includes(target)) {
    return res.status(422).json({
      message: `Cannot move an order from ${order.status} to ${target}. Allowed from ${order.status}: ${allowed.join(', ') || 'none'}.`,
      errors: { stage: [`Cannot move an order from ${order.status} to ${target}.`] },
    });
  }
  // Pickup orders skip dispatched: invoiced -> delivered at the counter.
  const atColumn = svc.STAGE_AT_COLUMN[target];
  if (target === 'rejected') {
    await pool.query(
      `UPDATE order_requests SET status = 'rejected', rejected_reason = ?,
         rejected_at = NOW(), updated_at = NOW() WHERE id = ?`,
      [reason, order.id]);
  } else if (atColumn) {
    await pool.query(
      `UPDATE order_requests SET status = ?, ${atColumn} = NOW(), updated_at = NOW() WHERE id = ?`,
      [target, order.id]);
  } else {
    await pool.query(
      'UPDATE order_requests SET status = ?, updated_at = NOW() WHERE id = ?',
      [target, order.id]);
  }
  await svc.auditOrder(actorOf(req), order, `status_${target}`,
    `Order ${order.reference} ${order.status} -> ${target}${reason ? `: ${reason}` : ''}`,
    { status: order.status }, { status: target, reason: reason || null });
  const final = await svc.loadCustomerOrder(pool, order.id);
  // Relay status writeback (best-effort; never fails the desk action).
  await syncOrderStatus(final);
  return respondOrder(res, final);
}

for (const [pathName, target] of [
  ['under-review', 'under_review'],
  ['accept', 'accepted'],
  ['reject', 'rejected'],
  ['packing', 'packing'],
  ['dispatched', 'dispatched'],
  ['delivered', 'delivered'],
  ['cancel', 'cancelled'],
]) {
  router.post(`/customer-app/orders/:id/${pathName}`,
    requirePerm('customer_app.orders.manage'),
    async (req, res, next) => {
      try { return await transition(req, res, target); }
      catch (e) { return next(e); }
    });
}
// Generic stage endpoint mirroring the booker desk shape.
router.post('/customer-app/orders/:id/stage',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const stage = String((req.body || {}).stage || '').trim();
      if (!svc.ORDER_STATUSES.includes(stage) || stage === 'invoiced') {
        return res.status(422).json({
          message: 'stage must be a lifecycle stage other than invoiced (use convert-to-invoice).',
          errors: { stage: ['Invalid stage.'] },
        });
      }
      // Pickup: ready-for-pickup is 'invoiced'; delivered straight after.
      return await transition(req, res, stage);
    } catch (e) { return next(e); }
  });

// ---- convert to retail invoice ---------------------------------------------
// Allocate confirmed units across unbatched stock, then non-expired
// batches FEFO — same allocation contract as the booker convert, but
// retail prices/sell_kind from the customer lines. Returns invoice
// items or { shortfall }.
async function allocateRetailItems(orderItems) {
  const productIds = [...new Set(orderItems.map((i) => Number(i.product_id)))];
  const [products] = await pool.query(
    `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds);
  const productById = new Map(products.map((p) => [Number(p.id), p]));
  const [batchRows] = await pool.query(
    `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')})
      ORDER BY expiry_date ASC, id ASC`, productIds).catch(() => [[]]);
  const batchesByProduct = new Map();
  for (const b of batchRows) {
    if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
    batchesByProduct.get(Number(b.product_id)).push(b);
  }
  const stock = await svc.availableStockForProducts(pool, productIds);
  const today = new Date().toISOString().slice(0, 10);

  const shortfall = [];
  const invoiceItems = [];
  for (const item of orderItems) {
    const product = productById.get(Number(item.product_id));
    const qty = svc.lineEffectiveQty(item);
    if (qty <= 0) continue;
    const packSize = Math.max(1, Number(item.pack_size) || Number(product?.pack_size) || 1);
    const totalUnits = item.sell_kind === 'pack' ? qty * packSize : qty;
    const avail = stock.get(Number(item.product_id));
    if (!product || totalUnits > (avail ? avail.available_units : 0)) {
      shortfall.push({
        product_id: item.product_id,
        product_name: item.product_name || product?.name || null,
        requested_units: totalUnits,
        available_units: avail ? avail.available_units : 0,
      });
      continue;
    }
    // Free deal lines snapshot at 0 and stay 0 on the invoice — the
    // sale-invoice API accepts a 0-price line (price >= 0) and stock
    // still moves for the free units.
    const isFree = Number(item.is_free) === 1;
    const snapshot = isFree ? 0 : svc.lineSnapshotPrice(item);
    const unitPrice = item.sell_kind === 'pack'
      ? svc.r4(snapshot / packSize) : snapshot;
    const packPrice = item.sell_kind === 'pack'
      ? snapshot : svc.r2(snapshot * packSize);
    const batches = (batchesByProduct.get(Number(item.product_id)) || [])
      .filter((b) => String(b.expiry_date || '').slice(0, 10) >= today
        && Number(b.quantity) > 0);
    const totalBatched = (batchesByProduct.get(Number(item.product_id)) || [])
      .reduce((s, b) => s + (Number(b.quantity) || 0), 0);
    let remaining = totalUnits;
    const pushItem = (units, batchNumber, expiry) => {
      if (units <= 0) return;
      invoiceItems.push({
        product_id: Number(item.product_id),
        product_name: item.product_name || product?.name || null,
        current_quantity: avail ? avail.available_units : 0,
        pack_size: packSize,
        pack_quantity: svc.r2(units / packSize),
        unit_quantity: units,
        quantity: units,
        pack_price: packPrice,
        price: unitPrice,
        sale_type: 'retail',
        is_custom_price: isFree,
        is_free: isFree,
        deal_id: item.deal_id === null || item.deal_id === undefined
          ? null : Number(item.deal_id),
        deal_title: item.deal_title || null,
        batch_number: batchNumber || null,
        expiry: expiry || null,
      });
    };
    const unbatchedAvailable = Math.max(0, (Number(product.quantity) || 0) - totalBatched);
    const unbatchedTake = Math.min(remaining, unbatchedAvailable);
    pushItem(unbatchedTake, null, null);
    remaining -= unbatchedTake;
    for (const b of batches) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, Number(b.quantity));
      pushItem(take, b.batch_number, String(b.expiry_date).slice(0, 10));
      remaining -= take;
    }
    if (remaining > 0) {
      shortfall.push({
        product_id: item.product_id, product_name: product.name,
        requested_units: totalUnits, available_units: avail.available_units,
      });
    }
  }
  if (shortfall.length) return { shortfall };
  // Two deals can both give the same product free from the same
  // batch: merge those 0-price items into one line (the sale invoice
  // allows one free duplicate per allocation, not two). Titles join
  // so no deal is silently dropped from the record.
  const merged = [];
  for (const item of invoiceItems) {
    const twin = item.is_free
      ? merged.find((m) => m.is_free
        && m.product_id === item.product_id
        && (m.batch_number || null) === (item.batch_number || null))
      : null;
    if (twin) {
      twin.unit_quantity += item.unit_quantity;
      twin.quantity += item.quantity;
      twin.pack_quantity = svc.r2(twin.unit_quantity / twin.pack_size);
      if (item.deal_title && twin.deal_title !== item.deal_title) {
        twin.deal_title = [twin.deal_title, item.deal_title]
          .filter(Boolean).join(' + ');
      }
    } else {
      merged.push(item);
    }
  }
  return { invoiceItems: merged };
}

// Match an existing customers row by normalized phone, else create one
// from the order identity. sale_invoices.customer_id is NOT NULL and
// walk-in credit is (rightly) blocked, so a COD order invoiced before
// payment needs a named customer. This never merges two identities: an
// exact phone match reuses that row; anything else is a new row.
// (Open question for Malik: auto-create vs desk-confirmed link, §5.1.)
async function resolveInvoiceCustomer(order) {
  if (order.customer_id) return Number(order.customer_id);
  const phone = order.customer_phone;
  const variants = [phone];
  if (phone && phone.startsWith('+92')) variants.push(`0${phone.slice(3)}`, phone.slice(1));
  const [rows] = await pool.query(
    `SELECT id FROM customers WHERE phone IN (${variants.map(() => '?').join(',')})
      ORDER BY id ASC LIMIT 1`, variants);
  if (rows.length) return Number(rows[0].id);
  // customers.name is UNIQUE: a second patient with the same name (and a
  // different phone — the phone match above already ran) must not fail
  // conversion. Disambiguate with the phone, then a counter.
  const baseName = (order.customer_name || 'Customer App Customer').slice(0, 200);
  let candidate = baseName;
  for (let n = 1; ; n += 1) {
    const [taken] = await pool.query(
      'SELECT id FROM customers WHERE name = ? LIMIT 1', [candidate]);
    if (!taken.length) break;
    candidate = n === 1 && phone
      ? `${baseName} (${phone})`.slice(0, 255)
      : `${baseName} (${phone || 'customer app'}) #${n}`.slice(0, 255);
  }
  const [ins] = await pool.query(
    'INSERT INTO customers (name, phone, address) VALUES (?, ?, ?)',
    [candidate, phone,
      (order.customer_address || '').slice(0, 255) || null]);
  return ins.insertId;
}

// ---- move to sale invoice (Malik 2026-12-18) ------------------------------
// "Move to Sale Invoice" does NOT create/save an invoice and does NOT
// change the order status. It returns everything the retail sale
// invoice form needs prefilled (customer, products in UNITS, unit
// prices, FEFO batches, delivery fee). The invoice save is the only
// stock/cash event; saving with customer_order_id links the order and
// marks it invoiced/packed (routes/saleInvoices.js). Abandoning the
// form leaves the order exactly as it was. The only write here is
// resolving/creating the named customer row (COD credit needs one;
// walk-in credit is blocked) — no stock, cash or status movement.
const PRE_INVOICE_STATUSES = ['received', 'under_review', 'accepted', 'packing'];

router.post('/customer-app/orders/:id/invoice-prefill',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const order = loaded.order;
      if (order.sale_invoice_id) {
        return res.status(422).json({
          message: `Order ${order.reference} already has a sale invoice. Open the order to see it — a second invoice cannot be created for the same order.`,
          errors: { order: ['Already invoiced.'] },
          sale_invoice_id: order.sale_invoice_id,
        });
      }
      if (svc.prescriptionHoldFor(order, loaded.items)) {
        return sendHoldError(res, order, loaded.items);
      }
      if (!PRE_INVOICE_STATUSES.includes(order.status)) {
        return res.status(422).json({
          message: `Order ${order.reference} is ${order.status} and cannot be moved to a sale invoice.`,
          errors: { order: [`Cannot invoice a ${order.status} order.`] },
        });
      }
      const confirmedItems = loaded.items.filter(
        (i) => svc.lineEffectiveQty(i) > 0 && i.line_state !== 'unavailable');
      if (!confirmedItems.length) {
        return res.status(422).json({
          message: 'No lines to invoice. Mark unavailable lines first, or build the prescription order at the counter.',
          errors: { lines: ['No lines to invoice.'] },
        });
      }
      const allocated = await allocateRetailItems(confirmedItems);
      if (allocated.shortfall) {
        const names = allocated.shortfall
          .map((s) => `${s.product_name || `Product #${s.product_id}`} (need ${s.requested_units} units, have ${s.available_units})`)
          .join(', ');
        return res.status(422).json({
          message: `Not enough stock: ${names}. Reduce the quantity or mark the line unavailable on the order page first.`,
          errors: { stock: ['Not enough stock for this order.'] },
          shortfall: allocated.shortfall,
        });
      }
      const totals = await svc.recomputeConfirmedTotal(pool, order, loaded.items);
      const customerId = await resolveInvoiceCustomer(order);
      if (!order.customer_id) {
        await pool.query(
          'UPDATE order_requests SET customer_id = ?, updated_at = NOW() WHERE id = ?',
          [customerId, order.id]).catch(() => {});
      }
      await svc.auditOrder(actorOf(req), order, 'moved_to_invoice_form',
        `Order ${order.reference} moved to the sale invoice form (not saved yet)`,
        { status: order.status }, { status: order.status, customer_id: customerId });
      return res.json({
        customer_order_id: order.id,
        reference: order.reference,
        status: order.status,
        fulfilment: order.fulfilment,
        payment_method: order.payment_method,
        customer: {
          id: customerId,
          name: order.customer_name || null,
          phone: order.customer_phone || null,
          address: order.customer_address || null,
          area: order.customer_area || null,
          address_label: order.customer_address_label || null,
          address_lat: order.address_lat === null || order.address_lat === undefined
            ? null : Number(order.address_lat),
          address_lng: order.address_lng === null || order.address_lng === undefined
            ? null : Number(order.address_lng),
        },
        delivery_fee: totals.delivery_fee,
        confirmed_subtotal: totals.confirmed_subtotal,
        // Bundle deal discount prefills the invoice discount_amount so
        // the form total equals the order total the customer was
        // promised; free lines already ride at price 0 in items.
        deal_discount: totals.deal_discount,
        coupon_code: totals.coupon_code,
        coupon_discount: totals.coupon_discount,
        // Invoice bill discount = deal + coupon (Phase 3 stacking).
        discount_amount: totals.discount_total,
        applied_deals: svc.parseAppliedDeals(order.applied_deals_json),
        payable_subtotal: totals.payable_subtotal,
        confirmed_total: totals.confirmed_total,
        remarks: `Order ${order.reference} (customer app, ${order.fulfilment})`.slice(0, 255),
        doctor_name: (order.prescription_doctor_name || '').slice(0, 255) || null,
        patient_name: (order.prescription_patient_name
          || order.customer_name || '').slice(0, 255) || null,
        prescription_no: svc.parseRefs(order.prescription_refs)[0] || null,
        patient_address: (order.customer_address || '').slice(0, 500) || null,
        items: allocated.invoiceItems,
      });
    } catch (e) { return next(e); }
  });

router.post('/customer-app/orders/:id/convert-to-invoice',
  requirePerm('customer_app.orders.manage'),
  async (req, res, next) => {
    try {
      const loaded = await loadCustomerOr404(req, res);
      if (!loaded) return undefined;
      const order = loaded.order;
      if (order.sale_invoice_id) {
        // Replay: make sure prescription files are attached to the
        // invoice (idempotent) even if the first convert's attach
        // step was interrupted.
        const attached = await rxFiles.attachPrescriptionFilesToInvoice(
          order, order.sale_invoice_id).catch(() => 0);
        const final = await svc.loadCustomerOrder(pool, order.id);
        // Self-heal the phone's invoice snapshot on replay too.
        await syncOrderStatus(final);
        return await respondOrder(res, final, 200,
          { already_converted: true, prescription_files_attached: attached });
      }
      // Dispensing guard: a held narcotic order never converts, even
      // if it somehow reached accepted/packing (legacy order, product
      // re-classified after import, direct DB edit).
      if (svc.prescriptionHoldFor(order, loaded.items)) {
        return sendHoldError(res, order, loaded.items);
      }
      if (!['accepted', 'packing'].includes(order.status)) {
        return res.status(422).json({
          message: `Only an accepted or packing order can be converted to an invoice (current: ${order.status}).`,
        });
      }
      const confirmedItems = loaded.items.filter(
        (i) => svc.lineEffectiveQty(i) > 0
          && i.line_state !== 'unavailable');
      if (!confirmedItems.length) {
        return res.status(422).json({
          message: 'No confirmed lines to invoice. Confirm lines (or build the prescription order) first.',
          errors: { lines: ['No confirmed lines to invoice.'] },
        });
      }
      const allocated = await allocateRetailItems(confirmedItems);
      if (allocated.shortfall) {
        return res.status(422).json({
          message: 'Not enough stock to convert this order. Confirm stock availability first.',
          errors: { stock: ['Not enough stock to convert this order.'] },
          shortfall: allocated.shortfall,
        });
      }
      // Recompute totals from confirmed lines so the invoice and the
      // order agree to the paisa (delivery fee included in total).
      const totals = await svc.recomputeConfirmedTotal(pool, order, loaded.items);
      const customerId = await resolveInvoiceCustomer(order);
      const body = req.body || {};
      const paymentReceived = body.payment_received === true || body.payment_received === 1;
      const saleBody = {
        customer_id: customerId,
        date: new Date().toISOString().slice(0, 10),
        sale_type: 'retail',
        wholesale_type: 'unit',
        // COD / pay-at-pickup money is collected at delivery/pickup, not
        // at invoice time: credit with 0 received keeps the drawer true
        // (architecture §4.2). Desk may pass payment_received when the
        // customer has already paid at the counter.
        invoice_type: paymentReceived ? 'debit' : 'credit',
        total_receive: paymentReceived ? totals.confirmed_total : 0,
        payment_method: 'cash',
        remarks: `Order ${order.reference} (customer app, ${order.fulfilment})`.slice(0, 255),
        patient_name: (body.patient_name || order.prescription_patient_name
          || order.customer_name || '').slice(0, 255) || null,
        patient_address: (order.customer_address || '').slice(0, 500) || null,
        doctor_name: (body.doctor_name || order.prescription_doctor_name)
          ? String(body.doctor_name || order.prescription_doctor_name).slice(0, 255)
          : null,
        prescription_no: body.prescription_no
          ? String(body.prescription_no).slice(0, 255)
          : (svc.parseRefs(order.prescription_refs)[0] || null),
        delivery_fee: totals.delivery_fee,
        // Deal + coupon discount as the invoice bill discount; free
        // lines are 0-price items. Invoice total then equals the
        // order's confirmed_total to the paisa.
        discount_amount: totals.discount_total,
        idempotency_key: order.idempotency_key,
        items: allocated.invoiceItems,
      };
      const port = Number(process.env.PORT || 3001);
      let saleRes;
      try {
        saleRes = await fetch(`http://127.0.0.1:${port}/api/sale-invoices`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: req.headers.authorization || '',
            ...(req.headers['x-terminal-credential']
              ? { 'X-Terminal-Credential': req.headers['x-terminal-credential'] }
              : {}),
          },
          body: JSON.stringify(saleBody),
          signal: AbortSignal.timeout(60000),
        });
      } catch (e) {
        return res.status(502).json({
          message: `Could not reach the sale-invoice service: ${e.message}`,
        });
      }
      const saleJson = await saleRes.json().catch(() => ({}));
      if (!saleRes.ok) {
        return res.status(saleRes.status).json(saleJson.message
          ? saleJson
          : { message: 'Sale invoice creation failed.', errors: saleJson.errors || {} });
      }
      const invoiceId = Number(saleJson.id);
      if (!invoiceId) {
        return res.status(502).json({ message: 'Sale invoice creation returned no invoice id.' });
      }
      await pool.query(
        'UPDATE sale_invoices SET order_request_id = ? WHERE id = ? AND (order_request_id IS NULL OR order_request_id = ?)',
        [order.id, invoiceId, order.id]).catch(() => {});
      const [upd] = await pool.query(
        `UPDATE order_requests SET sale_invoice_id = ?, customer_id = ?,
           status = 'invoiced', invoiced_at = NOW(), updated_at = NOW()
          WHERE id = ? AND status IN ('accepted', 'packing')`,
        [invoiceId, customerId, order.id]);
      // Attach uploaded prescription files to the invoice through
      // the existing sale_invoice_prescriptions mechanism. The
      // order-level link (sale_invoice_id + prescription_files) is
      // recorded regardless; an attach failure is reported, never
      // silently swallowed, and a convert replay re-attaches.
      let prescriptionFilesAttached = 0;
      let prescriptionAttachError = null;
      try {
        const withFiles = await svc.loadCustomerOrder(pool, order.id);
        prescriptionFilesAttached = await rxFiles.attachPrescriptionFilesToInvoice(
          withFiles.order, invoiceId);
      } catch (e) {
        prescriptionAttachError = e.message;
        console.error('[customer-app] prescription attach to invoice failed:', e.message);
      }
      const final = await svc.loadCustomerOrder(pool, order.id);
      const already = upd.affectedRows === 0
        && Number(final.order.sale_invoice_id) !== invoiceId;
      await svc.auditOrder(actorOf(req), order, 'converted',
        `Order ${order.reference} converted to retail invoice ${saleJson.posted_number || invoiceId}`,
        { status: order.status },
        { status: 'invoiced', sale_invoice_id: invoiceId,
          posted_number: saleJson.posted_number || null,
          confirmed_total: totals.confirmed_total,
          delivery_fee: totals.delivery_fee, customer_id: customerId,
          prescription_files_attached: prescriptionFilesAttached,
          prescription_attach_error: prescriptionAttachError });
      // Relay status writeback (best-effort; never fails the desk action).
      await syncOrderStatus(final);
      return await respondOrder(res, final, already ? 200 : 201,
        { already_converted: already,
          prescription_files_attached: prescriptionFilesAttached,
          ...(prescriptionAttachError
            ? { prescription_attach_error: prescriptionAttachError } : {}) });
    } catch (e) { return next(e); }
  });

module.exports = router;
