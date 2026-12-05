import 'dart:async';
import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

import 'api_contract.dart';
import 'booker_http.dart';
import 'mailbox_failure.dart';
import 'mailbox_service.dart';
import 'shop_firebase_config.dart';

/// Pairing state machine (A3 → A4 → A5 → A6 → A7, plus G3 disconnect).
///
/// The phone talks to the Firebase mailbox only for the claim — the
/// shop's Firebase project, from the scanned QR (multi-shop,
/// 2026-12-04; no project is baked into the app). A watcher on the
/// shop PC answers with the device token + business identity. The
/// phone never talks to the shop PC directly for pairing and never
/// holds a service-account key.
///
/// PIN / sync / disconnect go through the `/api/booker/` HTTP API
/// ([BookerHttpClient]) when a server address is configured; until
/// then those steps run against the local demo stand-in and the app
/// says so honestly (see [verifyPin]).
///
/// All collection/field/endpoint names come from [api_contract.dart] —
/// this file contains no literal collection names.
enum PairingState {
  /// Nothing paired yet.
  idle,

  /// Waiting for a QR scan or a manual code.
  awaitingCode,

  /// QR/code accepted; showing the business + scope (A4).
  awaitingConfirmation,

  /// Claim written to the mailbox; waiting for the PC watcher to answer.
  claiming,

  /// Paired: device token + business identity received (A7).
  paired,

  /// Pairing failed — see [PairingService.lastError].
  failed,

  /// Disconnected by the booker (G3) or revoked by the admin.
  disconnected,
}

/// A pairing failure the UI can show. `code` is a [BookerErrorCodes]
/// value; `message` is booker-facing copy (never contains a secret or
/// a raw code). `details` is an optional plain-language detail line
/// (project + step + error code, no secrets) shown behind a "Show
/// details" affordance on the pairing error screen.
class PairingFailure implements Exception {
  PairingFailure(this.code, this.message, {this.details});

  final String code;
  final String message;
  final String? details;

  @override
  String toString() => 'PairingFailure($code): $message';
}

/// The QR payload (api-contract.md §2, multi-shop shape 2026-12-04):
/// `{v, project, b, c, e}` plus the shop's Firebase client config.
/// `v` format version (1 or 2), `project` the shop's Firebase project
/// id (must equal the config's `projectId` when present), `b` business
/// name, `c` pairing code (32 hex chars, single-use, 10-minute life),
/// `e` expiry (ms since epoch). The config object is `firebase` in a
/// v1 QR and `w` in a v2 QR (the live server emits v2/`w` since Stage 2
/// Firebase; v1/`firebase` is still accepted). The code itself is never
/// logged or shown in the UI.
class QrPayload {
  QrPayload({
    required this.version,
    required this.project,
    required this.businessName,
    required this.code,
    required this.expiresAt,
    required this.firebaseConfig,
  });

  factory QrPayload.parse(String raw) {
    final Map<String, dynamic> json;
    try {
      json = jsonDecode(raw) as Map<String, dynamic>;
    } catch (_) {
      throw PairingFailure(
        BookerErrorCodes.codeInvalid,
        'This QR code is not a Karobar-App pairing code. '
        'Ask the order desk to show the pairing QR again.',
      );
    }
    final version = json['v'];
    if (version != 1 && version != 2) {
      throw PairingFailure(
        BookerErrorCodes.codeInvalid,
        'This QR code is from a different version of Karobar-App. '
        'Ask the order desk to show the pairing QR again.',
      );
    }
    final project = json['project']?.toString() ?? '';
    // The config object is what makes the QR multi-shop: without it
    // the QR cannot tell the phone which mailbox to use. v1 carries
    // it as `firebase`, v2 (what the live server emits) as `w` — accept
    // either, whichever version the QR claims.
    final configJson = json['firebase'] ?? json['w'];
    if (configJson == null) {
      if (version == 2) {
        // A v2 QR without `w` means the shop has not configured its
        // Firebase connection on the Bookers page — a fresh QR will not
        // help until that is set up.
        throw PairingFailure(
          BookerErrorCodes.codeInvalid,
          'This shop has not set up its Firebase connection yet. '
          'Ask the order desk to set it up on the Bookers page in '
          'Karobar-App.',
        );
      }
      throw PairingFailure(
        BookerErrorCodes.qrOutdated,
        'This QR code is from an older version of Karobar-App. '
        'Ask the order desk to generate a fresh QR in Karobar-App.',
      );
    }
    if (configJson is! Map<String, dynamic>) {
      throw PairingFailure(
        BookerErrorCodes.qrOutdated,
        'This QR code is from an older version of Karobar-App. '
        'Ask the order desk to generate a fresh QR in Karobar-App.',
      );
    }
    late final ShopFirebaseConfig firebaseConfig;
    try {
      firebaseConfig = ShopFirebaseConfig.fromJson(configJson);
    } catch (_) {
      throw PairingFailure(
        BookerErrorCodes.qrOutdated,
        'This QR code is from an older version of Karobar-App. '
        'Ask the order desk to generate a fresh QR in Karobar-App.',
      );
    }
    if (project.isNotEmpty && firebaseConfig.projectId != project) {
      throw PairingFailure(
        BookerErrorCodes.codeInvalid,
        'This QR code does not match its business. '
        'Ask the order desk for a fresh QR.',
      );
    }
    final code = json['c']?.toString() ?? '';
    final business = json['b']?.toString() ?? '';
    if (business.isEmpty || !_isPairingCode(code)) {
      throw PairingFailure(
        BookerErrorCodes.codeInvalid,
        'This QR code is not a Karobar-App pairing code. '
        'Ask the order desk to show the pairing QR again.',
      );
    }
    final expiryMs = json['e'];
    if (expiryMs is! int) {
      throw PairingFailure(
        BookerErrorCodes.codeInvalid,
        'This QR code is not a Karobar-App pairing code. '
        'Ask the order desk to show the pairing QR again.',
      );
    }
    return QrPayload(
      version: version as int,
      project: project.isNotEmpty ? project : firebaseConfig.projectId,
      businessName: business,
      code: code,
      expiresAt: DateTime.fromMillisecondsSinceEpoch(expiryMs),
      firebaseConfig: firebaseConfig,
    );
  }

