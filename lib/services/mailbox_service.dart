import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';

import 'api_contract.dart';
import 'mailbox_failure.dart';
import 'shop_firebase_config.dart';

/// How the phone reaches the mailbox.
///
/// Mirrors the proven Stage 0 spike (`stage-0-spike/phone-sim.cjs`):
/// anonymous sign-in, then Firestore reads/writes. The phone never talks
/// to the shop PC directly and never holds a service-account key.
///
/// Multi-shop (2026-12-04): the mailbox project is NOT baked in — it
/// comes from the scanned QR ([ShopFirebaseConfig]) and the gateway
/// connects to it with [MailboxGateway.connectToProject]. There is no
/// default Firebase app and no generated options file any more.
enum MailboxAvailability {
  /// Firebase initialised and anonymous sign-in succeeded.
  online,

  /// Firebase could not be reached/initialised (no network, no Android
  /// app registered yet, bad config). The app keeps working in demo mode.
  offlineDemo,

  /// Not attempted yet.
  unknown,
}

/// Minimal mailbox surface the services above it need. Kept behind an
/// interface so tests and the offline demo can substitute a fake without
/// touching Firebase.
abstract class MailboxGateway {
  MailboxAvailability get availability;
  String? get anonymousUid;

  /// The Firebase project the gateway is currently connected to, or
  /// null when no project is connected.
  String? get currentProjectId;

  /// The last connect failure, if the most recent [connectToProject]
  /// (or [ensureOnline]) failed — the step, the underlying error code
  /// and plain-language cause. Null after a successful connect and
  /// when no connect has been attempted. This is what stops a failure
  /// being swallowed into a generic "could not reach" message: the
  /// pairing service reads it and shows the specific cause. Never
  /// contains a secret (see [MailboxConnectFailure]).
  MailboxConnectFailure? get lastFailure;

  /// The Firebase project id of the most recent connect attempt,
  /// whether it succeeded or failed. The Diagnostics screen shows
  /// this even when the connect failed (unlike [currentProjectId],
  /// which is only set on success).
  String? get lastAttemptedProjectId;

  Future<MailboxAvailability> ensureOnline();

  /// (Re)connects the mailbox to the given shop's Firebase project
  /// and signs in anonymously. Never throws — on any Firebase failure
  /// it reports [MailboxAvailability.offlineDemo] and records the
  /// cause in [lastFailure] (see [MailboxConnectFailure]).
  Future<MailboxAvailability> connectToProject(ShopFirebaseConfig config);

  /// Disconnects from the current project: drops the Firebase app
  /// instance, clears the auth/Firestore refs and the uid, and resets
  /// availability to [MailboxAvailability.unknown]. Never throws.
  Future<void> disconnectProject();

  Future<String> writeDocument(String collection, Map<String, dynamic> data);
  Stream<Map<String, dynamic>?> watchDocument(String collection, String id);
  Future<void> updateDocument(
    String collection,
    String id,
    Map<String, dynamic> data,
  );
  Future<Map<String, dynamic>?> readDocument(String collection, String id);
}

/// Firebase implementation of [MailboxGateway].
///
/// Uses a NAMED Firebase app ('shop-mailbox') built from the
/// [ShopFirebaseConfig] the QR carried — never the default app, so no
/// project is ever baked into the app. Connecting to a different
/// project deletes the old named app first; connecting to the same
/// project reuses it (and its signed-in user).
class FirebaseMailboxGateway implements MailboxGateway {
  FirebaseMailboxGateway({this._firestore, this._auth});

  /// Name of the per-shop Firebase app. One phone pairs to one shop
  /// at a time, so one named app is enough.
  static const String appName = 'shop-mailbox';

  FirebaseFirestore? _firestore;
  FirebaseAuth? _auth;
  ShopFirebaseConfig? _config;
  String? _currentProjectId;
  MailboxAvailability _availability = MailboxAvailability.unknown;
  String? _uid;

  /// The last connect failure (see [MailboxGateway.lastFailure]).
  /// Cleared on a successful connect and on [disconnectProject].
  MailboxConnectFailure? _lastFailure;

  /// The project id of the most recent connect attempt.
  String? _lastAttemptedProjectId;

  @override
  MailboxConnectFailure? get lastFailure => _lastFailure;

  @override
  String? get lastAttemptedProjectId => _lastAttemptedProjectId;

  @override
  MailboxAvailability get availability => _availability;

  @override
  String? get anonymousUid => _uid;

  @override
  String? get currentProjectId => _currentProjectId;

