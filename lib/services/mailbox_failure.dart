import 'dart:async';

import 'package:firebase_core/firebase_core.dart';

import 'network_error.dart';

/// Which step of the mailbox connect failed.
///
/// `connectToProject` runs three steps in order: drop a previous
/// shop's Firebase app, initialise the named app from the QR's config,
/// then sign in anonymously. The failure is in the phone's Firebase
/// connect path (init/auth) — never in the claim write, which runs
/// only after a successful connect. Recording the step is what turns
/// the old generic "Could not reach the shop's mailbox" into a
/// diagnosable cause on a real phone.
enum MailboxConnectStage {
  /// Dropping the previous shop's Firebase app before switching.
  deleteOldApp,

  /// `Firebase.initializeApp` with the QR's web config.
  init,

  /// Anonymous sign-in (`signInAnonymously`).
  signIn,

  /// A Firestore call after connecting (not used by connect today,
  /// kept so a future Firestore probe maps here too).
  firestore,

  /// The failure could not be attributed to a step.
  unknown,
}

extension MailboxConnectStageLabel on MailboxConnectStage {
  String get label => switch (this) {
        MailboxConnectStage.deleteOldApp => 'switching project',
        MailboxConnectStage.init => 'starting Firebase',
        MailboxConnectStage.signIn => 'anonymous sign-in',
        MailboxConnectStage.firestore => 'mailbox access',
        MailboxConnectStage.unknown => 'connecting',
      };
}

/// A captured mailbox-connect failure: the step, the underlying error
/// code, and two messages — a short technical line for Diagnostics and
/// plain-language booker-facing copy for the pairing error screen.
///
/// NEVER contains a secret: only the (public) project id, the step and
/// the error code travel here. The apiKey, appId and any token are
/// stripped by [_sanitize] and never stored.
class MailboxConnectFailure {
  MailboxConnectFailure({
    required this.stage,
    required this.code,
    required this.userMessage,
    required this.technicalMessage,
    this.projectId,
  });

  /// Builds a failure from whatever [connectToProject] caught.
  /// [error] is the raw exception; [codeOverride] lets a caller that
  /// already parsed the code (e.g. the REST gateway reading the
  /// Identity Toolkit error body) supply it directly.
  factory MailboxConnectFailure.fromError({
    required MailboxConnectStage stage,
    required Object error,
    String? projectId,
    String? codeOverride,
    String? technicalOverride,
  }) {
    final code = codeOverride ?? _codeOf(error);
    return MailboxConnectFailure(
      stage: stage,
      code: code,
      userMessage: _userMessageFor(stage: stage, code: code, error: error,
          projectId: projectId),
      technicalMessage: technicalOverride ??
          _technicalMessageFor(code: code, error: error),
      projectId: projectId,
    );
  }

  /// A failure with no underlying exception — e.g. the fake gateway
  /// reporting "offline". The stage/code still name the cause.
  factory MailboxConnectFailure.network({
    MailboxConnectStage stage = MailboxConnectStage.unknown,
    String? projectId,
  }) {
    return MailboxConnectFailure(
      stage: stage,
      code: 'network-request-failed',
      userMessage: _userMessageFor(
        stage: stage,
        code: 'network-request-failed',
        error: null,
        projectId: projectId,
      ),
      technicalMessage: 'No network response from Google servers.',
      projectId: projectId,
    );
  }

  final MailboxConnectStage stage;

  /// The underlying error code, e.g. `operation-not-allowed`,
  /// `network-request-failed`, `api-key-not-valid`, or `timeout`.
  final String code;

  /// Plain-language cause + what to do. Shown on the pairing error
  /// screen. Never contains a secret.
  final String userMessage;

  /// Short technical line for the Diagnostics screen (code-based
  /// wording plus a sanitised fragment of the raw message).
  final String technicalMessage;

  /// The Firebase project the phone was trying to reach (public
  /// client-config value, not a secret). Null when unknown.
  final String? projectId;

  /// One-line summary for Diagnostics / support: project, step, code.
  String get detailsLine {
    final project = projectId ?? 'unknown project';
    return 'Project: $project · Step: ${stage.label} · Error: $code';
  }

  @override
  String toString() => 'MailboxConnectFailure($detailsLine)';

  static String _codeOf(Object error) {
    if (error is FirebaseException) return error.code;
    if (error is TimeoutException) return 'timeout';
    if (isNetworkError(error)) return 'network-request-failed';
    return 'unknown';
  }

