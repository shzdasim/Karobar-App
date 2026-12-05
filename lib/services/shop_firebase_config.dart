/// The Firebase client config for ONE shop's mailbox.
///
/// Multi-shop (2026-12-04): the pairing QR carries the full client
/// config for the shop that generated it (api-contract.md §2), so the
/// phone can pair with any shop's Firebase project — no project is
/// baked into the app any more. [QrPayload] parses this from the QR's
/// `firebase` object; [PairingService] persists it alongside the
/// pairing record and re-connects the mailbox to it on restore.
///
/// These are PUBLIC client config values — the same sensitivity as the
/// old generated options file (a web apiKey/appId pair identifies the
/// Firebase project, it is not a credential). They are NEVER a secret:
/// no service-account key, no device token, no pairing code ever lives
/// here. Never log the apiKey.
class ShopFirebaseConfig {
  const ShopFirebaseConfig({
    required this.apiKey,
    required this.authDomain,
    required this.projectId,
    required this.storageBucket,
    required this.messagingSenderId,
    required this.appId,
  });

  /// Parses the QR's `firebase` object. Throws [FormatException] when
  /// a field is missing or empty — the caller ([QrPayload.parse])
  /// turns that into the `qr_outdated` refusal.
  factory ShopFirebaseConfig.fromJson(Map<String, dynamic> json) {
    String field(String key) {
      final value = json[key]?.toString() ?? '';
      if (value.isEmpty) {
        throw FormatException(
          'ShopFirebaseConfig: missing or empty field "$key".',
        );
      }
      return value;
    }

    return ShopFirebaseConfig(
      apiKey: field('apiKey'),
      authDomain: field('authDomain'),
      projectId: field('projectId'),
      storageBucket: field('storageBucket'),
      messagingSenderId: field('messagingSenderId'),
      appId: field('appId'),
    );
  }

  /// The six fields, exactly as they appear in the QR's `firebase`
  /// object.
  Map<String, dynamic> toJson() => {
        'apiKey': apiKey,
        'authDomain': authDomain,
        'projectId': projectId,
        'storageBucket': storageBucket,
        'messagingSenderId': messagingSenderId,
        'appId': appId,
      };

  /// Firebase web apiKey (public client key, not a secret).
  final String apiKey;

  /// Firebase auth domain, e.g. `<projectId>.firebaseapp.com`.
  final String authDomain;

  /// Firebase project id. Must equal the QR's top-level `project`.
  final String projectId;

  /// Cloud Storage bucket.
  final String storageBucket;

  /// Firebase messaging sender id.
  final String messagingSenderId;

  /// Firebase app id.
  final String appId;

  @override
  bool operator ==(Object other) =>
      other is ShopFirebaseConfig &&
      other.apiKey == apiKey &&
      other.authDomain == authDomain &&
      other.projectId == projectId &&
      other.storageBucket == storageBucket &&
      other.messagingSenderId == messagingSenderId &&
      other.appId == appId;

  @override
  int get hashCode => Object.hash(
        apiKey,
        authDomain,
        projectId,
        storageBucket,
        messagingSenderId,
        appId,
      );

  @override
  String toString() => 'ShopFirebaseConfig(projectId: $projectId)';
}