  /// Timeouts so no Firebase step can hang forever on a real phone.
  /// 2026-12-05 real-phone failure: tapping "Connect this business"
  /// produced NOTHING — no spinner, no error. The loading state was
  /// real (the button had gone disabled) but the flow could stall
  /// silently in a step with no timeout (notably `initializeApp` and
  /// the Firestore write), and a failure after connect escaped as a
  /// raw exception the UI never showed. Every step below now has a
  /// bound, and the service above converts any escape into a
  /// PairingFailure with diagnostics.
  static const Duration initTimeout = Duration(seconds: 20);
  static const Duration deleteTimeout = Duration(seconds: 10);
  static const Duration signInTimeout = Duration(seconds: 20);
  static const Duration firestoreTimeout = Duration(seconds: 20);

  @override
  Future<MailboxAvailability> ensureOnline() async {
    if (_availability == MailboxAvailability.online) {
      return _availability;
    }
    // No project connected: there is nothing to initialise from. The
    // project comes from the scanned QR (connectToProject) — never
    // initialise a default or baked-in app here.
    if (_config == null) {
      _availability = MailboxAvailability.offlineDemo;
      return _availability;
    }
    return connectToProject(_config!);
  }

  @override
  Future<MailboxAvailability> connectToProject(
    ShopFirebaseConfig config,
  ) async {
    _lastAttemptedProjectId = config.projectId;
    _lastFailure = null;
    var stage = MailboxConnectStage.init;
    try {
      _config = config;
      final existing = _namedApp();
      if (existing != null &&
          existing.options.projectId == config.projectId) {
        // Same project: reuse the app (and its signed-in user).
        _auth ??= FirebaseAuth.instanceFor(app: existing);
        _firestore ??= FirebaseFirestore.instanceFor(app: existing);
        await _ensureDefaultApp(config);
        stage = MailboxConnectStage.signIn;
        await _signInAnonymous();
        _currentProjectId = config.projectId;
        return _availability;
      }
      if (existing != null) {
        // Different project: delete the old app before initialising
        // the new one — one phone, one shop's mailbox at a time.
        // Bounded: a delete that never returns used to hang the
        // pairing screen with no error at all.
        stage = MailboxConnectStage.deleteOldApp;
        await existing.delete().timeout(deleteTimeout);
        _auth = null;
        _firestore = null;
        _uid = null;
        _currentProjectId = null;
      }
      stage = MailboxConnectStage.init;
      final app = await Firebase.initializeApp(
        name: appName,
        options: _optionsFor(config),
      ).timeout(initTimeout);
      _auth = FirebaseAuth.instanceFor(app: app);
      _firestore = FirebaseFirestore.instanceFor(app: app);
      await _ensureDefaultApp(config);
      stage = MailboxConnectStage.signIn;
      await _signInAnonymous();
      _currentProjectId = config.projectId;
      return _availability;
    } catch (e) {
      // Never throw out of the gateway into the UI — but never swallow
      // the cause either: record the step + the underlying error so
      // the pairing screen can show the SPECIFIC cause (2026-12-04
      // real-phone failure: this used to collapse every Firebase
      // failure into offlineDemo with the cause lost).
      _lastFailure = MailboxConnectFailure.fromError(
        stage: stage,
        error: e,
        projectId: config.projectId,
      );
      _availability = MailboxAvailability.offlineDemo;
      return _availability;
    }
  }

  @override
  Future<void> disconnectProject() async {
    try {
      final existing = _namedApp();
      if (existing != null) {
        await existing.delete();
      }
    } catch (_) {
      // Best-effort: the local refs are cleared regardless.
    }
    _auth = null;
    _firestore = null;
    _uid = null;
    _config = null;
    _currentProjectId = null;
    _lastFailure = null;
    _lastAttemptedProjectId = null;
    _availability = MailboxAvailability.unknown;
  }

  FirebaseApp? _namedApp() {
    try {
      return Firebase.app(appName);
    } catch (_) {
      return null;
    }
  }

  /// The QR config as Firebase options (the named app and the
  /// default app below are built from the same config).
  FirebaseOptions _optionsFor(ShopFirebaseConfig config) {
    return FirebaseOptions(
      apiKey: config.apiKey,
      appId: config.appId,
      messagingSenderId: config.messagingSenderId,
      projectId: config.projectId,
      authDomain: config.authDomain,
      storageBucket: config.storageBucket,
    );
  }

