import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/mailbox_failure.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';

/// Firestore REST implementation of [MailboxGateway], for the live
/// proof harness only (`test/live/live_pairing_test.dart`). The app
/// itself uses the cloud_firestore plugin; this gateway drives the SAME
/// service code (PairingService / SyncService) over the REST API so the
/// proof can run under `flutter test` on this VM, where the Firebase
/// plugins have no Linux implementation.
///
/// Differences from the plugin gateway, stated plainly:
/// - Anonymous sign-in goes through the Identity Toolkit REST API
///   (`accounts:signUp` with no credentials).
/// - `watchDocument` polls the document (GET every 1s) instead of a
///   snapshot listener; the outcome — the watcher's answer arriving —
///   is identical.
/// - `created_at` is a client timestamp, not a serverTimestamp (the
///   REST API has no serverTimestamp literal); the Firestore rules do
///   not check it and the watcher does not need it.
/// - Only the claim path is exercised (write / read / watch one doc).
class RestMailboxGateway implements MailboxGateway {
  RestMailboxGateway({
    required this.apiKey,
    required this.projectId,
    http.Client? client,
  }) : _client = client ?? http.Client();

  /// Mutable on purpose: [connectToProject] swaps in the shop's
  /// config from the scanned QR (multi-shop), then re-signs in.
  String apiKey;
  String projectId;
  final http.Client _client;

  String? _idToken;
  String? _uid;
  MailboxAvailability _availability = MailboxAvailability.unknown;
  MailboxConnectFailure? _lastFailure;
  String? _lastAttemptedProjectId;

  @override
  MailboxConnectFailure? get lastFailure => _lastFailure;

  @override
  String? get lastAttemptedProjectId => _lastAttemptedProjectId;

  @override
  MailboxAvailability get availability => _availability;

  @override
  String? get anonymousUid => _uid;

  /// The project currently signed in to, or null when not signed in
  /// (e.g. after [disconnectProject]).
  @override
  String? get currentProjectId => _idToken == null ? null : projectId;

  String get _firestoreBase =>
      'https://firestore.googleapis.com/v1/projects/$projectId'
      '/databases/(default)/documents';

  @override
  Future<MailboxAvailability> connectToProject(
    ShopFirebaseConfig config,
  ) async {
    apiKey = config.apiKey;
    projectId = config.projectId;
    _idToken = null;
    _uid = null;
    _lastFailure = null;
    _lastAttemptedProjectId = config.projectId;
    _availability = MailboxAvailability.unknown;
    return ensureOnline();
  }

  @override
  Future<void> disconnectProject() async {
    _idToken = null;
    _uid = null;
    _lastFailure = null;
    _lastAttemptedProjectId = null;
    _availability = MailboxAvailability.unknown;
  }