  /// Pairing codes are 32 hex chars (api-contract.md §2).
  static bool _isPairingCode(String code) =>
      RegExp(r'^[0-9a-fA-F]{32}$').hasMatch(code);

  final int version;
  final String project;
  final String businessName;

  /// The pairing code — secret. Never log it, never show it.
  final String code;
  final DateTime expiresAt;

  /// The shop's Firebase client config, from the QR's `firebase`
  /// object. Public client config (not a secret); the mailbox
  /// connects to this project.
  final ShopFirebaseConfig firebaseConfig;

  bool get isExpired => DateTime.now().isAfter(expiresAt);
}

/// Business identity confirmed at pairing (A4/A7).
class BusinessIdentity {
  BusinessIdentity({
    required this.name,
    required this.bookerName,
    this.bookerId,
    this.bookerEmail,
    this.pairingId,
    List<String>? scope,
    List<String>? scopeDoesNotInclude,
  })  : scope = scope ?? _defaultScope,
        scopeDoesNotInclude =
            scopeDoesNotInclude ?? _defaultScopeDoesNotInclude;

  final String name;
  final String bookerName;
  final int? bookerId;
  final String? bookerEmail;
  final int? pairingId;

  /// What the app can do (api-contract.md §3.2).
  final List<String> scope;

  /// What the app can never do (api-contract.md §3.2).
  final List<String> scopeDoesNotInclude;

  static const List<String> _defaultScope = [
    'View products, prices and stock',
    'View and add permitted shops',
    'Send order requests',
  ];

  static const List<String> _defaultScopeDoesNotInclude = [
    'Create invoices',
    'Take payments',
    'Change stock',
  ];
}

/// Minimal secure key-value store. The production implementation wraps
/// [FlutterSecureStorage]; tests use [MemorySecureStore]. Kept behind an
/// interface so pairing logic never depends on platform channels.
abstract class SecureStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

/// Production [SecureStore] backed by the OS keychain/keystore.
class FlutterSecureStore implements SecureStore {
  FlutterSecureStore([FlutterSecureStorage? storage])
      : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String value) =>
      _storage.write(key: key, value: value);

  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

/// In-memory [SecureStore] for tests. Never used in the app.
class MemorySecureStore implements SecureStore {
  final Map<String, String> _map = {};

  @override
  Future<String?> read(String key) async => _map[key];

  @override
  Future<void> write(String key, String value) async {
    _map[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    _map.remove(key);
  }
}

/// Pairing + PIN service. Owns the pairing state machine, the device
/// identity, the PIN check, and disconnect.
///
/// The PIN is set by the desk (api-contract.md §4.1) — the phone only
/// verifies it, through `POST /api/booker/auth/pin` when a server
/// address is configured ([bookerHttp]), and against a local demo
/// stand-in otherwise. There is no "create PIN" on the phone.
///
/// Storage: the device token lives in secure storage; the pairing
/// record (business name, booker, pairing id, paired flag, device id)
/// in SharedPreferences. Disconnect wipes both.
class PairingService {
  PairingService({
    required this.mailbox,
    SecureStore? secureStore,
    this._bookerHttp,
    this.deviceName,
    this._prefs,
    this.connectTimeout = const Duration(seconds: 60),
    this.writeTimeout = const Duration(seconds: 20),
  }) : _secureStorage = secureStore ?? FlutterSecureStore();

