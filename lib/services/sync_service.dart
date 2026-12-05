import 'dart:async';

import 'api_contract.dart';
import 'booker_http.dart';
import 'mailbox_service.dart';
import 'pairing_service.dart';

/// First-sync stages (A6) — named stages, no fake percentages
/// (design.md §5.18).
enum SyncStage {
  connecting,
  loadingShops,
  loadingProducts,
  preparingOfflineData,
  done,
}

/// One stage's display state during first sync.
class SyncStageStatus {
  SyncStageStatus(this.stage, this.label, {this.done = false});

  final SyncStage stage;
  final String label;
  bool done;
}

/// Sync health for the Sync Center (F1) and the app-bar pill.
enum SyncHealth { online, offline, syncing, attention, failed }

/// A sync error the booker can act on (F4 error gallery). Copy rule
/// (design.md §5.17): state what happened, what data is safe, next action.
/// Never blame the user.
class SyncErrorInfo {
  SyncErrorInfo({
    required this.title,
    required this.whatHappened,
    required this.dataSafe,
    required this.nextAction,
    required this.actionLabel,
  });

  final String title;
  final String whatHappened;
  final String dataSafe;
  final String nextAction;
  final String actionLabel;
}

/// Error gallery (F4) — every error in design.md §5.17, keyed by an
/// error code. The mailbox/server only ever reports true states.
class ErrorGallery {
  static SyncErrorInfo forCode(String code) {
    switch (code) {
      case BookerErrorCodes.codeExpired:
        return SyncErrorInfo(
          title: 'QR code expired',
          whatHappened:
              'This QR code has expired. Ask the order desk to generate a '
              'fresh QR in Karobar-App.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Scan the fresh QR code.',
          actionLabel: 'Scan again',
        );
      case BookerErrorCodes.codeInvalid:
        return SyncErrorInfo(
          title: 'QR code not recognised',
          whatHappened:
              'This QR code is not a Karobar-App pairing code.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Ask the order desk to show the pairing QR again.',
          actionLabel: 'Try again',
        );
      case BookerErrorCodes.codeAlreadyClaimed:
        return SyncErrorInfo(
          title: 'Pairing code already used',
          whatHappened:
              'This pairing code was already used. Pairing codes work '
              'only once.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Ask the order desk for a fresh QR code.',
          actionLabel: 'Scan again',
        );
      case BookerErrorCodes.alreadyPaired:
        return SyncErrorInfo(
          title: 'This phone is already paired',
          whatHappened:
              'This phone is already paired to a business. One phone '
              'pairs to one business.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Disconnect first, then pair again.',
          actionLabel: 'Disconnect',
        );
      case BookerErrorCodes.bookerInactive:
        return SyncErrorInfo(
          title: 'Booker account inactive',
          whatHappened: 'This booker account is inactive.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Ask the order desk for help.',
          actionLabel: 'Try again',
        );
      case BookerErrorCodes.serverError:
        return SyncErrorInfo(
          title: 'Shop computer could not help',
          whatHappened:
              'The shop computer could not process the request.',
          dataSafe: 'Drafts and queued orders on this phone are safe.',
          nextAction: 'Try again. If it keeps failing, the shop PC may '
              'be offline.',
          actionLabel: 'Retry',
        );
      case BookerErrorCodes.serverUnreachable:
        return SyncErrorInfo(
          title: 'Shop computer did not answer',
          whatHappened:
              'The shop computer could not be reached. It may be off or '
              'offline.',
          dataSafe: 'Drafts and queued orders on this phone are safe.',
          nextAction: 'Check the connection and try again.',
          actionLabel: 'Retry',
        );
      case BookerErrorCodes.offline:
        return SyncErrorInfo(
          title: 'You are offline',
          whatHappened: 'There is no connection right now.',
          dataSafe:
              'Drafts and queued orders stay on this phone and will sync '
              'when you are back online.',
          nextAction: 'Keep working offline — nothing is lost.',
          actionLabel: 'Continue offline',
        );
      case BookerErrorCodes.sessionExpired:
        return SyncErrorInfo(
          title: 'Your session expired',
          whatHappened: 'Sign in again to continue.',
          dataSafe:
              'Drafts and queued orders on this phone are safe.',
          nextAction: 'Enter your PIN to sign in again.',
          actionLabel: 'Sign in again',
        );
      case BookerErrorCodes.syncFailed:
        return SyncErrorInfo(
          title: 'Sync failed',
          whatHappened: 'Some data could not be synced.',
          dataSafe: 'Your data is safe on this phone.',
          nextAction: 'Retry the sync from the Sync Center.',
          actionLabel: 'Retry sync',
        );
      case BookerErrorCodes.pinLocked:
        return SyncErrorInfo(
          title: 'PIN locked for a minute',
          whatHappened: 'Too many wrong PINs were entered.',
          dataSafe: 'Nothing on this phone is affected.',
          nextAction: 'Wait a minute, then try your PIN again.',
          actionLabel: 'Try again',
        );
      default:
        return SyncErrorInfo(
          title: 'Something went wrong',
          whatHappened: 'The app could not complete that step.',
          dataSafe: 'Drafts and queued orders on this phone are safe.',
          nextAction: 'Try again. If it keeps failing, contact the order desk.',
          actionLabel: 'Try again',
        );
    }
  }