  @override
  Future<MailboxAvailability> ensureOnline() async {
    if (_availability == MailboxAvailability.online) {
      return _availability;
    }
    try {
      final res = await _client
          .post(
            Uri.parse(
              'https://identitytoolkit.googleapis.com/v1/accounts:signUp'
              '?key=$apiKey',
            ),
            headers: {'Content-Type': 'application/json'},
            body: jsonEncode({'returnSecureToken': true}),
          )
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        // Identity Toolkit answers anonymous sign-in failures with a
        // machine-readable code in the body, e.g.
        // OPERATION_NOT_ALLOWED when Anonymous is switched off for
        // the project. Record it (same shape as the plugin gateway)
        // instead of swallowing it into offlineDemo.
        _lastFailure = MailboxConnectFailure.fromError(
          stage: MailboxConnectStage.signIn,
          error: StateError('anonymous sign-in failed: ${res.statusCode}'),
          projectId: projectId,
          codeOverride: _restErrorCode(res.body),
          technicalOverride:
              'Anonymous sign-in failed (HTTP ${res.statusCode}).',
        );
        throw StateError(
          'anonymous sign-in failed: ${res.statusCode}',
        );
      }
      final body = jsonDecode(res.body) as Map<String, dynamic>;
      _idToken = body['idToken'] as String?;
      _uid = body['localId'] as String?;
      if (_idToken == null || _uid == null || _uid!.isEmpty) {
        throw StateError('anonymous sign-in returned no user.');
      }
      _lastFailure = null;
      _availability = MailboxAvailability.online;
    } catch (e) {
      // Keep a failure recorded by the sign-in attempt above; only
      // record a fresh one when the attempt itself threw (timeout,
      // network, no user in the response).
      _lastFailure ??= MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.signIn,
        error: e,
        projectId: projectId,
      );
      _availability = MailboxAvailability.offlineDemo;
    }
    return _availability;
  }

  /// Maps an Identity Toolkit error body to the plugin-style code
  /// the failure mapping understands. Unknown bodies stay `unknown`.
  static String _restErrorCode(String body) {
    try {
      final decoded = jsonDecode(body) as Map<String, dynamic>;
      final message =
          (decoded['error'] as Map?)?['message']?.toString() ?? '';
      return switch (message) {
        'OPERATION_NOT_ALLOWED' => 'operation-not-allowed',
        'API_KEY_INVALID' => 'api-key-not-valid',
        'PROJECT_NOT_FOUND' => 'project-not-found',
        _ => 'unknown',
      };
    } catch (_) {
      return 'unknown';
    }
  }

  void _requireOnline() {
    if (_availability != MailboxAvailability.online || _idToken == null) {
      throw StateError(
        'Mailbox is not online (demo mode). Call ensureOnline() first.',
      );
    }
  }

  @override
  Future<String> writeDocument(
    String collection,
    Map<String, dynamic> data,
  ) async {
    _requireOnline();
    final fields = <String, dynamic>{};
    data.forEach((key, value) {
      fields[key] = _encodeValue(value);
    });
    fields[MailboxFields.createdAt] = {
      'timestampValue': DateTime.now().toUtc().toIso8601String(),
    };
    final res = await _client
        .post(
          Uri.parse('$_firestoreBase/$collection'),
          headers: {
            'Authorization': 'Bearer $_idToken',
            'Content-Type': 'application/json',
          },
          body: jsonEncode({'fields': fields}),
        )
        .timeout(const Duration(seconds: 20));
    if (res.statusCode != 200) {
      throw StateError('write failed: ${res.statusCode} ${res.body}');
    }
    final body = jsonDecode(res.body) as Map<String, dynamic>;
    final name = body['name'] as String;
    return name.split('/').last;
  }

  @override
  Stream<Map<String, dynamic>?> watchDocument(String collection, String id) {
    _requireOnline();
    late final StreamController<Map<String, dynamic>?> controller;
    Timer? timer;
    var closed = false;
    controller = StreamController<Map<String, dynamic>?>(
      onListen: () {
        Future<void> poll() async {
          if (closed) return;
          try {
            final doc = await readDocument(collection, id);
            if (!closed) controller.add(doc);
          } catch (_) {
            // Transient read failure: retry on the next tick.
          }
        }
        unawaited(poll());
        timer = Timer.periodic(
          const Duration(seconds: 1),
          (_) => unawaited(poll()),
        );
      },
      onCancel: () {
        closed = true;
        timer?.cancel();
      },
    );
    return controller.stream;
  }

  @override
  Future<Map<String, dynamic>?> readDocument(
    String collection,
    String id,
  ) async {
    _requireOnline();
    final res = await _client
        .get(
          Uri.parse('$_firestoreBase/$collection/$id'),
          headers: {'Authorization': 'Bearer $_idToken'},
        )
        .timeout(const Duration(seconds: 20));
    if (res.statusCode == 404) return null;
    if (res.statusCode != 200) {
      throw StateError('read failed: ${res.statusCode}');
    }
    final body = jsonDecode(res.body) as Map<String, dynamic>;
    final fields = body['fields'] as Map<String, dynamic>?;
    if (fields == null) return null;
    return _decodeFields(fields);
  }

  @override
  Future<void> updateDocument(
    String collection,
    String id,
    Map<String, dynamic> data,
  ) async {
    throw UnimplementedError(
      'The live proof harness never updates a document.',
    );
  }

  static Map<String, dynamic> _encodeValue(Object? value) {
    if (value is String) return {'stringValue': value};
    if (value is int) return {'integerValue': '$value'};
    if (value is double) return {'doubleValue': value};
    if (value is bool) return {'booleanValue': value};
    if (value == null) return {'nullValue': null};
    throw ArgumentError('unsupported Firestore value: $value');
  }

  static Map<String, dynamic> _decodeFields(Map<String, dynamic> fields) {
    final out = <String, dynamic>{};
    fields.forEach((key, value) {
      out[key] = _decodeValue(value as Map<String, dynamic>);
    });
    return out;
  }

  static Object? _decodeValue(Map<String, dynamic> value) {
    if (value.containsKey('stringValue')) return value['stringValue'];
    if (value.containsKey('integerValue')) {
      return int.tryParse(value['integerValue'].toString());
    }
    if (value.containsKey('doubleValue')) {
      return (value['doubleValue'] as num).toDouble();
    }
    if (value.containsKey('booleanValue')) return value['booleanValue'];
    if (value.containsKey('timestampValue')) return value['timestampValue'];
    if (value.containsKey('nullValue')) return null;
    if (value.containsKey('arrayValue')) {
      final values = (value['arrayValue']['values'] as List?) ?? [];
      return values
          .map((e) => _decodeValue(e as Map<String, dynamic>))
          .toList();
    }
    if (value.containsKey('mapValue')) {
      final fields =
          (value['mapValue']['fields'] as Map<String, dynamic>?) ?? {};
      return _decodeFields(fields);
    }
    return null;
  }
}