  static const String _kDeviceId = 'pairing_device_id';
  static const String _kDeviceToken = 'pairing_device_token';
  static const String _kPinHash = 'pairing_pin_hash';
  static const String _kBusinessName = 'pairing_business_name';
  static const String _kBookerName = 'pairing_booker_name';
  static const String _kBookerId = 'pairing_booker_id';
  static const String _kBookerEmail = 'pairing_booker_email';
  static const String _kPairingId = 'pairing_pairing_id';
  static const String _kPaired = 'pairing_paired';
  static const String _kPairedAt = 'pairing_paired_at';
  static const String _kDemoMode = 'pairing_demo_mode';

  /// Persisted shop Firebase config (JSON), saved alongside the
  /// pairing record. Public client config, same sensitivity as the old
  /// generated options file — NOT a secret.
  static const String _kFirebaseConfig = 'pairing_firebase_config';

  /// Pairing codes live 10 minutes and are single-use (contract §2/D5).
  static const Duration codeLifetime = Duration(minutes: 10);

  /// How long the service waits for the PC watcher to answer a claim.
  /// The claim waits safely in Firebase if the PC is off — a timeout
  /// here only means "try again", the code stays valid.
  static const Duration claimTimeout = Duration(seconds: 30);

  /// Backstop for the whole mailbox connect (init + sign-in). The
  /// gateway bounds each step itself; this only fires if a step hangs
  /// despite that, so a tap can never wait forever.
  /// 2026-12-05: the connect path had no overall bound and the UI
  /// showed nothing while it stalled.
  final Duration connectTimeout;

  /// Bound for the claim write (and the device-id / save steps below).
  /// A Firestore write with no server acknowledgement used to hang
  /// the pairing screen forever.
  final Duration writeTimeout;

  /// PIN lockout for the local demo path (operator-PIN pattern):
  /// 5 fails in 2 minutes → 60 s lock. The server enforces the same
  /// rule on its side (HTTP 429) when the HTTP path is in use.
  static const int maxPinFailures = 5;
  static const Duration pinFailureWindow = Duration(minutes: 2);
  static const Duration pinLockout = Duration(seconds: 60);

  final MailboxService mailbox;
  final BookerHttpClient? _bookerHttp;

  /// Human-readable phone name for the claim's `device_name`
  /// (optional, shown to the admin on the desk).
  final String? deviceName;

  final SecureStore _secureStorage;
  SharedPreferences? _prefs;

  PairingState _state = PairingState.idle;
  PairingFailure? _lastError;
  BusinessIdentity? _business;
  QrPayload? _pendingPayload;

  /// The shop Firebase config from the QR scanned in this session
  /// (set by [acceptQr], cleared by [beginPairing]/[disconnect]).
  ShopFirebaseConfig? _pendingConfig;

  /// The shop Firebase config already known without a fresh scan:
  /// saved from a previous pairing ([restore]/[_savePairing]) or
  /// supplied out-of-band ([setKnownFirebaseConfig]).
  ShopFirebaseConfig? _knownConfig;

  String? _pendingManualCode;
  bool _demoMode = false;
  final List<DateTime> _pinFailures = [];
  DateTime? _pinLockedUntil;

  PairingState get state => _state;
  PairingFailure? get lastError => _lastError;
  BusinessIdentity? get business => _business;
  bool get isPaired => _state == PairingState.paired;
  bool get demoMode => _demoMode;
  QrPayload? get pendingPayload => _pendingPayload;

  /// The shop Firebase config from the QR scanned in this session, if
  /// any.
  ShopFirebaseConfig? get pendingConfig => _pendingConfig;

  /// The shop Firebase config already known (saved pairing or
  /// out-of-band), if any. Null after [disconnect] wipes it.
  ShopFirebaseConfig? get knownFirebaseConfig => _knownConfig;

  /// Records a shop Firebase config obtained out-of-band — the live
  /// proof harness reads the shop's phone config; in production the
  /// config always arrives in the scanned QR. Lets a manual code claim
  /// against that shop's mailbox (a 6-digit code alone carries no
  /// config). Never a secret: this is public client config.
  void setKnownFirebaseConfig(ShopFirebaseConfig config) {
    _knownConfig = config;
  }

  /// The code that will be claimed: the QR `c` value, or the 6-digit
  /// manual code. Both go in the claim's single `code` field (§3.1).
  String get pendingCode => _pendingPayload?.code ?? _pendingManualCode ?? '';

  StreamController<PairingState>? _stateController;
  Stream<PairingState> get stateChanges {
    _stateController ??= StreamController<PairingState>.broadcast();
    return _stateController!.stream;
  }

