import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'api_contract.dart';
import 'network_error.dart';

import '../models.dart';

/// Failure from a `/api/booker/` call. `code` is a [BookerErrorCodes]
/// value; `message` is booker-facing copy. The device token and the PIN
/// are never included in a failure. `errors`, when present, is the
/// server's per-field validation map (`{ field: [messages] }`).
/// `priceConflicts`, when present, is the server's 409
/// `price_conflicts` list (old vs current price per product) — the
/// order was NOT created and the booker must decide.
class BookerHttpFailure implements Exception {
  BookerHttpFailure(
    this.code,
    this.message, {
    this.status,
    this.retryAfterSeconds,
    this.errors,
    this.priceConflicts,
  });

  final String code;
  final String message;
  final int? status;
  final int? retryAfterSeconds;
  final Map<String, dynamic>? errors;
  final List<PriceConflict>? priceConflicts;

  @override
  String toString() => 'BookerHttpFailure($code): $message';
}

/// Result of `POST /api/booker/auth/pin` (contract §4.2).
class PinVerification {
  PinVerification({
    required this.valid,
    this.bookerId,
    this.bookerName,
    this.bookerEmail,
    this.locked = false,
    this.retryAfterSeconds,
  });

  final bool valid;
  final int? bookerId;
  final String? bookerName;
  final String? bookerEmail;

  /// True when the server locked the PIN (HTTP 429).
  final bool locked;
  final int? retryAfterSeconds;
}

/// `GET /api/booker/sync/state` stamps (contract §4.2). Stage 1 proves
/// the call authenticates and the stamps are stable; Stage 2 implements
/// the deltas against these stamps.
class SyncStateStamps {
  SyncStateStamps({
    required this.businessName,
    required this.bookerId,
    required this.bookerName,
    required this.catalogueVersion,
    required this.shopsVersion,
    required this.schemesVersion,
    required this.stockAsOf,
  });

  factory SyncStateStamps.fromJson(Map<String, dynamic> json) {
    final booker = json['booker'];
    final bookerMap = booker is Map<String, dynamic> ? booker : const {};
    return SyncStateStamps(
      businessName: json['business_name']?.toString() ?? '',
      bookerId: bookerMap['id'] is int ? bookerMap['id'] as int : null,
      bookerName: bookerMap['name']?.toString() ?? '',
      catalogueVersion: json['catalogue_version']?.toString() ?? '',
      shopsVersion: json['shops_version']?.toString() ?? '',
      schemesVersion: json['schemes_version']?.toString() ?? '',
      stockAsOf: json['stock_as_of']?.toString() ?? '',
    );
  }

  final String businessName;
  final int? bookerId;
  final String bookerName;
  final String catalogueVersion;
  final String shopsVersion;
  final String schemesVersion;
  final String stockAsOf;
}

/// HTTP client for the phone endpoints (api-contract.md §4.2).
///
/// The device token is the only credential, sent as
/// `Authorization: Bearer <device_token>` on every call and never logged.
///
/// [baseUrl] is the Karobar-App server address. Correction 1 (2026-12-05):
/// the production transport is the Firebase mailbox
/// ([MailboxTransport], a subclass of this class) — the phone never
/// types or stores a server address any more, so this HTTP client is
/// now the test/loopback fallback only. It is kept (with its
/// `server_address_not_set` failure) because the server-side watcher
/// loopbacks to these same endpoints, the live HTTP harnesses still
/// exercise them, and unit tests drive [BookerApiClient] through it.
/// Empty [baseUrl] still means "not configured" and every call fails
/// visibly with `server_address_not_set` — never a silent demo fallback.
class BookerHttpClient {
  BookerHttpClient({required this.baseUrl, http.Client? client})
      : _client = client ?? http.Client();

  String baseUrl;
  final http.Client _client;

  /// Sets the server address (HTTP fallback only — the production
  /// mailbox transport overrides this as a no-op: there is no address
  /// any more). The new value is visible to every holder of this
  /// client at once.
  void setBaseUrl(String url) {
    baseUrl = url;
  }

  /// True when a server address is configured and HTTP calls can run.
  bool get isConfigured => baseUrl.isNotEmpty;

  static const Duration _timeout = Duration(seconds: 15);

  Map<String, String> _headers(String deviceToken) => {
        'Authorization': 'Bearer $deviceToken',
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      };

  /// Verifies the desk-issued PIN (contract §4.2).
  /// 200 → valid; 422 → wrong PIN (valid: false); 429 → locked;
  /// 401 → the device token was revoked (session expired).
  Future<PinVerification> verifyPin({
    required String deviceToken,
    required String pin,
  }) async {
    _requireConfigured();
    final res = await _post(
      BookerApi.authPin,
      deviceToken,
      {'pin_code': pin},
    );
    if (res.statusCode == 200) {
      final body = _decode(res);
      final booker = body['booker'];
      final bookerMap = booker is Map ? booker : const {};
      return PinVerification(
        valid: body['valid'] == true,
        bookerId: bookerMap['id'] is int ? bookerMap['id'] as int : null,
        bookerName: bookerMap['name']?.toString(),
        bookerEmail: bookerMap['email']?.toString(),
      );
    }
    if (res.statusCode == 422) {
      return PinVerification(valid: false);
    }
    if (res.statusCode == 429) {
      final body = _decode(res);
      return PinVerification(
        valid: false,
        locked: true,
        retryAfterSeconds:
            waitSecondsFromMessage(body['message']?.toString()),
      );
    }
    throw _failureFor(res, 'PIN check failed.');
  }

