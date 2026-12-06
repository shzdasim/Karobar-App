import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'api_contract.dart';
import 'booker_http.dart';
import 'mailbox_service.dart';

/// Mailbox transport (Correction 1, 2026-12-05) — the production
/// transport for every phone↔server call.
///
/// The phone NEVER types, stores, or is asked for a server address.
/// Instead every call travels through the shop's Firebase mailbox the
/// same way pairing already does (api-contract.md §3.3): the phone
/// writes one request document to `booker_api_requests` and the PC
/// watcher answers it in the same document, by loopback to the
/// existing `/api/booker/` HTTP endpoints with the phone's own device
/// token. Auth, validation, pricing, idempotency, audit and error
/// shapes are therefore exactly the HTTP ones — this class only
/// changes HOW the bytes travel, never what they mean.
///
/// It extends [BookerHttpClient] on purpose, so nothing else changes:
/// [PairingService] (locked) keeps holding a [BookerHttpClient], PIN
/// verification, disconnect, [SyncService] and [BookerApiClient] all
/// keep calling the same methods with the same signatures, and the
/// same [BookerHttpFailure] codes come back. Only the network layer
/// is overridden — every method below replays its HTTP twin over the
/// mailbox and maps the watcher's `http_status` + `body` through the
/// shared [BookerHttpClient.failureForStatus], so the two transports
/// can never disagree about what a 401/422/409 means. The HTTP
/// responses the callers expect (`postJsonStatus` / `putJsonStatus`
/// return an [http.Response]) are rebuilt from the watcher's answer
/// (`Response(jsonEncode(body), httpStatus)`).
///
/// Identity comes only through the pairing layer's existing public
/// surface: [deviceToken] / [deviceId] are the locked
/// [PairingService]'s `deviceToken()` / `deviceId()` (passed in as
/// callbacks by `main.dart` / `AppState` — no locked file was changed
/// to expose anything new). The anonymous uid comes from the mailbox
/// itself ([MailboxService.anonymousUid]).
///
/// Constraints (inherited from Firestore, not this class):
/// - One document holds at most 1 MiB. Catalogue/order calls stay
///   paginated (a page is ~40 KB); a full catalogue in one request
///   would not fit and is never attempted — the pull is page by page,
///   exactly as over HTTP. The watcher refuses an over-large answer
///   with `response_too_large` instead of writing it.
/// - The watcher answers in seconds while the shop PC is online. If
///   the PC is off, the request waits safely in Firebase and is
///   answered when the PC comes back — but the phone still bounds its
///   wait ([responseTimeout], default 60 s) and reports
///   `server_unreachable`, exactly like an HTTP timeout. A timed-out
///   order submit is safe to check by idempotency key
///   ([BookerApiClient.findOrderByIdempotencyKey]) — the retry
///   reuses the same key, so the server can never duplicate it.
/// - The device token travels in the request document, readable only
///   by its own anonymous uid (Firestore rules — the same exposure as
///   the token in a pairing-claim answer). It is never logged.
class MailboxTransport extends BookerHttpClient {
  MailboxTransport({
    required this.mailbox,
    required this.deviceToken,
    required this.deviceId,
    this.responseTimeout = const Duration(seconds: 60),
  }) : super(baseUrl: '');

  final MailboxService mailbox;

  /// The paired phone's device token (`<id>|<64 hex>`), or null when
  /// not paired. Read through the pairing layer's public surface.
  final Future<String?> Function() deviceToken;

  /// The phone's stable device id (UUID in secure storage). Read
  /// through the pairing layer's public surface.
  final Future<String> Function() deviceId;

  /// How long one request waits for the watcher to answer before it
  /// reports `server_unreachable`. The watcher normally answers in
  /// seconds; 60 s covers a slow PC without letting a tap hang.
  final Duration responseTimeout;

  /// No address is ever needed — the mailbox IS the transport.
  /// (The HTTP base class reports false when its base URL is empty;
  /// that state no longer exists on this transport.)
  @override
  bool get isConfigured => true;

  /// No-op: there is no server address any more, so there is nothing
  /// to set. Kept so the shared client can be swapped in place.
  @override
  void setBaseUrl(String url) {
    // Intentionally empty — Correction 1 removed the address.
  }