  /// Ensures a DEFAULT Firebase app exists, built from the same QR
  /// config as the named app.
  ///
  /// FlutterFire quirk (cloud_firestore 7.2.0, verified against the
  /// installed plugin source): `FirebaseFirestore.instanceFor(app:
  /// named)` resolves its platform delegate lazily through
  /// `FirebaseFirestorePlatform.instance`, whose getter calls
  /// `Firebase.app()` — the DEFAULT app — and throws `[core/no-app]`
  /// when no default app was ever initialized, even though the caller
  /// passed a named app. Auth has no such dependency (its platform
  /// instance is a plain singleton), which is why anonymous sign-in
  /// succeeds on the phone and the FIRST Firestore use — the claim
  /// write — is what fails with `no-app` at step "mailbox access"
  /// (real-phone failure 2026-12-05, project karobar-app-de9cc).
  ///
  /// The default app is NEVER used by app code: Auth and Firestore
  /// always go through the named 'shop-mailbox' app via `instanceFor`
  /// (see the static audit in test/no_app_firestore_test.dart). It
  /// exists only so the Firestore platform bootstrap can resolve.
  /// A default app cannot be deleted, so after a shop switch it keeps
  /// pointing at the first shop — harmless, because nothing reads it:
  /// `instanceFor(app: named)` returns a delegate for the named app
  /// regardless of which project the default app holds.
  Future<void> _ensureDefaultApp(ShopFirebaseConfig config) async {
    try {
      Firebase.app();
      return; // A default app already exists (any project): enough.
    } on FirebaseException catch (e) {
      if (e.code != 'no-app') rethrow;
      // No default app — create one from the same QR config.
    }
    await Firebase.initializeApp(
      options: _optionsFor(config),
    ).timeout(initTimeout);
  }

  Future<void> _signInAnonymous() async {
    final auth = _auth!;
    final current = auth.currentUser;
    if (current != null && current.uid.isNotEmpty) {
      _uid = current.uid;
      _availability = MailboxAvailability.online;
      return;
    }
    final credential = await auth.signInAnonymously().timeout(
          signInTimeout,
        );
    _uid = credential.user?.uid;
    if (_uid == null || _uid!.isEmpty) {
      throw StateError('Anonymous sign-in returned no user.');
    }
    _availability = MailboxAvailability.online;
  }

  void _requireOnline() {
    if (_availability != MailboxAvailability.online || _firestore == null) {
      throw StateError(
        'Mailbox is not online (demo mode). '
        'Call connectToProject() first.',
      );
    }
  }

  @override
  Future<String> writeDocument(
    String collection,
    Map<String, dynamic> data,
  ) async {
    _requireOnline();
    // Bounded: a Firestore write with no server acknowledgement used
    // to hang the pairing screen forever (offline it queues and the
    // Future never completes).
    final ref = await _firestore!
        .collection(collection)
        .add({...data, MailboxFields.createdAt: FieldValue.serverTimestamp()})
        .timeout(firestoreTimeout);
    return ref.id;
  }

  @override
  Stream<Map<String, dynamic>?> watchDocument(String collection, String id) {
    _requireOnline();
    return _firestore!
        .collection(collection)
        .doc(id)
        .snapshots()
        .map((snap) => snap.data());
  }

  @override
  Future<void> updateDocument(
    String collection,
    String id,
    Map<String, dynamic> data,
  ) async {
    _requireOnline();
    await _firestore!.collection(collection).doc(id).update({
      ...data,
      MailboxFields.updatedAt: FieldValue.serverTimestamp(),
    }).timeout(firestoreTimeout);
  }

  @override
  Future<Map<String, dynamic>?> readDocument(String collection, String id) async {
    _requireOnline();
    final snap =
        await _firestore!.collection(collection).doc(id).get().timeout(
              firestoreTimeout,
            );
    return snap.data();
  }
}

/// In-memory fake used by tests and by the offline demo path. It never
/// touches the network and never pretends to be live Firebase.
///
/// `online` models network reachability: [ensureOnline] and
/// [connectToProject] report online only while it is true. Availability
/// is derived from that flag (unlike the Firebase gateway, the fake has
/// no app instance to delete), while [currentProjectId] tracks which
/// project [connectToProject] last connected to — cleared by
/// [disconnectProject].
class FakeMailboxGateway implements MailboxGateway {
  FakeMailboxGateway({this.online = true});

  bool online;

  /// Test hook: when set, [connectToProject] fails with this exact
  /// failure (as the real gateway would after a Firebase error) and
  /// reports offlineDemo. Lets tests prove the pairing screen shows
  /// the SPECIFIC cause, not the generic line.
  MailboxConnectFailure? simulatedFailure;

  MailboxConnectFailure? _lastFailure;
  String? _lastAttemptedProjectId;

  @override
  MailboxConnectFailure? get lastFailure => _lastFailure;

  @override
  String? get lastAttemptedProjectId => _lastAttemptedProjectId;

  final Map<String, Map<String, Map<String, dynamic>>> _docs = {};
  final Map<String, StreamController<Map<String, dynamic>?>> _watchers = {};
  int _counter = 0;
  String? _currentProjectId;

  @override
  MailboxAvailability get availability =>
      online ? MailboxAvailability.online : MailboxAvailability.offlineDemo;

  @override
  String? get anonymousUid => online ? 'fake-anonymous-uid' : null;

  @override
  String? get currentProjectId => _currentProjectId;