  /// Fetches the sync version stamps (contract §4.2).
  Future<SyncStateStamps> fetchSyncState({
    required String deviceToken,
  }) async {
    _requireConfigured();
    final res = await _get(BookerApi.syncState, deviceToken);
    if (res.statusCode == 200) {
      return SyncStateStamps.fromJson(_decode(res));
    }
    throw _failureFor(res, 'Could not reach the shop computer.');
  }

  /// Generic authenticated GET for the Stage 2 phone endpoints
  /// (contract §4.2). Throws [BookerHttpFailure] with
  /// `server_address_not_set` when no server address is set (HTTP
  /// fallback only — the mailbox transport never raises it). 401 →
  /// `session_expired` (sign out + wipe cache); 422 →
  /// `validation_failed` (with the server's `errors` map); 429 →
  /// `rate_limited`; 404 → `not_found`; anything else →
  /// `server_error`. Network/timeout failures → `server_unreachable`.
  Future<Map<String, dynamic>> getJson(
    String path,
    String deviceToken, {
    Map<String, String>? query,
  }) async {
    _requireConfigured();
    final uri = Uri.parse('$baseUrl$path').replace(
      queryParameters: query == null || query.isEmpty ? null : query,
    );
    final res = await _getUri(uri, deviceToken);
    if (res.statusCode == 200) return _decode(res);
    throw _failureFor(res, 'Could not reach the shop computer.');
  }

  /// Generic authenticated POST (same failure mapping as [getJson]).
  /// Any 2xx is returned decoded. Use [postJsonStatus] when the exact
  /// status matters (e.g. `POST /api/booker/shops`: 200 already
  /// exists vs 201 created).
  Future<Map<String, dynamic>> postJson(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    final (res, decoded) = await postJsonStatus(path, deviceToken, body);
    if (res.statusCode >= 200 && res.statusCode < 300) return decoded;
    throw _failureFor(res, 'Could not reach the shop computer.');
  }

  /// Like [postJson] but also returns the raw response so the caller
  /// can distinguish 200 (already exists) from 201 (created).
  Future<(http.Response, Map<String, dynamic>)> postJsonStatus(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    _requireConfigured();
    final res = await _postUri(
      Uri.parse('$baseUrl$path'),
      deviceToken,
      body,
    );
    return (res, _decode(res));
  }

