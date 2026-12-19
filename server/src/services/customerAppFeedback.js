// City Pharmacy customer app — feedback / complaints (Phase 4;
// Android Submit tries this relay first, WhatsApp is the fallback,
// Malik 2026-12-18).
//
// Reachability decision (honest architecture): the customer phone
// can NEVER call the shop PC's HTTP API — the PC is on the shop LAN
// and the whole customer channel rides the Firestore relay (orders,
// OTP, status). So feedback rides the relay too, exactly like an
// order: the app creates a `customer_feedback` doc
// { relay_status: 'pending', uid, phone, name?, category, rating?,
//   message, order_reference?, created_at }
// (firestore.rules: registered + phone-verified, phone must equal
// the verified phone), the PC watcher imports it into
// customer_app_feedback and stamps the doc imported/failed, and the
// desk reads it on the Online Orders page. WhatsApp stays the
// instant channel: whatsapp_phone is already published in the
// profile and the app can deep-link it.
//
// The authenticated POST /api/customer-app/feedback route exists for
// desk-entered feedback (a phone-in complaint typed by staff) and
// tests — it is NOT a public endpoint and the app must not use it.
'use strict';

const CATEGORIES = ['feedback', 'complaint', 'suggestion', 'other'];
const STATUSES = ['new', 'read', 'resolved'];
const MAX_MESSAGE = 2000;

class FeedbackError extends Error {
  constructor(message, field = 'message') {
    super(message);
    this.status = 422;
    this.code = 'feedback_invalid';
    this.errors = { [field]: [message] };
  }
}

// Whitelist-clean one feedback payload (relay doc body or desk POST).
// Throws FeedbackError on anything the desk should never store.
function normalizeFeedback(raw, { normalizePhone } = {}) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const message = String(b.message || '').trim().slice(0, MAX_MESSAGE);
  if (!message) throw new FeedbackError('Write your feedback first.');
  const category = String(b.category || 'feedback').trim().toLowerCase();
  if (!CATEGORIES.includes(category)) {
    throw new FeedbackError(
      `category must be one of: ${CATEGORIES.join(', ')}.`, 'category');
  }
  let rating = null;
  if (b.rating !== undefined && b.rating !== null && b.rating !== '') {
    rating = Number(b.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new FeedbackError('Rating must be 1 to 5 stars.', 'rating');
    }
  }
  const rawPhone = b.phone ?? b.customer_phone ?? null;
  let phone = null;
  if (rawPhone) {
    phone = normalizePhone ? normalizePhone(rawPhone) : String(rawPhone).trim();
    if (!phone) {
      throw new FeedbackError(
        'A valid Pakistani mobile number is required.', 'phone');
    }
  }
  return {
    customer_name: String(b.name ?? b.customer_name ?? '').trim().slice(0, 255) || null,
    customer_phone: phone,
    category,
    rating,
    message,
    order_reference: String(b.order_reference || '').trim().slice(0, 64) || null,
  };
}

function serializeFeedback(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    customer_name: row.customer_name ?? null,
    customer_phone: row.customer_phone ?? null,
    category: row.category || 'feedback',
    rating: row.rating === null || row.rating === undefined
      ? null : Number(row.rating),
    message: row.message,
    order_reference: row.order_reference ?? null,
    status: row.status || 'new',
    source: row.source || 'relay',
    read_by: row.read_by ?? null,
    read_at: row.read_at ?? null,
    created_at: row.created_at ?? null,
  };
}

// Import one relay feedback doc (watcher). Idempotent on relay_doc_id:
// a replay returns the existing row with already_submitted=true.
async function importFeedback(db, data, { normalizePhone } = {}) {
  const docId = data?.doc_id ? String(data.doc_id).slice(0, 128) : null;
  if (docId) {
    const [existing] = await db.query(
      'SELECT * FROM customer_app_feedback WHERE relay_doc_id = ? LIMIT 1',
      [docId]);
    if (existing.length) {
      return { feedback: serializeFeedback(existing[0]), already_submitted: true };
    }
  }
  const value = normalizeFeedback(data, { normalizePhone });
  const [ins] = await db.query(
    `INSERT INTO customer_app_feedback
       (relay_doc_id, uid, customer_name, customer_phone, category,
        rating, message, order_reference, status, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', 'relay')`,
    [docId, data?.uid ? String(data.uid).slice(0, 128) : null,
      value.customer_name, value.customer_phone, value.category,
      value.rating, value.message, value.order_reference]);
  const [[row]] = await db.query(
    'SELECT * FROM customer_app_feedback WHERE id = ? LIMIT 1',
    [ins.insertId]);
  return { feedback: serializeFeedback(row), already_submitted: false };
}

module.exports = {
  CATEGORIES,
  STATUSES,
  MAX_MESSAGE,
  FeedbackError,
  normalizeFeedback,
  serializeFeedback,
  importFeedback,
};