  void _emit(PairingState next) {
    _state = next;
    _stateController?.add(next);
  }

  /// Plain-language progress steps for the pairing screen, emitted as
  /// the flow advances ("Connecting to the shop's mailbox…",
  /// "Writing the pairing request…", "Waiting for the shop
  /// computer…"). The screen shows the latest step while the attempt
  /// runs, so a stall is visible as a named step instead of a dead
  /// button. No secrets ever travel here.
  final _progressController = StreamController<String>.broadcast();
  Stream<String> get progressMessages => _progressController.stream;

  void _reportProgress(String step) {
    if (!_progressController.isClosed) {
      _progressController.add(step);
    }
  }

  Future<SharedPreferences> _prefsInstance() async {
    return _prefs ??= await SharedPreferences.getInstance();
  }

  /// Restores a saved pairing at app start. Returns true when a pairing
  /// was restored (paired state, no PIN needed to restore — the PIN is
  /// asked again at sign-in per A5). When a saved shop Firebase config
  /// exists, the mailbox is re-connected to it best-effort: a failure
  /// leaves the paired state alone (mailbox offlineDemo) and never
  /// crashes restore.
  Future<bool> restore() async {
    final prefs = await _prefsInstance();
    final paired = prefs.getBool(_kPaired) ?? false;
    if (!paired) {
      _emit(PairingState.idle);
      return false;
    }
    final name = prefs.getString(_kBusinessName);
    final booker = prefs.getString(_kBookerName);
    _demoMode = prefs.getBool(_kDemoMode) ?? false;
    if (name != null) {
      _business = BusinessIdentity(
        name: name,
        bookerName: booker ?? '',
        bookerId: prefs.getInt(_kBookerId),
        bookerEmail: prefs.getString(_kBookerEmail),
        pairingId: prefs.getInt(_kPairingId),
      );
    }
    _knownConfig = _readSavedConfig(prefs);
    if (_knownConfig != null) {
      try {
        await mailbox.connectToProject(_knownConfig!);
      } catch (_) {
        // Best-effort only: the paired state is kept and the mailbox
        // stays offlineDemo; the next sync or pairing retries.
      }
    }
    _emit(PairingState.paired);
    return true;
  }

  /// Reads the persisted shop Firebase config, or null when none was
  /// saved (or it is corrupt — a corrupt record never blocks restore).
  ShopFirebaseConfig? _readSavedConfig(SharedPreferences prefs) {
    final raw = prefs.getString(_kFirebaseConfig);
    if (raw == null || raw.isEmpty) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return null;
      return ShopFirebaseConfig.fromJson(decoded);
    } catch (_) {
      return null;
    }
  }

  /// Stable per-phone device id, generated once and kept in secure storage.
  Future<String> deviceId() async {
    var id = await _secureStorage.read(_kDeviceId);
    if (id == null || id.isEmpty) {
      id = const Uuid().v4();
      await _secureStorage.write(_kDeviceId, id);
    }
    return id;
  }

  /// The device token issued by the watcher (`<id>|<64 hex>`), or null
  /// when not paired / demo mode. Never logged.
  Future<String?> deviceToken() => _secureStorage.read(_kDeviceToken);

  /// Begins pairing: moves to awaiting-code (A3). Clears the pending
  /// QR/config, but NOT the known config — a manual code may still use
  /// a config saved from a previous pairing.
  void beginPairing() {
    _lastError = null;
    _pendingPayload = null;
    _pendingManualCode = null;
    _pendingConfig = null;
    _emit(PairingState.awaitingCode);
  }

  /// Handles a scanned QR payload (A3 → A4). Throws [PairingFailure] for
  /// an invalid, wrong-version, outdated (no `firebase` object),
  /// mismatched, or expired code. Stores the QR's Firebase config as
  /// the pending config.
  QrPayload acceptQr(String raw) {
    late final QrPayload payload;
    try {
      payload = QrPayload.parse(raw);
    } on PairingFailure catch (e) {
      _lastError = e;
      _emit(PairingState.failed);
      rethrow;
    }
    if (payload.isExpired) {
      _lastError = PairingFailure(
        BookerErrorCodes.codeExpired,
        'This QR code has expired. Ask the order desk to generate a '
        'fresh QR in Karobar-App.',
      );
      _emit(PairingState.failed);
      throw _lastError!;
    }
    _pendingPayload = payload;
    _pendingConfig = payload.firebaseConfig;
    _lastError = null;
    _emit(PairingState.awaitingConfirmation);
    return payload;
  }

