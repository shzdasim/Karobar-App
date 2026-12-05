import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import '../state/app_state.dart';
import '../services/mailbox_service.dart';
import '../widgets/common.dart';

/// Diagnostics — a lightweight, on-phone view for debugging a pairing
/// failure without a computer (added after the 2026-12-04 real-phone
/// failure, where the only evidence was a generic error line).
///
/// Shows: the Firebase project id from the scanned QR, the mailbox
/// connection state, whether anonymous sign-in succeeded, and the
/// last recorded connect failure (step + error code + short technical
/// line). NEVER shows secrets: no apiKey, no appId, no device token,
/// no pairing code, no auth uid.
///
/// Reachable from the pairing error screen ("View diagnostics") and
/// at /more/diagnostics. The More menu entry is intentionally left to
/// the follow-up job that owns more.dart; this screen is routed and
/// linked from the error screen in the meantime.
class DiagnosticsScreen extends StatelessWidget {
  const DiagnosticsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppStateScope.of(context);
    final pairing = state.pairing;
    final mailbox = state.mailbox;
    final failure = mailbox.lastFailure;

    // The project the phone is TRYING to reach: the QR scanned in
    // this session, else a config already known (saved pairing).
    final qrProject = pairing.pendingConfig?.projectId ??
        pairing.knownFirebaseConfig?.projectId;
    final attemptedProject = mailbox.lastAttemptedProjectId;
    final availabilityLabel = switch (mailbox.availability) {
      MailboxAvailability.online => 'Online',
      MailboxAvailability.offlineDemo => 'Offline (could not connect)',
      MailboxAvailability.unknown => 'Not attempted yet',
    };

    final summary = _summary(
      qrProject: qrProject,
      attemptedProject: attemptedProject,
      connectedProject: mailbox.currentProjectId,
      availabilityLabel: availabilityLabel,
      signedIn: mailbox.anonymousUid != null,
      failureDetails: failure?.detailsLine,
      failureTechnical: failure?.technicalMessage,
    );

    return Scaffold(
      appBar: AppBar(title: const Text('Diagnostics')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          const Text(
            'If pairing fails, send this page to the order desk — '
            'it names the project and the exact step that failed. '
            'It contains no passwords, keys or codes.',
            style: TextStyle(fontSize: 14),
          ),
          const SizedBox(height: 16),
          _Row(
            label: 'Project from scanned QR',
            value: qrProject ?? 'No QR scanned yet',
          ),
          _Row(
            label: 'Last connection attempt',
            value: attemptedProject ?? 'None yet',
          ),
          _Row(
            label: 'Mailbox connected to',
            value: mailbox.currentProjectId ?? 'Not connected',
          ),
          _Row(
            label: 'Mailbox status',
            value: availabilityLabel,
            icon: mailbox.availability == MailboxAvailability.online
                ? Icons.cloud_done_outlined
                : Icons.cloud_off_outlined,
          ),
          _Row(
            label: 'Signed in anonymously',
            value: mailbox.anonymousUid != null ? 'Yes' : 'No',
            icon: mailbox.anonymousUid != null
                ? Icons.check_circle_outline
                : Icons.cancel_outlined,
          ),
          _Row(
            label: 'Last error',
            value: failure == null
                ? 'None — last connection worked, or none attempted'
                : '${failure.detailsLine}\n${failure.technicalMessage}',
            icon: failure == null
                ? Icons.check_circle_outline
                : Icons.error_outline,
          ),
          const SizedBox(height: 16),
          FilledButton.icon(
            onPressed: () async {
              await Clipboard.setData(ClipboardData(text: summary));
              if (context.mounted) {
                showAppSnack(
                  context,
                  'Diagnostics copied — paste it to the order desk.',
                );
              }
            },
            icon: const Icon(Icons.copy_outlined),
            label: const Text('Copy diagnostics to send'),
          ),
          const SizedBox(height: 16),
          const Text(
            'What each error means:\n'
            '• operation-not-allowed — Anonymous sign-in is switched '
            'off for this shop\'s Firebase project. The desk must '
            'enable it in the Firebase console (Authentication → '
            'Sign-in method → Anonymous).\n'
            '• network-request-failed — the phone could not reach '
            'Google\'s servers. Check the Wi-Fi has working internet.\n'
            '• api-key-not-valid / project-not-found — the QR\'s '
            'Firebase settings do not match the shop\'s project. The '
            'desk must re-save the Firebase connection on the Bookers '
            'page and generate a fresh QR.',
            style: TextStyle(fontSize: 13),
          ),
        ],
      ),
    );
  }

  String _summary({
    required String? qrProject,
    required String? attemptedProject,
    required String? connectedProject,
    required String availabilityLabel,
    required bool signedIn,
    required String? failureDetails,
    required String? failureTechnical,
  }) {
    final lines = [
      'Karobar-App Order Booker — pairing diagnostics',
      'Project from QR: ${qrProject ?? 'none'}',
      'Last connection attempt: ${attemptedProject ?? 'none'}',
      'Mailbox connected to: ${connectedProject ?? 'not connected'}',
      'Mailbox status: $availabilityLabel',
      'Signed in anonymously: ${signedIn ? 'yes' : 'no'}',
      if (failureDetails != null) 'Last error: $failureDetails',
      if (failureTechnical != null) 'Detail: $failureTechnical',
    ];
    return lines.join('\n');
  }
}

class _Row extends StatelessWidget {
  const _Row({required this.label, required this.value, this.icon});

  final String label;
  final String value;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (icon != null) ...[
              Icon(
                icon,
                color: Theme.of(context).colorScheme.primary,
              ),
              const SizedBox(width: 12),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    label,
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 4),
                  SelectableText(
                    value,
                    style: const TextStyle(fontSize: 15),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
