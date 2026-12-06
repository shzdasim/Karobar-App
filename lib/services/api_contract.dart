/// Shared API contract between the phone app and the Karobar-App server.
///
/// FROZEN from `~/workspace/karobar-order-booker/api-contract.md`
/// (Stage 1: pairing + auth, verified 2026-12-04, 15/15 on the server
/// side). Every Firestore collection / document / field name and every
/// `/api/booker/` endpoint lives ONLY in this file. No other file in the
/// app may contain a literal collection or field name — everything reads
/// it from here.
///
/// DEVIATION (multi-shop order, 2026-12-04): contract §1/§2 as written
/// are single-project — they name one Firebase project and say the app
/// embeds its config and must refuse any other `project`. That wording
/// is SUPERSEDED: the QR now carries the shop's full Firebase client
/// config, and the mailbox connects to whichever project the scanned QR
/// names. The config object is `firebase` in a v1 QR and `w` in a v2 QR
/// (the live server emits v2/`w` since Stage 2 Firebase; the app
/// accepts either — see QrPayload in the pairing service). No project
/// id is hardcoded anywhere in `lib/`. Claim shape (§3), endpoints
/// (§4), error codes, and PIN/sync semantics are unchanged and still
/// frozen from the contract.
///
/// The one thing NOT in this file is a server base URL: there is none
/// any more. The QR carries the shop's Firebase config, and every
/// phone↔server call travels through that mailbox (Correction 1) — the
/// phone never addresses the shop PC directly, so no address is ever
/// typed, stored, or asked for. [BookerHttpClient] keeps its injected
/// base URL only as the test/loopback fallback; the production transport
/// is [MailboxTransport].
library;

/// Firestore collections (api-contract.md §3). Stage 1 has the pairing
/// claims; Correction 1 (2026-12-05) adds the mailbox API requests — the
/// phone's post-pairing calls travel through Firestore the same way a
/// claim does (phone writes a request doc, the PC watcher answers it).
class MailboxCollections {
  /// Pairing claims (§3). The phone writes a claim document; the PC
  /// watcher answers in the same document with the device token +
  /// business identity.
  static const String pairingClaims = 'booker_pairing_claims';

  /// Mailbox API requests (Correction 1, api-contract.md §3.3). The
  /// phone writes one request document per call (PIN, sync/state,
  /// catalogue, shops, schemes, order requests, new-shop requests,
  /// disconnect); the PC watcher answers in the same document with
  /// the HTTP status + JSON body. One document per call, paginated
  /// calls stay paginated (a full catalogue never fits one document).
  static const String apiRequests = 'booker_api_requests';
}

/// Field names in claim documents (§3.1 request, §3.2 answer).
class MailboxFields {
  // --- claim request (§3.1) ---
  /// The phone's Firebase anonymous auth uid. Must equal the caller's
  /// uid (enforced by Firestore rules).
  static const String uid = 'uid';

  /// The pairing code: the QR `c` value, or the 6-digit manual code.
  static const String code = 'code';

  /// Phone-generated stable device id (UUID stored on the phone).
  static const String deviceId = 'device_id';

  /// Human-readable phone name (optional, shown to the admin).
  static const String deviceName = 'device_name';

  /// Must be exactly `"pending"` on create (enforced by rules).
  static const String status = 'status';

  /// Firestore serverTimestamp on create.
  static const String createdAt = 'created_at';

  // --- claim answer (§3.2, written by the watcher) ---
  /// The phone's only server credential: `<id>|<64 hex chars>`.
  /// Never log it, never put it in a QR.
  static const String deviceToken = 'device_token';

  /// Server-side pairing row id (display/support only).
  static const String pairingId = 'pairing_id';

  /// The booker this phone is paired to (map: id, name, email).
  static const String booker = 'booker';
  static const String bookerId = 'id';
  static const String bookerName = 'name';
  static const String bookerEmail = 'email';

  /// Business name, shown on the ready screen.
  static const String businessName = 'business_name';

  /// Plain-language access list (list of strings).
  static const String scope = 'scope';

  /// What the app can never do (list of strings).
  static const String scopeDoesNotInclude = 'scope_does_not_include';

  /// Firestore serverTimestamp when the watcher answered.
  static const String pairedAt = 'paired_at';

