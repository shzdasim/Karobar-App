import 'dart:io';

import 'package:cloud_firestore_platform_interface/cloud_firestore_platform_interface.dart';
import 'package:firebase_auth_platform_interface/firebase_auth_platform_interface.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:orderbooker/services/mailbox_service.dart';
import 'package:orderbooker/services/shop_firebase_config.dart';

/// Regression tests for the 2026-12-05 real-phone failure:
/// "Show details" read `Project: karobar-app-de9cc · Step: mailbox
/// access · Error: no-app` — i.e. `FirebaseException ([core/no-app]
/// No Firebase App has been created - call Firebase.initializeApp())`.
///
/// The mailbox CONNECT had succeeded on the phone (diagnostics:
/// Mailbox Online, Signed in anonymously: yes). The failure was the
/// FIRST Firestore use — the claim write in `confirmPairing()`.
///
/// Proven cause (FlutterFire quirk, verified against the installed
/// plugin source — cloud_firestore 7.2.0 /
/// cloud_firestore_platform_interface 8.2.0):
/// `FirebaseFirestore.instanceFor(app: named)` resolves its platform
/// delegate lazily through `FirebaseFirestorePlatform.instance`, and
/// that getter builds the default delegate with `Firebase.app()` —
/// the DEFAULT app — which throws `[core/no-app]` when no default app
/// was ever initialized, even though the caller passed a named app.
/// Auth has no such dependency (its platform instance is a plain
/// singleton), which is exactly why sign-in succeeds on the phone and
/// the claim write is the first thing that fails.
///
/// The fix (in `FirebaseMailboxGateway.connectToProject`): also
/// initialize a DEFAULT Firebase app from the same QR config, so the
/// platform bootstrap can resolve. The default app is never used by
/// app code — Auth/Firestore always go through the named
/// 'shop-mailbox' app via `instanceFor`.
///
/// How this file reproduces it: the Firebase core init is mocked
/// (`TestFirebaseCoreHostApi` — no native side on this VM), Auth is a
/// fake platform delegate (sign-in returns a canned anonymous user),
/// and the Firestore `documentReferenceSet` Pigeon call is mocked to
/// succeed. Everything else is the REAL plugin code: the real
/// `FirebaseMailboxGateway`, the real `FirebaseFirestore` /
/// `FirebaseFirestorePlatform` delegate resolution — which is where
/// `no-app` is thrown. The watcher-listen half (`watchDocument`) is
/// NOT covered here: it needs snapshot EventChannel mocks, and it
/// resolves through the same delegate, so the claim write succeeding
/// proves the delegate resolves. The full phone pairing remains the
/// phone-only proof.
///
/// Test order matters in this file: the first test asserts the plugin
/// quirk with NO app initialized, and the platform-instance cache is
/// process-static — so it must run before any test that creates a
/// Firestore delegate. `flutter test` runs tests in declaration
/// order within a file.

ShopFirebaseConfig _testConfig() => ShopFirebaseConfig(
      apiKey: 'TEST-API-KEY',
      authDomain: 'test-shop-project.firebaseapp.com',
      projectId: 'test-shop-project',
      storageBucket: 'test-shop-project.firebasestorage.app',
      messagingSenderId: '000000000000',
      appId: '1:000000000000:web:0000000000000000000000',
    );

/// Core init mock: no native apps exist (in particular NO default
/// app — the shipped app has no google-services.json and never
/// creates one), and `initializeApp` echoes the requested options
/// back, exactly as the native side would for a named app.
class _FakeCoreApi implements TestFirebaseCoreHostApi {
  @override
  Future<List<CoreInitializeResponse>> initializeCore() async => [];

  @override
  Future<CoreInitializeResponse> initializeApp(
    String appName,
    CoreFirebaseOptions options,
  ) async {
    return CoreInitializeResponse(
      name: appName,
      options: options,
      pluginConstants: {},
    );
  }

  @override
  Future<CoreFirebaseOptions> optionsFromResource() async {
    throw UnimplementedError('optionsFromResource is never called here');
  }
}

class _FakeUser extends UserPlatform {
  _FakeUser(super.auth, super.multiFactor, super.user);
}

class _FakeMultiFactor extends MultiFactorPlatform {
  _FakeMultiFactor(super.auth);
}

class _FakeUserCredential extends UserCredentialPlatform {
  _FakeUserCredential({required super.auth, super.user});
}

/// Auth platform fake: anonymous sign-in returns a canned user. Auth
/// is NOT the code under test here (it works on the phone) — this only
/// lets the real gateway's `connectToProject` reach the Firestore
/// step, which is where `no-app` is thrown.
class _FakeAuthPlatform extends FirebaseAuthPlatform {
  _FakeAuthPlatform({super.appInstance});

  UserPlatform? _user;

  @override
  UserPlatform? get currentUser => _user;

  @override
  set currentUser(UserPlatform? user) => _user = user;

  @override
  FirebaseAuthPlatform delegateFor({required FirebaseApp app}) {
    final delegate = _FakeAuthPlatform(appInstance: app);
    delegate._user = _user;
    return delegate;
  }