  /// All gallery entries, in design.md order.
  static const List<String> allCodes = [
    BookerErrorCodes.codeExpired,
    BookerErrorCodes.codeInvalid,
    BookerErrorCodes.codeAlreadyClaimed,
    BookerErrorCodes.alreadyPaired,
    BookerErrorCodes.bookerInactive,
    BookerErrorCodes.serverError,
    BookerErrorCodes.sessionExpired,
    BookerErrorCodes.offline,
    BookerErrorCodes.serverUnreachable,
    BookerErrorCodes.syncFailed,
    BookerErrorCodes.pinLocked,
  ];
}

/// First sync (A6) + ongoing sync state (F1/F2).
class SyncService {
  SyncService({required this.mailbox, this.pairing, this.bookerHttp});

  final MailboxService mailbox;

  /// Needed for the device token on the sync/state call.
  final PairingService? pairing;

  /// Phone-endpoint client. Correction 1: this is the mailbox
  /// transport in production ([MailboxTransport]) — no server address
  /// is configured anywhere; `isConfigured` is true on it and the
  /// live step below runs over the mailbox.
  final BookerHttpClient? bookerHttp;

  SyncHealth health = SyncHealth.online;
  DateTime? lastSuccessfulSync;
  int failedItems = 0;
  int waitingToSync = 0;

  /// Stamps from the last successful `GET /api/booker/sync/state`
  /// (contract §4.2). Stage 1 proves the call authenticates and the
  /// stamps are stable; Stage 2 implements the deltas against them.
  SyncStateStamps? syncState;

  List<SyncStageStatus> get stages => [
        SyncStageStatus(SyncStage.connecting, 'Connecting…'),
        SyncStageStatus(SyncStage.loadingShops, 'Loading shops…'),
        SyncStageStatus(
          SyncStage.loadingProducts,
          'Loading products and prices…',
        ),
        SyncStageStatus(
          SyncStage.preparingOfflineData,
          'Preparing offline data…',
        ),
      ];

  /// Runs the first sync, reporting each stage as it completes.
  ///
  /// Live (not demo) requires two things: the mailbox reachable and
  /// a device token. The live step is `GET /api/booker/sync/state`
  /// (contract §4.2) over the mailbox — it proves the token
  /// authenticates and records the version stamps. The
  /// catalogue/shops/schemes pull itself is Stage 2, so the stages
  /// complete against local sample data for now.
  ///
  /// In demo mode the stages complete against the local sample data so
  /// the flow never dead-ends; the result is marked demo so the UI can
  /// say so honestly.
  ///
  /// Throws [PairingFailure] (`session_expired`) when the token was
  /// revoked — the caller signs the booker out.
  Future<({bool demo, List<SyncStageStatus> stages})> runFirstSync({
    void Function(SyncStageStatus stage)? onStage,
  }) async {
    final stageList = stages;
    health = SyncHealth.syncing;
    final availability = await mailbox.ensureOnline();
    var demo = availability != MailboxAvailability.online;
    if (!demo) {
      final token = await pairing?.deviceToken();
      if (bookerHttp == null ||
          !bookerHttp!.isConfigured ||
          token == null ||
          token.isEmpty) {
        demo = true;
      } else {
        try {
          syncState = await bookerHttp!.fetchSyncState(deviceToken: token);
        } on BookerHttpFailure catch (e) {
          if (e.code == BookerErrorCodes.sessionExpired) {
            throw PairingFailure(e.code, e.message);
          }
          throw PairingFailure(e.code, e.message);
        }
      }
    }
    for (final stage in stageList) {
      stage.done = true;
      onStage?.call(stage);
    }
    lastSuccessfulSync = DateTime.now();
    health = demo ? SyncHealth.attention : SyncHealth.online;
    return (demo: demo, stages: stageList);
  }

  /// Marks a failed sync item (F1 "Retry failed item").
  void recordFailure() {
    failedItems++;
    health = SyncHealth.failed;
  }

  void clearFailures() {
    failedItems = 0;
    if (health == SyncHealth.failed) health = SyncHealth.online;
  }
}