  /// Failure only: one of [ClaimErrorCodes].
  static const String error = 'error';

  /// Failure only: booker-facing message from the watcher.
  static const String message = 'message';

  // --- mailbox API request (§3.3, Correction 1) ---
  /// The request type: one of [MailboxRequestTypes] (e.g. `sync_state`,
  /// `catalogue`, `order_submit`). The watcher dispatches on it.
  static const String type = 'type';

  /// The phone's device token in a request document — the same
  /// [deviceToken] field as the claim answer above (`<id>|<64 hex>`):
  /// the watcher loopbacks to the HTTP endpoints as this phone with
  /// it. Readable only by its own uid (Firestore rules), never
  /// logged.

  /// Query parameters for GET requests (all values strings).
  /// For single-order calls this carries the order `id`.
  static const String params = 'params';

  /// POST/PUT JSON body for the call (the HTTP shape exactly).
  static const String body = 'body';

  /// Answer only: the HTTP status the loopback returned (200, 201,
  /// 401, 422, 409, …). The phone maps it exactly like an HTTP
  /// response — a 422 wrong PIN is a normal answer, not a transport
  /// failure.
  static const String httpStatus = 'http_status';

  /// Firestore serverTimestamp on update (mailbox helper only).
  static const String updatedAt = 'updated_at';
}

/// Mailbox API request types (§3.3, Correction 1). Each type maps to one
/// `/api/booker/` HTTP endpoint on the server side (the watcher loopbacks
/// to it); the phone sends `params` (query) and/or `body` (POST/PUT JSON)
/// in the HTTP shape exactly.
class MailboxRequestTypes {
  /// GET /api/booker/sync/state — version stamps.
  static const String syncState = 'sync_state';

  /// POST /api/booker/auth/pin — `{ pin_code }`.
  static const String pinVerify = 'pin_verify';

  /// GET /api/booker/catalogue — paginated, `params` are the query.
  static const String catalogue = 'catalogue';

  /// GET /api/booker/shops — paginated, `params` are the query.
  static const String shops = 'shops';

  /// GET /api/booker/schemes.
  static const String schemes = 'schemes';

  /// POST /api/booker/order-requests — `body` is the submit payload.
  static const String orderSubmit = 'order_submit';

  /// GET /api/booker/order-requests — paginated, `params` are the query.
  static const String orderList = 'order_list';

  /// GET /api/booker/order-requests/:id — `params.id` is the order id.
  static const String orderGet = 'order_get';

  /// PUT /api/booker/order-requests/:id — `params.id`, `body` the edit.
  static const String orderEdit = 'order_edit';

  /// POST /api/booker/order-requests/:id/cancel — `params.id`.
  static const String orderCancel = 'order_cancel';

  /// POST /api/booker/shops — `body` is the new-shop request.
  static const String shopCreate = 'shop_create';

  /// POST /api/booker/pairing/disconnect.
  static const String disconnect = 'disconnect';

  // --- Phase 2: Field Force GPS Tracking & Visits ---
  static const String trackingSessionStart = 'tracking_session_start';
  static const String trackingSessionHeartbeat = 'tracking_session_heartbeat';
  static const String trackingSessionStop = 'tracking_session_stop';
  static const String trackingPoint = 'tracking_point';
  static const String trackingPointsBatch = 'tracking_points_batch';
  static const String trackingTerritories = 'tracking_territories';
  static const String trackingPointsList = 'tracking_points_list';
  static const String visitCheckin = 'visit_checkin';
  static const String visitCheckout = 'visit_checkout';
  static const String visitsList = 'visits_list';
}

/// Claim / answer status values (§3).
class MailboxStatus {
  /// Claim written, waiting for the watcher.
  static const String pending = 'pending';

  /// Watcher is working on the claim (database work in progress).
  /// NOT a terminal state: the phone must keep waiting for `paired`
  /// or `failed`. Waking on this state fails a pairing that is about
  /// to succeed (real-phone bug, 2026-12-05).
  static const String processing = 'processing';

  /// Watcher accepted the claim: device token + identity in the doc.
  static const String paired = 'paired';

  /// Watcher refused the claim: `error` + `message` in the doc.
  static const String failed = 'failed';