  @override
  FirebaseAuthPlatform setInitialValues({
    InternalUserDetails? currentUser,
    String? languageCode,
  }) =>
      this;

  @override
  Future<UserCredentialPlatform> signInAnonymously() async {
    _user ??= _FakeUser(
      this,
      _FakeMultiFactor(this),
      InternalUserDetails(
        userInfo: InternalUserInfo(
          uid: 'test-anonymous-uid',
          isAnonymous: true,
          isEmailVerified: false,
        ),
        providerData: [],
      ),
    );
    return _FakeUserCredential(auth: this, user: _user);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() {
    TestFirebaseCoreHostApi.setUp(_FakeCoreApi());
    FirebaseAuthPlatform.instance = _FakeAuthPlatform();
    // Firestore `documentReferenceSet` (the `.add()` → `.set()` call
    // the claim write ends in): answer success so the write can
    // complete once its delegate resolves. Pre-fix the write never
    // reaches this — it throws `no-app` while resolving the delegate.
    //
    // A RAW mock handler, not a decoded one: the request carries a
    // `FieldValue.serverTimestamp()`, and the production
    // `PigeonCodec` cannot DECODE FieldValue types (they are only
    // handled by `TestFirestoreMessageCodec`) — a decoded handler
    // dies with "Message corrupted" while decoding the request. The
    // raw handler never decodes the request; it just answers the
    // void reply (`[]`) the generated sender expects.
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMessageHandler(
      'dev.flutter.pigeon.cloud_firestore_platform_interface.'
      'FirebaseFirestoreHostApi.documentReferenceSet',
      (ByteData? message) async {
        return const PigeonCodec().encodeMessage(<Object?>[]);
      },
    );
  });

  test('plugin quirk: Firestore bootstrap needs a default app', () {
    // With NO Firebase app initialized at all, resolving ANY
    // Firestore delegate throws `no-app`, because
    // `FirebaseFirestorePlatform.instanceFor` routes through
    // `FirebaseFirestorePlatform.instance`, whose getter calls
    // `Firebase.app()` (the default app). This is the throw Malik's
    // phone produced — it happens in pure Dart, before any platform
    // call, which is why no harness or fake-gateway test ever saw it.
    expect(
      () => FirebaseFirestorePlatform.instance,
      throwsA(
        isA<FirebaseException>()
            .having((e) => e.code, 'code', 'no-app'),
      ),
    );
  });

  test(
    'gateway claim write works with only the named app (no-app fixed)',
    () async {
      // The real gateway, the real plugin Firestore code. Pre-fix
      // this fails: connect succeeds (Auth has no default-app
      // dependency) and then `writeDocument` throws `[core/no-app]`
      // at the first `.collection()` call. Post-fix the gateway also
      // initializes a default app during connect, the delegate
      // resolves, and the write completes.
      final gateway = FirebaseMailboxGateway();
      final availability =
          await gateway.connectToProject(_testConfig());
      expect(availability, MailboxAvailability.online);
      expect(gateway.anonymousUid, 'test-anonymous-uid');
      expect(gateway.currentProjectId, 'test-shop-project');

      final id = await gateway.writeDocument(
        'booker_pairing_claims',
        {
          'uid': 'test-anonymous-uid',
          'code': '0123456789abcdef0123456789abcdef',
          'status': 'pending',
        },
      );
      expect(id, isNotEmpty);
    },
  );

  test('pairing path never touches a default Firebase instance', () {
    // Static audit: the shipped code must never read/write through a
    // default Firebase instance — the named 'shop-mailbox' app is the
    // only one Auth/Firestore ever touch. A default-instance accessor
    // would silently talk to whatever project the default app was
    // initialized with (after a shop switch: the FIRST shop).
    final forbidden = [
      RegExp(r'FirebaseFirestore\.instance(?!For)'),
      RegExp(r'FirebaseAuth\.instance(?!For)'),
      // A bare init with no options reads the native default config
      // (google-services.json) — this app has none.
      RegExp(r'Firebase\.initializeApp\(\s*\)'),
    ];
    for (final entity
        in Directory('lib').listSync(recursive: true)) {
      if (entity is! File || !entity.path.endsWith('.dart')) continue;
      final src = entity.readAsStringSync();
      for (final pattern in forbidden) {
        expect(
          pattern.hasMatch(src),
          isFalse,
          reason: '${entity.path} matches ${pattern.pattern}',
        );
      }
    }
    // The ONE allowed default-app touch: the existence probe inside
    // `_ensureDefaultApp` (mailbox_service.dart). It only CHECKS
    // whether a default app exists so the Firestore platform
    // bootstrap can resolve — it never reads or writes through it.
    // (Counted with its trailing semicolon so the doc comment that
    // names `Firebase.app()` is not counted.)
    final mailbox =
        File('lib/services/mailbox_service.dart').readAsStringSync();
    expect('Firebase.app();'.allMatches(mailbox).length, 1);
    expect(mailbox.contains('_ensureDefaultApp'), isTrue);
  });
}