  @override
  Future<MailboxAvailability> ensureOnline() async => availability;

  @override
  Future<MailboxAvailability> connectToProject(
    ShopFirebaseConfig config,
  ) async {
    _lastAttemptedProjectId = config.projectId;
    if (simulatedFailure != null) {
      _lastFailure = simulatedFailure;
      return MailboxAvailability.offlineDemo;
    }
    if (!online) {
      // Offline is itself a diagnosable cause: record it as a
      // network failure so the pairing screen says "check the
      // phone's internet" instead of the generic line.
      _lastFailure = MailboxConnectFailure.network(
        projectId: config.projectId,
      );
      return MailboxAvailability.offlineDemo;
    }
    _lastFailure = null;
    _currentProjectId = config.projectId;
    return MailboxAvailability.online;
  }

  @override
  Future<void> disconnectProject() async {
    _currentProjectId = null;
    _lastFailure = null;
    _lastAttemptedProjectId = null;
  }

  @override
  Future<String> writeDocument(
    String collection,
    Map<String, dynamic> data,
  ) async {
    if (!online) {
      throw StateError('Mailbox is not online (demo mode).');
    }
    final id = 'fake-doc-${_counter++}';
    (_docs[collection] ??= {})[id] = Map.of(data);
    _watchers['$collection/$id']?.add(Map.of(data));
    return id;
  }

  @override
  Stream<Map<String, dynamic>?> watchDocument(String collection, String id) {
    final key = '$collection/$id';
    final updates = _watchers.putIfAbsent(
      key,
      () => StreamController<Map<String, dynamic>?>.broadcast(),
    );
    final existing = _docs[collection]?[id];
    // A plain single-subscription controller fed by the broadcast
    // updates. Do NOT use Stream.multi + addStream here (that chain
    // never delivers under flutter_test's fake async), and do NOT set
    // onCancel on the forwarding controller (it stalls delivery under
    // fake async too — verified 2026-12-04). The forwarding
    // subscription is intentionally left running: this is a test fake,
    // and the gateway is discarded with the test.
    final out = StreamController<Map<String, dynamic>?>();
    if (existing != null) {
      out.add(Map.of(existing));
    }
    updates.stream.listen(out.add);
    return out.stream;
  }

  /// Test helper: simulate the PC watcher answering a document.
  void answerDocument(
    String collection,
    String id,
    Map<String, dynamic> data,
  ) {
    (_docs[collection] ??= {})[id] = Map.of(data);
    _watchers['$collection/$id']?.add(Map.of(data));
  }

  @override
  Future<void> updateDocument(
    String collection,
    String id,
    Map<String, dynamic> data,
  ) async {
    if (!online) {
      throw StateError('Mailbox is not online (demo mode).');
    }
    final doc = (_docs[collection] ??= {})[id] ?? <String, dynamic>{};
    doc.addAll(data);
    _docs[collection]![id] = doc;
    _watchers['$collection/$id']?.add(Map.of(doc));
  }

  @override
  Future<Map<String, dynamic>?> readDocument(String collection, String id) async {
    if (!online) return null;
    final doc = _docs[collection]?[id];
    return doc == null ? null : Map.of(doc);
  }
}

/// The mailbox service the rest of the app uses. Holds one gateway and
/// exposes the availability state; pairing/sync services build on it.
class MailboxService {
  MailboxService({MailboxGateway? gateway})
      : gateway = gateway ?? FirebaseMailboxGateway();

  final MailboxGateway gateway;

  MailboxAvailability get availability => gateway.availability;
  bool get isOnline => availability == MailboxAvailability.online;
  String? get anonymousUid => gateway.anonymousUid;

  /// The Firebase project the mailbox is connected to, or null when
  /// no project is connected (multi-shop: from the scanned QR).
  String? get currentProjectId => gateway.currentProjectId;

  /// The last connect failure, if the most recent connect failed
  /// (see [MailboxGateway.lastFailure]). Null after a successful
  /// connect. The pairing error screen reads this for the specific
  /// cause; the Diagnostics screen shows it verbatim.
  MailboxConnectFailure? get lastFailure => gateway.lastFailure;

  /// The project id of the most recent connect attempt, whether it
  /// succeeded or failed.
  String? get lastAttemptedProjectId => gateway.lastAttemptedProjectId;

  Future<MailboxAvailability> ensureOnline() => gateway.ensureOnline();

  /// Connects the mailbox to the given shop's Firebase project
  /// (see [MailboxGateway.connectToProject]).
  Future<MailboxAvailability> connectToProject(ShopFirebaseConfig config) =>
      gateway.connectToProject(config);

  /// Disconnects from the current project
  /// (see [MailboxGateway.disconnectProject]).
  Future<void> disconnectProject() => gateway.disconnectProject();
}