  /// Mailbox API answer (Correction 1): the watcher ran the request
  /// through the HTTP endpoints and wrote the result back —
  /// `http_status` + `body` in the doc. Terminal, like `paired`.
  /// A 4xx/5xx HTTP answer is still `done` (the phone maps the HTTP
  /// status exactly like an HTTP response); only a watcher-side
  /// failure is `failed`.
  static const String done = 'done';
}

/// Claim error codes (§3.2) — the exact values the watcher writes.
class ClaimErrorCodes {
  /// Missing code or device id (a bug in the request).
  static const String invalidClaim = 'invalid_claim';

  /// Code not recognised (wrong code, or from another business).
  static const String invalidCode = 'invalid_code';

  /// Code was already used (single-use).
  static const String alreadyClaimed = 'already_claimed';

  /// Code is past its 10-minute life.
  static const String expired = 'expired';

  /// This device_id already has an active pairing — Disconnect first.
  static const String deviceAlreadyPaired = 'device_already_paired';

  /// The booker account is inactive.
  static const String bookerInactive = 'booker_inactive';

  /// The shop server could not process the claim.
  static const String serverError = 'server_error';
}

/// REST endpoints (api-contract.md §4). Base path `/api/booker/`.
/// Phone endpoints (§4.2) use the device token; desk endpoints (§4.1)
/// use the admin web token — the phone never calls desk endpoints.
class BookerApi {
  // --- phone endpoints (§4.2, device token) ---
  /// POST — the phone unpairs itself. `{ disconnected: true }`.
  static const String pairingDisconnect = '/api/booker/pairing/disconnect';

  /// POST `{ pin_code }` — verify the desk-issued PIN.
  /// 200 `{ valid: true, booker: {...} }`; wrong PIN 422;
  /// 5 wrong in 2 min → 429.
  static const String authPin = '/api/booker/auth/pin';

  /// GET — version stamps. Stage 1 proves the call authenticates and
  /// the stamps are stable; Stage 2 implements the deltas.
  static const String syncState = '/api/booker/sync/state';

  /// GET — paginated catalogue (Stage 2, implemented, verified 84/84).
  /// `?page=&per_page=` (default 25, max 100), `?search=&category_id=`
  /// `&in_stock=1&customer_id=&since=&updated_since=`.
  static const String catalogue = '/api/booker/catalogue';

  /// GET — the booker's assigned shops + own pending requests (Stage 2).
  static const String shops = '/api/booker/shops';

  /// GET — trade schemes applicable to the booker's shops (Stage 2).
  static const String schemes = '/api/booker/schemes';

  /// POST / GET / PUT / cancel — order requests (Stage 2). The phone
  /// NEVER creates an invoice or deducts stock through these.
  static const String orderRequests = '/api/booker/order-requests';

  /// POST — new-shop request (Stage 2): creates a pending customer +
  /// a `shop_approval_requests` row; the shop joins the route only
  /// after manager approval. 201 new/pending, 200 already exists.
  static const String createShop = '/api/booker/shops';

  // --- Phase 2: Field Force GPS Tracking & Visits ---
  static const String trackingSessionsStart =
      '/api/booker/tracking/sessions/start';
  static const String trackingSessionsHeartbeat =
      '/api/booker/tracking/sessions/heartbeat';
  static const String trackingSessionsStop =
      '/api/booker/tracking/sessions/stop';
  static const String trackingPoints = '/api/booker/tracking/points';
  static const String trackingPointsBatch =
      '/api/booker/tracking/points/batch';
  static const String trackingTerritories =
      '/api/booker/tracking/territories';
  static const String visitsCheckIn = '/api/booker/visits/check-in';
  static const String visitsCheckOut = '/api/booker/visits/check-out';
  static const String visits = '/api/booker/visits';

  // --- desk endpoints (§4.1, admin web token — reference only) ---
  static const String deskBookers = '/api/booker/bookers';
  static const String deskPairingGenerate = '/api/booker/pairing/generate';
  static const String deskPairingStatus = '/api/booker/pairing/status';
  static const String deskPairingRevoke = '/api/booker/pairing/revoke';
  static const String deskAudit = '/api/booker/audit';

  /// Operator-PIN endpoint the desk uses to set a booker's PIN
  /// (module `booker`). The phone never calls it.
  static const String operatorPinAssign = '/api/operator-pins/assign';
}