  /// Handles a typed 6-digit manual code (A3 → A4). Throws
  /// [PairingFailure] for an empty / non-6-digit code.
  ///
  /// A manual code carries no Firebase config: [confirmPairing] uses a
  /// config already known — a QR scanned in this session or a config
  /// saved from a previous pairing — and refuses otherwise. The desk
  /// cannot convey a full Firebase config in 6 digits; the server lane
  /// owns any future fix for code-only pairing.
  void acceptManualCode(String code) {
    final trimmed = code.trim();
    if (trimmed.length != 6 || int.tryParse(trimmed) == null) {
      _lastError = PairingFailure(
        BookerErrorCodes.codeInvalid,
        'Enter the 6-digit pairing code.',
      );
      _emit(PairingState.failed);
      throw _lastError!;
    }
    _pendingManualCode = trimmed;
    _lastError = null;
    _emit(PairingState.awaitingConfirmation);
  }

  /// Business shown on A4: from the scanned QR when present. For a
  /// manual code the business name is not known until the watcher
  /// answers the claim — the name is empty and the screen says so.
  BusinessIdentity confirmationBusiness() {
    final name = _pendingPayload?.businessName ?? '';
    return BusinessIdentity(name: name, bookerName: '');
  }

  /// Confirms the pairing (A4 → A5): connects the mailbox to the
  /// shop's Firebase project FIRST ([MailboxService.connectToProject]
  /// with the config from the scanned QR, else a config already known),
  /// then writes the claim to `booker_pairing_claims` (§3.1) and waits
  /// for the PC watcher to answer with the device token + business
  /// identity (§3.2).
  ///
  /// A manual code with no known config cannot pair — the code carries
  /// no Firebase config (see [acceptManualCode]) — and throws
  /// [PairingFailure] (`codeInvalid`, "first scan the shop's QR").
  ///
  /// Throws [PairingFailure] with the watcher's error code (`expired`,
  /// `invalid_code`, `already_claimed`, `device_already_paired`,
  /// `booker_inactive`, `server_error`), `server_unreachable` when the
  /// shop's mailbox could not be reached, or when the watcher does not
  /// answer in time.
  Future<BusinessIdentity> confirmPairing() async {
    // Resolve the shop's mailbox config FIRST: the QR scanned in this
    // session, else a config already known (saved from a previous
    // pairing, or supplied out-of-band).
    ShopFirebaseConfig? config;
    try {
      config = _pendingConfig ??
          _knownConfig ??
          _readSavedConfig(
            await _prefsInstance().timeout(const Duration(seconds: 10)),
          );
    } on TimeoutException {
      _lastError = PairingFailure(
        BookerErrorCodes.serverError,
        'Could not read the phone\'s settings. Restart the app and '
        'try again.',
      );
      _emit(PairingState.failed);
      throw _lastError!;
    }
    if (config == null) {
      _lastError = PairingFailure(
        BookerErrorCodes.codeInvalid,
        "To pair with a code, first scan the shop's QR — or ask the "
        'order desk for a fresh QR.',
      );
      _emit(PairingState.failed);
      throw _lastError!;
    }
    // Connect to THIS shop's Firebase project before writing anything.
    // Bounded by [connectTimeout]: a connect that hangs can never
    // stall the UI forever. 2026-12-05: the tap looked dead while the
    // flow stalled with no error at all.
    _reportProgress('Connecting to the shop\'s mailbox…');
    MailboxAvailability availability;
    try {
      availability = await mailbox
          .connectToProject(config)
          .timeout(connectTimeout);
    } on TimeoutException {
      // The gateway hung despite its own per-step bounds.
      final failure = MailboxConnectFailure(
        stage: MailboxConnectStage.unknown,
        code: 'timeout',
        userMessage: 'The connection timed out. Check the phone\'s '
            'internet and try again.',
        technicalMessage: 'Mailbox connect timed out.',
        projectId: config.projectId,
      );
      _lastError = PairingFailure(
        BookerErrorCodes.mailboxConnectFailed,
        failure.userMessage,
        details: failure.detailsLine,
      );
      _emit(PairingState.failed);
      throw _lastError!;
    } catch (_) {
      availability = MailboxAvailability.offlineDemo;
    }
    if (availability != MailboxAvailability.online) {
      // Surface the SPECIFIC cause the gateway recorded (step +
      // underlying error code) instead of the old generic line.
      // 2026-12-04 real-phone failure: every Firebase failure
      // collapsed into "Could not reach the shop's mailbox", which
      // hid that anonymous sign-in was switched off for the shop's
      // project. When no cause was recorded (a gateway that throws
      // instead of recording), fall back to the generic line.
      final failure = mailbox.lastFailure;
      if (failure != null) {
        _lastError = PairingFailure(
          BookerErrorCodes.mailboxConnectFailed,
          failure.userMessage,
          details: failure.detailsLine,
        );
      } else {
        _lastError = PairingFailure(
          BookerErrorCodes.serverUnreachable,
          "Could not reach the shop's mailbox. Check the connection and "
          'try again.',
        );
      }
      _emit(PairingState.failed);
      throw _lastError!;
    }
    _demoMode = false;
    _emit(PairingState.claiming);
    try {
      final uid = mailbox.anonymousUid;
      if (uid == null || uid.isEmpty) {
        throw PairingFailure(
          BookerErrorCodes.serverError,
          'Could not sign in to the mailbox. Try again.',
        );
      }
      final deviceIdValue =
          await deviceId().timeout(const Duration(seconds: 10));
      final claim = <String, dynamic>{
        MailboxFields.uid: uid,
        MailboxFields.code: pendingCode,
        MailboxFields.deviceId: deviceIdValue,
        MailboxFields.status: MailboxStatus.pending,
      };
      if (deviceName != null && deviceName!.isNotEmpty) {
        claim[MailboxFields.deviceName] = deviceName;
      }
      _reportProgress('Writing the pairing request…');
      final claimId = await mailbox.gateway
          .writeDocument(
            MailboxCollections.pairingClaims,
            claim,
          )
          .timeout(writeTimeout);
      _reportProgress('Waiting for the shop computer…');
      // Wait for a TERMINAL state only. The watcher marks the claim
      // `processing` while it does the database work, then `paired` or
      // `failed`. Waking on any non-`pending` status fails a pairing
      // that is about to succeed (real-phone bug, 2026-12-05: the
      // phone woke on `processing` and threw "could not process"
      // while the server went on to pair it).
      final answer = await mailbox.gateway
          .watchDocument(MailboxCollections.pairingClaims, claimId)
          .firstWhere(
            (doc) =>
                doc != null &&
                (doc[MailboxFields.status] == MailboxStatus.paired ||
                    doc[MailboxFields.status] == MailboxStatus.failed),
            orElse: () => null,
          )
          .timeout(claimTimeout, onTimeout: () => null);
      if (answer == null) {
        throw PairingFailure(
          BookerErrorCodes.serverUnreachable,
          'The shop computer did not answer. Check the connection and '
          'try again — your pairing code is still valid.',
        );
      }
      final status = answer[MailboxFields.status]?.toString() ?? '';
      if (status == MailboxStatus.failed) {
        throw _failureFromWatcher(answer);
      }
      if (status != MailboxStatus.paired) {
        throw PairingFailure(
          BookerErrorCodes.serverError,
          'The shop computer could not process the pairing. Try again.',
        );
      }
      final token = answer[MailboxFields.deviceToken]?.toString();
      if (token == null || token.isEmpty) {
        throw PairingFailure(
          BookerErrorCodes.serverError,
          'The shop computer could not process the pairing. Try again.',
        );
      }
      final booker = answer[MailboxFields.booker];
      final bookerMap = booker is Map ? booker : const {};
      final identity = BusinessIdentity(
        name: answer[MailboxFields.businessName]?.toString() ??
            confirmationBusiness().name,
        bookerName: bookerMap[MailboxFields.bookerName]?.toString() ?? '',
        bookerId: bookerMap[MailboxFields.bookerId] is int
            ? bookerMap[MailboxFields.bookerId] as int
            : null,
        bookerEmail:
            bookerMap[MailboxFields.bookerEmail]?.toString(),
        pairingId: answer[MailboxFields.pairingId] is int
            ? answer[MailboxFields.pairingId] as int
            : null,
        scope: _stringList(answer[MailboxFields.scope]),
        scopeDoesNotInclude:
            _stringList(answer[MailboxFields.scopeDoesNotInclude]),
      );
      await _savePairing(identity, token: token, firebaseConfig: config)
          .timeout(writeTimeout);
      _emit(PairingState.paired);
      return identity;
    } on PairingFailure catch (e) {
      _lastError = e;
      _emit(PairingState.failed);
      rethrow;
    } catch (e) {
      // 2026-12-05: ANY failure after connect used to escape here as a
      // raw exception — a Firestore permission-denied on the claim
      // write, a listen error, a secure-storage failure — and the UI
      // catches only PairingFailure, so the button silently reset and
      // the booker saw nothing at all. Convert every escape into a
      // diagnosable PairingFailure instead: the screen shows the
      // specific cause (step + error code) and Diagnostics records it.
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.firestore,
        error: e,
        projectId: config.projectId,
      );
      _lastError = PairingFailure(
        BookerErrorCodes.mailboxConnectFailed,
        failure.userMessage,
        details: failure.detailsLine,
      );
      _emit(PairingState.failed);
      throw _lastError!;
    }
  }

  /// Maps a watcher `failed` answer (§3.2) to a [PairingFailure].
  /// The watcher's `message` is booker-facing copy and is shown as-is.
  PairingFailure _failureFromWatcher(Map<String, dynamic> answer) {
    final error = answer[MailboxFields.error]?.toString() ?? '';
    final message = answer[MailboxFields.message]?.toString() ?? '';
    switch (error) {
      case ClaimErrorCodes.expired:
        return PairingFailure(
          BookerErrorCodes.codeExpired,
          message.isNotEmpty
              ? message
              : 'This pairing code has expired. Ask the order desk to '
                  'generate a fresh QR in Karobar-App.',
        );
      case ClaimErrorCodes.invalidCode:
        return PairingFailure(
          BookerErrorCodes.codeInvalid,
          message.isNotEmpty
              ? message
              : 'This pairing code was not accepted. Ask the order desk '
                  'for a fresh QR code.',
        );
      case ClaimErrorCodes.alreadyClaimed:
        return PairingFailure(
          BookerErrorCodes.codeAlreadyClaimed,
          message.isNotEmpty
              ? message
              : 'This pairing code was already used. Ask the order desk '
                  'for a fresh QR code.',
        );
      case ClaimErrorCodes.deviceAlreadyPaired:
        return PairingFailure(
          BookerErrorCodes.alreadyPaired,
          message.isNotEmpty
              ? message
              : 'This phone is already paired. Disconnect first, then '
                  'pair again.',
        );
      case ClaimErrorCodes.bookerInactive:
        return PairingFailure(
          BookerErrorCodes.bookerInactive,
          message.isNotEmpty
              ? message
              : 'This booker account is inactive. Ask the order desk '
                  'for help.',
        );
      default:
        return PairingFailure(
          BookerErrorCodes.serverError,
          message.isNotEmpty
              ? message
              : 'The shop computer could not process the pairing. '
                  'Try again.',
        );
    }
  }

  static List<String>? _stringList(Object? value) {
    if (value is! List) return null;
    final items = value.map((e) => e.toString()).toList();
    return items.isEmpty ? null : items;
  }

  Future<void> _savePairing(
    BusinessIdentity identity, {
    String? token,
    ShopFirebaseConfig? firebaseConfig,
  }) async {
    _business = identity;
    if (firebaseConfig != null) {
      _knownConfig = firebaseConfig;
    }
    final prefs = await _prefsInstance();
    await prefs.setBool(_kPaired, true);
    await prefs.setBool(_kDemoMode, _demoMode);
    await prefs.setString(_kBusinessName, identity.name);
    await prefs.setString(_kBookerName, identity.bookerName);
    if (firebaseConfig != null) {
      // Public client config (not a secret) — saved so restore() can
      // re-connect the mailbox and a later manual code can reuse it.
      await prefs.setString(
        _kFirebaseConfig,
        jsonEncode(firebaseConfig.toJson()),
      );
    }
    if (identity.bookerId != null) {
      await prefs.setInt(_kBookerId, identity.bookerId!);
    }
    if (identity.bookerEmail != null) {
      await prefs.setString(_kBookerEmail, identity.bookerEmail!);
    }
    if (identity.pairingId != null) {
      await prefs.setInt(_kPairingId, identity.pairingId!);
    }
    await prefs.setString(
      _kPairedAt,
      DateTime.now().toIso8601String(),
    );
    if (token != null && token.isNotEmpty) {
      await _secureStorage.write(_kDeviceToken, token);
    }
  }

  /// Verifies the desk-issued PIN (A5 "Enter your PIN").
  ///
  /// When a server address is configured ([bookerHttp]), the PIN is
  /// verified against `POST /api/booker/auth/pin` (contract §4.2):
  /// wrong PIN → false; 5 wrong in 2 min → the server answers 429 and
  /// this throws [PairingFailure] (`pin_locked`); a 401 means the
  /// device token was revoked — the pairing is wiped and this throws
  /// [PairingFailure] (`session_expired`).
  ///
  /// When no server address is configured (demo mode), the PIN is
  /// checked against a locally stored hash: the first PIN entered in
  /// demo mode is accepted and stored, so the demo flow never
  /// dead-ends. This is a demo stand-in only — the real check is the
  /// server endpoint above.
  ///
  /// Returns true on match, false on a wrong PIN. Throws
  /// [PairingFailure] when locked out or the session expired.
  Future<bool> verifyPin(String pin) async {
    _validatePinFormat(pin);
    if (_pinLockedUntil != null &&
        DateTime.now().isBefore(_pinLockedUntil!)) {
      throw PairingFailure(
        BookerErrorCodes.pinLocked,
        'Too many wrong PINs. Try again in a minute.',
      );
    }
    final token = await deviceToken();
    if (_bookerHttp != null &&
        _bookerHttp.isConfigured &&
        token != null &&
        token.isNotEmpty) {
      try {
        final result = await _bookerHttp.verifyPin(
          deviceToken: token,
          pin: pin,
        );
        if (result.locked) {
          throw PairingFailure(
            BookerErrorCodes.pinLocked,
            result.retryAfterSeconds != null
                ? 'Too many wrong PINs. Try again in '
                    '${result.retryAfterSeconds} seconds.'
                : 'Too many wrong PINs. Try again in a minute.',
          );
        }
        if (result.valid) {
          _pinFailures.clear();
          _pinLockedUntil = null;
          return true;
        }
        return false;
      } on BookerHttpFailure catch (e) {
        if (e.code == BookerErrorCodes.sessionExpired) {
          // Contract §4: after a 401 the app signs out and wipes.
          await disconnect();
          throw PairingFailure(
            BookerErrorCodes.sessionExpired,
            'Your session expired — this phone was unpaired. Pair it '
            'again from the shop computer.',
          );
        }
        throw PairingFailure(e.code, e.message);
      }
    }
    // Demo path: no server address configured.
    final stored = await _secureStorage.read(_kPinHash);
    if (stored == null || stored.isEmpty) {
      await _secureStorage.write(_kPinHash, _hashPin(pin));
      return true;
    }
    if (_hashPin(pin) == stored) {
      _pinFailures.clear();
      _pinLockedUntil = null;
      return true;
    }
    _pinFailures.add(DateTime.now());
    _pinFailures.removeWhere(
      (t) => DateTime.now().difference(t) > pinFailureWindow,
    );
    if (_pinFailures.length >= maxPinFailures) {
      _pinLockedUntil = DateTime.now().add(pinLockout);
      throw PairingFailure(
        BookerErrorCodes.pinLocked,
        'Too many wrong PINs. Try again in a minute.',
      );
    }
    return false;
  }

  void _validatePinFormat(String pin) {
    if (pin.length != 4 || int.tryParse(pin) == null) {
      throw PairingFailure(
        BookerErrorCodes.pinWrong,
        'Enter your 4-digit PIN.',
      );
    }
  }

  /// Simple salted hash for the locally stored demo PIN. NOT a
  /// substitute for server-side bcrypt verification (contract §4.1) —
  /// demo stand-in only, used when no server address is configured.
  String _hashPin(String pin) {
    // FNV-1a over pin + salt; adequate only as a local demo check.
    var hash = 0x811c9dc5;
    final salted = 'karobar-booker-pin:$pin';
    for (var i = 0; i < salted.length; i++) {
      hash ^= salted.codeUnitAt(i);
      hash = (hash * 0x01000193) & 0xffffffff;
    }
    return hash.toRadixString(16);
  }

  /// Disconnect / re-pair (G3). One business per phone: disconnect
  /// revokes the pairing server-side (`POST /api/booker/pairing/
  /// disconnect`, contract §4.2) when a server address is configured,
  /// then wipes the pairing state (token, PIN, business, paired flag,
  /// saved Firebase config) AND disconnects the shop's Firebase app,
  /// so a fresh pairing to another shop starts with zero shop-A state.
  /// A server failure never blocks the local wipe.
  Future<void> disconnect() async {
    final token = await deviceToken();
    if (_bookerHttp != null &&
        _bookerHttp.isConfigured &&
        token != null &&
        token.isNotEmpty) {
      try {
        await _bookerHttp.disconnect(deviceToken: token);
      } catch (_) {
        // Disconnect must succeed locally even when the server is
        // unreachable — the local wipe below is what matters.
      }
    }
    await _secureStorage.delete(_kDeviceToken);
    await _secureStorage.delete(_kPinHash);
    final prefs = await _prefsInstance();
    await prefs.setBool(_kPaired, false);
    await prefs.remove(_kBusinessName);
    await prefs.remove(_kBookerName);
    await prefs.remove(_kBookerId);
    await prefs.remove(_kBookerEmail);
    await prefs.remove(_kPairingId);
    await prefs.remove(_kPairedAt);
    await prefs.remove(_kFirebaseConfig);
    await prefs.setBool(_kDemoMode, false);
    _business = null;
    _pendingPayload = null;
    _pendingManualCode = null;
    _pendingConfig = null;
    _knownConfig = null;
    _demoMode = false;
    _pinFailures.clear();
    _pinLockedUntil = null;
    // Leave zero shop-A state behind: drop the shop's Firebase app
    // instance too. Best-effort — the local wipe above is what matters.
    try {
      await mailbox.disconnectProject();
    } catch (_) {
      // Never blocks the local wipe.
    }
    _emit(PairingState.disconnected);
  }
}