  static String _technicalMessageFor({
    required String code,
    required Object? error,
  }) {
    final canned = switch (code) {
      'operation-not-allowed' =>
        'Anonymous sign-in is disabled for this project.',
      'network-request-failed' =>
        'No network response from Google servers.',
      'api-key-not-valid' || 'invalid-api-key' =>
        'The API key was rejected by Google.',
      'project-not-found' => 'Google reports no such Firebase project.',
      'too-many-requests' => 'Sign-in attempts are being throttled.',
      'app-not-authorized' =>
        'This app is not authorised for this Firebase project.',
      'permission-denied' =>
        'Firestore rules refused the request.',
      'unavailable' => 'Google servers did not answer.',
      'timeout' => 'The request timed out after 20 seconds.',
      'duplicate-app' => 'A conflicting Firebase app already exists.',
      'invalid-app' => 'The Firebase options could not be used.',
      'no-app' =>
        'No Firebase app was created on this phone (core/no-app).',
      _ => null,
    };
    if (canned != null) return canned;
    if (error == null) return 'Connection failed ($code).';
    final raw = _sanitize(error.toString());
    if (raw.isEmpty) return 'Connection failed ($code).';
    return raw.length > 200 ? '${raw.substring(0, 200)}…' : raw;
  }

  static String _userMessageFor({
    required MailboxConnectStage stage,
    required String code,
    required Object? error,
    required String? projectId,
  }) {
    final project = projectId ?? 'this shop';
    return switch (code) {
      // The leading suspect for the 2026-12-04 real-phone failure:
      // karobar-app-de9cc was a brand-new project. Firebase ships
      // every sign-in provider DISABLED — Anonymous must be switched
      // on in the console, and the web app's "Connection test passed"
      // uses the Admin SDK, which never touches Auth providers, so it
      // passes with Anonymous off. Docs:
      // firebase.google.com/docs/auth/flutter/anonymous-auth
      'operation-not-allowed' =>
        'Anonymous sign-in is switched off for the shop\'s Firebase '
            'project ($project). The order desk must enable it: open '
            'the Firebase console for $project → Authentication → '
            'Sign-in method → Anonymous → Enable → Save. Then '
            'generate a fresh QR and scan it again.',
      'network-request-failed' =>
        'This phone could not reach Google\'s servers. Check that '
            'the phone\'s Wi-Fi has working internet (try opening a '
            'web page), then try again.',
      'api-key-not-valid' || 'invalid-api-key' =>
        'Google rejected the Firebase settings in this QR (bad API '
            'key). Ask the order desk to re-save the Firebase '
            'connection on the Bookers page and generate a fresh QR.',
      'project-not-found' =>
        'Google says the Firebase project in this QR ($project) does '
            'not exist. Ask the order desk to check the project on '
            'the Bookers page and generate a fresh QR.',
      'too-many-requests' =>
        'Too many sign-in attempts — wait a few minutes and try again.',
      'app-not-authorized' =>
        'This app is not authorised for the shop\'s Firebase project '
            '($project). The order desk should check the Firebase '
            'console → Project settings → Your apps, and whether the '
            'API key is restricted in Google Cloud console.',
      'permission-denied' =>
        'The shop\'s mailbox refused the connection (Firestore '
            'rules). Ask the order desk to publish the pairing rules '
            'for $project in the Firebase console.',
      'unavailable' =>
        'Google\'s servers did not answer. Try again in a moment.',
      'timeout' =>
        'The connection timed out after 20 seconds. Check the '
            'phone\'s internet and try again.',
      'duplicate-app' || 'invalid-app' =>
        'The shop\'s Firebase settings in this QR could not be used '
            'on this phone. Restart the app and scan a fresh QR — if '
            'it still fails, reinstall the app and try again.',
      'no-app' =>
        'The shop\'s mailbox could not be started on this phone '
            '(Firebase app missing). Restart the app and scan a fresh '
            'QR — if it still fails, reinstall the app and try again.',
      _ =>
        'Could not connect to the shop\'s mailbox ($code). Try again '
            '— if it keeps failing, open Diagnostics from this screen '
            'and send the details to the order desk.',
    };
  }

  /// Strips anything secret-shaped from a raw exception message
  /// before it is stored or shown: Firebase API keys, app ids and
  /// bearer tokens. Project ids and error codes pass through.
  static String _sanitize(String raw) {
    var out = raw;
    // Firebase web API keys: AIza + 35 chars.
    out = out.replaceAll(RegExp(r'AIza[0-9A-Za-z\-_]{35}'), '[api-key]');
    // Firebase app ids: 1:<digits>:<platform>:<hex>.
    out = out.replaceAll(
      RegExp(r'1:\d+:[a-z]+:[0-9a-fA-F]+'),
      '[app-id]',
    );
    // Bearer tokens / long token-looking runs.
    out = out.replaceAll(RegExp(r'Bearer\s+\S+'), 'Bearer [token]');
    return out.trim();
  }
}