/// Stage 2+ endpoints (api-contract.md §4.3) — IMPLEMENTED in Stage 2
/// (2026-12-05, verified 84/84). The canonical constants now live in
/// [BookerApi] above; these aliases stay so older references keep
/// compiling. Do not add new literals elsewhere.
class BookerApiStage2 {
  /// GET catalogue (Stage 2 — built).
  static const String catalogue = BookerApi.catalogue;

  /// GET assigned shops (Stage 2 — built).
  static const String shops = BookerApi.shops;

  /// GET trade schemes (Stage 2 — built).
  static const String schemes = BookerApi.schemes;

  /// Order requests (Stage 2 — built; P3 wires the phone flow).
  static const String orderRequests = BookerApi.orderRequests;

  /// Desk order queue (Stage 2 — built; desk API only).
  static const String deskOrderRequests = '/api/booker/desk/order-requests';
}

/// Error codes surfaced to the booker. Claim codes are the exact server
/// values ([ClaimErrorCodes]); the rest are phone-side states.
class BookerErrorCodes {
  /// QR / code expired (watcher `expired`, or the QR `e` already passed).
  static const String codeExpired = ClaimErrorCodes.expired;

  /// QR from an older Karobar-App that carries no `firebase` object
  /// (multi-shop, 2026-12-04). The desk must generate a fresh QR.
  static const String qrOutdated = 'qr_outdated';

  /// QR not a Karobar-App pairing code, or watcher `invalid_code`.
  static const String codeInvalid = ClaimErrorCodes.invalidCode;

  /// Watcher `already_claimed` — code already used (single-use).
  static const String codeAlreadyClaimed = ClaimErrorCodes.alreadyClaimed;

  /// Watcher `device_already_paired` — Disconnect first, then pair again.
  static const String alreadyPaired = ClaimErrorCodes.deviceAlreadyPaired;

  /// Watcher `booker_inactive`.
  static const String bookerInactive = ClaimErrorCodes.bookerInactive;

  /// Watcher `server_error`, or the HTTP call failed server-side.
  static const String serverError = ClaimErrorCodes.serverError;

  /// Phone-side: the shop computer / server could not be reached.
  static const String serverUnreachable = 'server_unreachable';

  /// Phone-side: connecting to the shop's Firebase mailbox failed
  /// (init or anonymous sign-in). The PairingFailure message for
  /// this code is the SPECIFIC cause (see MailboxConnectFailure in
  /// mailbox_failure.dart), never the generic "could not reach" line.
  static const String mailboxConnectFailed = 'mailbox_connect_failed';

  /// Phone-side: no connection right now.
  static const String offline = 'offline';

  /// Wrong PIN (HTTP 422).
  static const String pinWrong = 'pin_wrong';

  /// Too many wrong PINs (HTTP 429, or the local demo lockout).
  static const String pinLocked = 'pin_locked';

  /// Device token rejected (HTTP 401) — sign out and wipe cached data.
  static const String sessionExpired = 'session_expired';

  /// No server address is configured (transport not set up yet).
  /// LEGACY — the HTTP client ([BookerHttpClient]) raises this when
  /// its base URL is empty. The production transport is the mailbox
  /// ([MailboxTransport], Correction 1), which needs no address and
  /// never raises this code; it survives only as the dead fallback
  /// for the HTTP client and its tests.
  static const String transportNotConfigured = 'server_address_not_set';

  /// Server rejected the request data (HTTP 422). Field errors, when
  /// the server sends them, travel on the failure's `errors` map.
  static const String validationFailed = 'validation_failed';

  /// The server's price moved since the phone synced (HTTP 409 with
  /// `price_conflicts`). No order was created; the booker decides.
  static const String priceConflict = 'price_conflict';

  /// Same idempotency key reused with a different payload (HTTP 409
  /// with `payload_mismatch: true`). The original order stands.
  static const String payloadMismatch = 'payload_mismatch';

  /// Too many requests (HTTP 429) — retry after the wait, if given.
  static const String rateLimited = 'rate_limited';

  /// The requested record does not exist or is not on this booker's
  /// route (HTTP 404).
  static const String notFound = 'not_found';

  /// Sync failed.
  static const String syncFailed = 'sync_failed';
}