  /// Like [postJsonStatus] but PUT (order edit, contract §4.2).
  /// Returns the raw response + decoded body so the caller can
  /// distinguish 200 (edited) from 409 (price conflict) and 422
  /// (no longer editable — "Contact the order desk").
  Future<(http.Response, Map<String, dynamic>)> putJsonStatus(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    _requireConfigured();
    try {
      final res = await _client
          .put(
            Uri.parse('$baseUrl$path'),
            headers: _headers(deviceToken),
            body: jsonEncode(body),
          )
          .timeout(_timeout);
      return (res, _decode(res));
    } on TimeoutException {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'The shop computer did not answer. Check the connection and '
        'try again.',
      );
    } catch (e) {
      if (isNetworkError(e)) {
        throw BookerHttpFailure(
          BookerErrorCodes.serverUnreachable,
          'The shop computer could not be reached. It may be off or '
          'offline.',
        );
      }
      rethrow;
    }
  }

  /// Builds the [BookerHttpFailure] for a non-2xx response, with the
  /// same mapping as the generic calls (401/422/429/404/server error).
  /// For callers that need the raw status first (e.g. `POST
  /// /api/booker/shops`: 200 already exists vs 201 created).
  BookerHttpFailure failureForResponse(http.Response res) =>
      _failureFor(res, 'Could not reach the shop computer.');

  void _requireConfigured() {
    if (!isConfigured) {
      throw BookerHttpFailure(
        BookerErrorCodes.transportNotConfigured,
        'No server address is configured for this connection. '
        'Contact the order desk.',
      );
    }
  }

  /// The phone unpairs itself (contract §4.2). Revokes the pairing and
  /// deletes the token at once; the phone must wipe its cached data
  /// afterwards (the caller does that regardless of the outcome).
  Future<void> disconnect({required String deviceToken}) async {
    _requireConfigured();
    final res = await _post(BookerApi.pairingDisconnect, deviceToken, {});
    if (res.statusCode == 200) return;
    throw _failureFor(res, 'Could not reach the shop computer.');
  }

  Future<http.Response> _post(
    String path,
    String deviceToken,
    Map<String, dynamic> body,
  ) =>
      _postUri(Uri.parse('$baseUrl$path'), deviceToken, body);

  Future<http.Response> _postUri(
    Uri uri,
    String deviceToken,
    Map<String, dynamic> body,
  ) async {
    try {
      return await _client
          .post(
            uri,
            headers: _headers(deviceToken),
            body: jsonEncode(body),
          )
          .timeout(_timeout);
    } on TimeoutException {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'The shop computer did not answer. Check the connection and '
        'try again.',
      );
    } catch (e) {
      // Cross-platform network check (dart:io has no web build):
      // anything that is not a transport failure propagates.
      if (isNetworkError(e)) {
        throw BookerHttpFailure(
          BookerErrorCodes.serverUnreachable,
          'The shop computer could not be reached. It may be off or '
          'offline.',
        );
      }
      rethrow;
    }
  }

  Future<http.Response> _get(String path, String deviceToken) =>
      _getUri(Uri.parse('$baseUrl$path'), deviceToken);

  Future<http.Response> _getUri(Uri uri, String deviceToken) async {
    try {
      return await _client.get(uri, headers: _headers(deviceToken)).timeout(
            _timeout,
          );
    } on TimeoutException {
      throw BookerHttpFailure(
        BookerErrorCodes.serverUnreachable,
        'The shop computer did not answer. Check the connection and '
        'try again.',
      );
    } catch (e) {
      // Cross-platform network check (dart:io has no web build):
      // anything that is not a transport failure propagates.
      if (isNetworkError(e)) {
        throw BookerHttpFailure(
          BookerErrorCodes.serverUnreachable,
          'The shop computer could not be reached. It may be off or '
          'offline.',
        );
      }
      rethrow;
    }
  }

  Map<String, dynamic> _decode(http.Response res) {
    try {
      final decoded = jsonDecode(res.body);
      if (decoded is Map<String, dynamic>) return decoded;
    } catch (_) {
      // Fall through to an empty body.
    }
    return {};
  }

  /// "Too many invalid PIN attempts. Please wait N seconds…" → N.
  /// Static so the mailbox transport can parse the same lockout
  /// message from a watcher answer (Correction 1).
  static int? waitSecondsFromMessage(String? message) {
    if (message == null) return null;
    final match = RegExp(r'wait (\d+) seconds').firstMatch(message);
    if (match == null) return null;
    return int.tryParse(match.group(1)!);
  }

  /// Builds the [BookerHttpFailure] for a non-2xx HTTP status, with
  /// the same mapping as the generic calls (401/422/429/404/409/
  /// server error). Static so the mailbox transport can map a watcher
  /// answer's `http_status` + `body` exactly like an HTTP response
  /// (Correction 1) — one mapping for both transports, never two
  /// copies that can drift.
  static BookerHttpFailure failureForStatus({
    required int statusCode,
    required Map<String, dynamic> body,
    String fallback = 'Could not reach the shop computer.',
  }) {
    if (statusCode == 401) {
      return BookerHttpFailure(
        BookerErrorCodes.sessionExpired,
        'Your session expired. Sign in again to continue.',
        status: 401,
      );
    }
    final message = body['message']?.toString();
    final errors = body['errors'];
    final errorsMap = errors is Map<String, dynamic> ? errors : null;
    if (statusCode == 422) {
      return BookerHttpFailure(
        BookerErrorCodes.validationFailed,
        message != null && message.isNotEmpty
            ? message
            : 'The shop computer rejected the data.',
        status: 422,
        errors: errorsMap,
      );
    }
    if (statusCode == 429) {
      return BookerHttpFailure(
        BookerErrorCodes.rateLimited,
        message != null && message.isNotEmpty
            ? message
            : 'Too many requests. Wait a moment and try again.',
        status: 429,
        retryAfterSeconds: waitSecondsFromMessage(message),
      );
    }
    if (statusCode == 404) {
      return BookerHttpFailure(
        BookerErrorCodes.notFound,
        message != null && message.isNotEmpty
            ? message
            : 'That record was not found.',
        status: 404,
      );
    }
    if (statusCode == 409) {
      // Price conflict (order submit/edit): the server returns
      // `price_conflicts` with old vs current price and creates NO
      // order. A same-key-different-payload retry carries
      // `payload_mismatch: true` instead.
      final rawConflicts = body['price_conflicts'];
      final conflicts = rawConflicts is List
          ? rawConflicts
              .whereType<Map<String, dynamic>>()
              .map(PriceConflict.fromJson)
              .toList()
          : null;
      if (conflicts != null) {
        return BookerHttpFailure(
          BookerErrorCodes.priceConflict,
          message != null && message.isNotEmpty
              ? message
              : 'Prices have changed since you synced. Review the new '
                  'prices and submit again.',
          status: 409,
          priceConflicts: conflicts,
        );
      }
      return BookerHttpFailure(
        BookerErrorCodes.payloadMismatch,
        message != null && message.isNotEmpty
            ? message
            : 'This order was already submitted with different details.',
        status: 409,
      );
    }
    return BookerHttpFailure(
      BookerErrorCodes.serverError,
      message != null && message.isNotEmpty ? message : fallback,
      status: statusCode,
    );
  }

  BookerHttpFailure _failureFor(http.Response res, String fallback) =>
      failureForStatus(
        statusCode: res.statusCode,
        body: _decode(res),
        fallback: fallback,
      );
}