  /// One mailbox round trip. Returns the watcher's HTTP status + JSON
  /// body, whatever the status — the caller maps it exactly like an
  /// HTTP response (a 422 wrong PIN is a normal answer, not a
  /// transport failure). Throws [BookerHttpFailure] only when the
  /// mailbox itself could not be used (`server_unreachable` when the
  /// mailbox is offline / the watcher does not answer in time,
  /// `session_expired` when there is no device token, `server_error`
  /// when the watcher could not process the request).
  ///
  /// No other exception ever escapes: the Firestore gateway throws
  /// raw platform errors (e.g. `permission-denied` when the shop's
  /// project never got the `booker_api_requests` rules — every
  /// mailbox call then fails at the write, before the watcher can
  /// answer). Callers only catch [BookerHttpFailure]/[PairingFailure],
  /// so a raw escape used to leave the PIN screen stuck with 4 filled
  /// dots and the Add Shop / Sync screens on their generic fallbacks
  /// (2026-12-05, real phone on karobar-app-de9cc). [_rawErrorMessage]
  /// turns those into a diagnosable failure instead.
  Future<({int status, Map<String, dynamic> body})> _request({
    required String type,
    Map<String, String> params = const {},
    Map<String, dynamic> body = const {},
    String? tokenOverride,
  }) async {
    try {
      return await _requestInner(
        type: type,
        params: params,
        body: body,
        tokenOverride: tokenOverride,
      );
    } on BookerHttpFailure {
      rethrow;
    } catch (e) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        _rawErrorMessage(e),
      );
    }
  }

  /// Plain-language cause for a raw (non-HTTP) failure from the
  /// mailbox layer. A denied write means the shop's Firebase project
  /// is missing the `booker_api_requests` rules — the desk publishes
  /// them in the Firebase console and the calls start working.
  static String _rawErrorMessage(Object e) {
    if (e.toString().contains('permission-denied')) {
      return 'The shop’s mailbox refused the request. The shop’s '
          'Firebase rules need the latest update — ask the order desk '
          'to publish the updated rules in the Firebase console, then '
          'try again.';
    }
    return 'The shop computer could not process the request. Try again.';
  }

  Future<({int status, Map<String, dynamic> body})> _requestInner({
    required String type,
    Map<String, String> params = const {},
    Map<String, dynamic> body = const {},
    String? tokenOverride,
  }) async {
    final availability = await mailbox.ensureOnline();
    if (availability != MailboxAvailability.online) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        "Could not reach the shop's mailbox. Check the connection and "
        'try again.',
      );
    }
    final uid = mailbox.anonymousUid;
    if (uid == null || uid.isEmpty) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'Could not sign in to the mailbox. Try again.',
      );
    }
    final token = tokenOverride != null && tokenOverride.isNotEmpty
        ? tokenOverride
        : await deviceToken();
    if (token == null || token.isEmpty) {
      throw BookerHttpFailure(
        BookerErrorCodes.sessionExpired,
        'Your session expired. Sign in again to continue.',
        status: 401,
      );
    }
    final deviceIdValue = await deviceId();
    final request = <String, dynamic>{
      MailboxFields.uid: uid,
      MailboxFields.deviceId: deviceIdValue,
      MailboxFields.deviceToken: token,
      MailboxFields.type: type,
      MailboxFields.params: params,
      MailboxFields.body: body,
      MailboxFields.status: MailboxStatus.pending,
    };
    late final String requestId;
    try {
      requestId = await mailbox.gateway.writeDocument(
        MailboxCollections.apiRequests,
        request,
      );
    } on TimeoutException {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'The shop computer did not answer. Check the connection and '
        'try again.',
      );
    } on StateError {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        "Could not reach the shop's mailbox. Check the connection and "
        'try again.',
      );
    }
    // Wait for a TERMINAL state only — `processing` means the watcher
    // is doing the database work, not that it is done (same rule as
    // pairing claims: waking on `processing` fails a request that is
    // about to succeed).
    final Map<String, dynamic>? answer;
    try {
      answer = await mailbox.gateway
          .watchDocument(MailboxCollections.apiRequests, requestId)
          .firstWhere(
            (doc) =>
                doc != null &&
                (doc[MailboxFields.status] == MailboxStatus.done ||
                    doc[MailboxFields.status] == MailboxStatus.failed),
            orElse: () => null,
          )
          .timeout(responseTimeout, onTimeout: () => null);
    } on StateError {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        "Could not reach the shop's mailbox. Check the connection and "
        'try again.',
      );
    }
    if (answer == null) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'The shop computer did not answer. Check the connection and '
        'try again.',
      );
    }
    final status = answer[MailboxFields.status]?.toString() ?? '';
    if (status == MailboxStatus.failed) {
      final message = answer[MailboxFields.message]?.toString() ?? '';
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        message.isNotEmpty
            ? message
            : 'The shop computer could not process the request. '
                  'Try again.',
      );
    }
    if (status != MailboxStatus.done) {
      throw BookerHttpFailure(
        BookerErrorCodes.serverError,
        'The shop computer could not process the request. Try again.',
      );
    }
    final rawStatus = answer[MailboxFields.httpStatus];
    final httpStatus = rawStatus is int
        ? rawStatus
        : int.tryParse(rawStatus?.toString() ?? '') ?? 500;
    final rawBody = answer[MailboxFields.body];
    final bodyMap = rawBody is Map
        ? Map<String, dynamic>.from(rawBody)
        : <String, dynamic>{};
    return (status: httpStatus, body: bodyMap);
  }

  /// Rebuilds the [http.Response] the HTTP twin would have returned,
  /// so callers that branch on the raw status (201 vs 200, 409 vs
  /// 422) keep working unchanged.
  (http.Response, Map<String, dynamic>) _asResponse(
    ({int status, Map<String, dynamic> body}) result,
  ) => (http.Response(jsonEncode(result.body), result.status), result.body);

  @override
  Future<PinVerification> verifyPin({
    required String deviceToken,
    required String pin,
  }) async {
    final result = await _request(
      type: MailboxRequestTypes.pinVerify,
      body: {'pin_code': pin},
      tokenOverride: deviceToken,
    );
    if (result.status == 200) {
      final booker = result.body['booker'];
      final bookerMap = booker is Map
          ? Map<String, dynamic>.from(booker)
          : const {};
      return PinVerification(
        valid: result.body['valid'] == true,
        bookerId: bookerMap['id'] is int ? bookerMap['id'] as int : null,
        bookerName: bookerMap['name']?.toString(),
        bookerEmail: bookerMap['email']?.toString(),
      );
    }
    if (result.status == 422) {
      return PinVerification(valid: false);
    }
    if (result.status == 429) {
      return PinVerification(
        valid: false,
        locked: true,
        retryAfterSeconds: BookerHttpClient.waitSecondsFromMessage(
          result.body['message']?.toString(),
        ),
      );
    }
    throw BookerHttpClient.failureForStatus(
      statusCode: result.status,
      body: result.body,
      fallback: 'PIN check failed.',
    );
  }

  @override
  Future<SyncStateStamps> fetchSyncState({required String deviceToken}) async {
    final result = await _request(
      type: MailboxRequestTypes.syncState,
      tokenOverride: deviceToken,
    );
    if (result.status == 200) {
      return SyncStateStamps.fromJson(result.body);
    }
    throw BookerHttpClient.failureForStatus(
      statusCode: result.status,
      body: result.body,
      fallback: 'Could not reach the shop computer.',
    );
  }

  @override
  Future<Map<String, dynamic>> getJson(
    String path,
    String deviceToken, {
    Map<String, String>? query,
  }) async {
    final route = _getRoute(path);
    final result = await _request(
      type: route.type,
      params: {...?query, ...route.params},
      tokenOverride: deviceToken,
    );
    if (result.status == 200) return result.body;
    throw BookerHttpClient.failureForStatus(
      statusCode: result.status,
      body: result.body,
      fallback: 'Could not reach the shop computer.',
    );
  }

  @override
  Future<(http.Response, Map<String, dynamic>)> postJsonStatus(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    final route = _postRoute(path);
    final result = await _request(
      type: route.type,
      params: route.params,
      body: body,
      tokenOverride: deviceToken,
    );
    return _asResponse(result);
  }

  @override
  Future<(http.Response, Map<String, dynamic>)> putJsonStatus(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    final route = _putRoute(path);
    final result = await _request(
      type: route.type,
      params: route.params,
      body: body,
      tokenOverride: deviceToken,
    );
    return _asResponse(result);
  }

  @override
  Future<void> disconnect({required String deviceToken}) async {
    final result = await _request(
      type: MailboxRequestTypes.disconnect,
      tokenOverride: deviceToken,
    );
    if (result.status == 200) return;
    throw BookerHttpClient.failureForStatus(
      statusCode: result.status,
      body: result.body,
      fallback: 'Could not reach the shop computer.',
    );
  }

  /// Maps a GET path to its mailbox request type (+ any id param).
  ({String type, Map<String, String> params}) _getRoute(String path) {
    if (path == BookerApi.syncState) {
      return (type: MailboxRequestTypes.syncState, params: const {});
    }
    if (path == BookerApi.catalogue) {
      return (type: MailboxRequestTypes.catalogue, params: const {});
    }
    if (path == BookerApi.shops) {
      return (type: MailboxRequestTypes.shops, params: const {});
    }
    if (path == BookerApi.schemes) {
      return (type: MailboxRequestTypes.schemes, params: const {});
    }
    if (path == BookerApi.orderRequests) {
      return (type: MailboxRequestTypes.orderList, params: const {});
    }
    if (path == BookerApi.trackingTerritories) {
      return (type: MailboxRequestTypes.trackingTerritories, params: const {});
    }
    if (path == BookerApi.trackingPoints) {
      return (type: MailboxRequestTypes.trackingPointsList, params: const {});
    }
    if (path == BookerApi.visits) {
      return (type: MailboxRequestTypes.visitsList, params: const {});
    }
    final orderId = _orderIdFrom(path);
    if (orderId != null) {
      return (type: MailboxRequestTypes.orderGet, params: {'id': orderId});
    }
    throw BookerHttpFailure(
      BookerErrorCodes.serverError,
      'This request cannot be sent through the mailbox.',
    );
  }

  /// Maps a POST path to its mailbox request type (+ any id param).
  ({String type, Map<String, String> params}) _postRoute(String path) {
    if (path == BookerApi.authPin) {
      return (type: MailboxRequestTypes.pinVerify, params: const {});
    }
    if (path == BookerApi.orderRequests) {
      return (type: MailboxRequestTypes.orderSubmit, params: const {});
    }
    if (path == BookerApi.createShop) {
      return (type: MailboxRequestTypes.shopCreate, params: const {});
    }
    if (path == BookerApi.pairingDisconnect) {
      return (type: MailboxRequestTypes.disconnect, params: const {});
    }
    if (path == BookerApi.trackingSessionsStart) {
      return (type: MailboxRequestTypes.trackingSessionStart, params: const {});
    }
    if (path == BookerApi.trackingSessionsHeartbeat) {
      return (
        type: MailboxRequestTypes.trackingSessionHeartbeat,
        params: const {},
      );
    }
    if (path == BookerApi.trackingSessionsStop) {
      return (type: MailboxRequestTypes.trackingSessionStop, params: const {});
    }
    if (path == BookerApi.trackingPoints) {
      return (type: MailboxRequestTypes.trackingPoint, params: const {});
    }
    if (path == BookerApi.trackingPointsBatch) {
      return (type: MailboxRequestTypes.trackingPointsBatch, params: const {});
    }
    if (path == BookerApi.visitsCheckIn) {
      return (type: MailboxRequestTypes.visitCheckin, params: const {});
    }
    if (path == BookerApi.visitsCheckOut) {
      return (type: MailboxRequestTypes.visitCheckout, params: const {});
    }
    if (path.endsWith('/cancel')) {
      final orderId = _orderIdFrom(path.substring(0, path.length - 7));
      if (orderId != null) {
        return (type: MailboxRequestTypes.orderCancel, params: {'id': orderId});
      }
    }
    throw BookerHttpFailure(
      BookerErrorCodes.serverError,
      'This request cannot be sent through the mailbox.',
    );
  }

  /// Maps a PUT path to its mailbox request type (+ any id param).
  ({String type, Map<String, String> params}) _putRoute(String path) {
    final orderId = _orderIdFrom(path);
    if (orderId != null) {
      return (type: MailboxRequestTypes.orderEdit, params: {'id': orderId});
    }
    throw BookerHttpFailure(
      BookerErrorCodes.serverError,
      'This request cannot be sent through the mailbox.',
    );
  }

  /// `/api/booker/order-requests/<id>` → `<id>`, else null.
  String? _orderIdFrom(String path) {
    final prefix = '${BookerApi.orderRequests}/';
    if (!path.startsWith(prefix)) return null;
    final rest = path.substring(prefix.length);
    if (rest.isEmpty || rest.contains('/')) return null;
    return int.tryParse(rest) == null ? null : rest;
  }
}
