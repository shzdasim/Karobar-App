import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../state/app_state.dart';
import '../utils/test_environment.dart';
import '../widgets/common.dart';
import '../services/mailbox_failure.dart';
import '../services/pairing_service.dart';

/// A1 — Splash. Logo lockup + loading spinner, auto-advances.
class SplashScreen extends StatefulWidget {
  const SplashScreen({super.key});

  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen> {
  @override
  void initState() {
    super.initState();
    Timer(const Duration(milliseconds: 1400), () {
      if (!mounted) return;
      final state = AppStateScope.of(context);
      context.go(state.paired ? '/home' : '/welcome');
    });
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      body: Container(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [scheme.surface, scheme.primaryContainer],
          ),
        ),
        child: SafeArea(
          child: Center(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(28),
                  child: Image.asset(
                    'assets/karobar-app-logo.jpg',
                    width: 120,
                    height: 120,
                    fit: BoxFit.cover,
                  ),
                ),
                const SizedBox(height: 20),
                Text(
                  'Karobar-App',
                  style: Theme.of(context).textTheme.displaySmall,
                ),
                const SizedBox(height: 6),
                Text(
                  'Manage · Grow · Succeed',
                  style: TextStyle(
                    fontSize: 15,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 8),
                const Text(
                  'Order Booker',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 32),
                const CircularProgressIndicator(),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A2 — Welcome / setup.
class WelcomeScreen extends StatelessWidget {
  const WelcomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Spacer(),
              Center(
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(24),
                  child: Image.asset(
                    'assets/karobar-app-logo.jpg',
                    width: 96,
                    height: 96,
                    fit: BoxFit.cover,
                  ),
                ),
              ),
              const SizedBox(height: 24),
              Text(
                'Book orders from the field',
                style: Theme.of(context).textTheme.headlineMedium,
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 12),
              const Text(
                'Connect to your Karobar business to view products, prices '
                'and stock, and book customer orders.',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 16),
              ),
              const SizedBox(height: 24),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: scheme.surfaceContainerHigh,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  children: [
                    Icon(Icons.info_outline, color: scheme.onSurfaceVariant),
                    const SizedBox(width: 8),
                    const Expanded(
                      child: Text(
                        'The app receives only the business data required '
                        'for order booking.',
                        textAlign: TextAlign.center,
                        style: TextStyle(fontSize: 13),
                      ),
                    ),
                  ],
                ),
              ),
              const Spacer(),
              FilledButton.icon(
                onPressed: () => context.push('/pair/qr'),
                icon: const Icon(Icons.qr_code_scanner),
                label: const Text('Connect to Karobar-App'),
              ),
              const SizedBox(height: 12),
              OutlinedButton.icon(
                onPressed: () => context.push('/pin'),
                icon: const Icon(Icons.lock_open_outlined),
                label: const Text('I already connected'),
              ),
              const SizedBox(height: 8),
            ],
          ),
        ),
      ),
    );
  }
}

/// A3 — QR scanner (real camera scan + manual 6-digit code fallback).
/// Never shows raw secrets or tokens. A scanned QR is parsed by
/// [PairingService]; an invalid or expired code shows the recovery copy
/// and stays on this screen.
class QrScanScreen extends StatefulWidget {
  const QrScanScreen({super.key});

  @override
  State<QrScanScreen> createState() => _QrScanScreenState();
}

class _QrScanScreenState extends State<QrScanScreen> {
  final _codeController = TextEditingController();
  final _scannerController = MobileScannerController();
  String? _codeError;
  String? _scanError;
  bool _handledScan = false;

  @override
  void dispose() {
    _codeController.dispose();
    _scannerController.dispose();
    super.dispose();
  }

  /// Under `flutter test` there is no camera; the scanner widget would
  /// never settle, so a static placeholder is shown instead. Tests drive
  /// the same flow through PairingService.acceptQr directly.
  static bool get _isTest => isFlutterTest;

  void _onDetect(BarcodeCapture capture) {
    if (_handledScan) return;
    final raw = capture.barcodes.firstOrNull?.rawValue;
    if (raw == null || raw.isEmpty) return;
    _handledScan = true;
    final pairing = AppStateScope.of(context).pairing;
    try {
      pairing.acceptQr(raw);
      if (!mounted) return;
      context.push('/pair/confirm');
    } on PairingFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _scanError = e.message;
        _handledScan = false;
      });
    }
  }

  void _submitCode() {
    final pairing = AppStateScope.of(context).pairing;
    try {
      pairing.acceptManualCode(_codeController.text);
      setState(() => _codeError = null);
      context.push('/pair/confirm');
    } on PairingFailure catch (e) {
      setState(() => _codeError = e.message);
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text('Scan pairing QR')),
      // Gesture-bar safe (2026-12-05 audit): the bottom button never
      // hides behind the Android gesture navigation bar. Visual-only
      // padding change — no logic touched.
      body: Padding(
        padding: EdgeInsets.fromLTRB(
          24,
          24,
          24,
          24 + MediaQuery.of(context).viewPadding.bottom,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Real camera preview + scan frame.
            Expanded(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(20),
                child: Stack(
                  alignment: Alignment.center,
                  children: [
                    if (_isTest)
                      Container(
                        color: Colors.black,
                        child: const Center(
                          child: Icon(
                            Icons.qr_code_scanner,
                            size: 120,
                            color: Colors.white54,
                          ),
                        ),
                      )
                    else
                      MobileScanner(
                        controller: _scannerController,
                        onDetect: _onDetect,
                        errorBuilder: (context, error) => Container(
                          color: Colors.black,
                          child: Center(
                            child: Padding(
                              padding: const EdgeInsets.all(24),
                              child: Text(
                                'Camera unavailable (${error.errorCode}). '
                                'Enter the 6-digit pairing code below.',
                                textAlign: TextAlign.center,
                                style: const TextStyle(
                                  color: Colors.white70,
                                  fontSize: 14,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    Container(
                      width: 220,
                      height: 220,
                      decoration: BoxDecoration(
                        border: Border.all(color: scheme.primary, width: 3),
                        borderRadius: BorderRadius.circular(16),
                      ),
                    ),
                    const Positioned(
                      bottom: 16,
                      child: Text(
                        'Point the camera at the pairing QR',
                        style: TextStyle(color: Colors.white70, fontSize: 13),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (_scanError != null) ...[
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: scheme.errorContainer,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(Icons.error_outline, color: scheme.onErrorContainer),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _scanError!,
                        style: TextStyle(color: scheme.onErrorContainer),
                      ),
                    ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 16),
            const Text(
              'Scan the pairing QR inside Karobar-App on the shop computer.',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 15),
            ),
            const SizedBox(height: 16),
            OutlinedButton.icon(
              onPressed: () => _scannerController.toggleTorch(),
              icon: const Icon(Icons.flashlight_on),
              label: const Text('Flashlight'),
            ),
            const SizedBox(height: 8),
            const Divider(),
            const SizedBox(height: 8),
            const Text(
              'Or enter the 6-digit pairing code',
              style: TextStyle(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 8),
            TextField(
              controller: _codeController,
              keyboardType: TextInputType.number,
              maxLength: 6,
              decoration: InputDecoration(
                hintText: '6-digit code',
                prefixIcon: const Icon(Icons.dialpad_outlined),
                errorText: _codeError,
                counterText: '',
              ),
            ),
            const SizedBox(height: 12),
            FilledButton.icon(
              onPressed: _submitCode,
              icon: const Icon(Icons.arrow_forward),
              label: const Text('Continue with code'),
            ),
          ],
        ),
      ),
    );
  }
}

/// A4 — Pairing confirmation. Shows the *business* identity from the
/// scanned QR and the access scope in plain language. "Connect this business"
/// claims the pairing through the mailbox; the PC watcher answers with the
/// device token.
class PairingConfirmScreen extends StatefulWidget {
  const PairingConfirmScreen({super.key});

  @override
  State<PairingConfirmScreen> createState() => _PairingConfirmScreenState();
}

class _PairingConfirmScreenState extends State<PairingConfirmScreen> {
  bool _claiming = false;
  String? _error;
  String? _errorDetails;
  bool _showDetails = false;

  /// Current step while an attempt runs ("Connecting to the shop's
  /// mailbox…", "Writing the pairing request…", …) — fed by the
  /// service's progress stream, so a stall is visible as a named step
  /// instead of a dead button.
  String? _statusText;

  /// Seconds the current attempt has been running — the screen shows
  /// "Connecting… 12s" so a stall's duration is visible too.
  int _elapsedSeconds = 0;
  Timer? _elapsedTimer;

  /// Guards late completions: a cancelled attempt's Future may still
  /// finish afterwards; its result is ignored instead of navigating
  /// or overwriting the screen.
  int _attemptId = 0;

  /// Info line for a cancelled attempt (not an error).
  String? _info;

  StreamSubscription<String>? _progressSub;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _progressSub ??= AppStateScope.of(context).pairing.progressMessages
        .listen((step) {
          if (mounted && _claiming) {
            setState(() => _statusText = step);
          }
        });
  }

  @override
  void dispose() {
    _elapsedTimer?.cancel();
    _progressSub?.cancel();
    super.dispose();
  }

  void _startElapsedTimer() {
    _elapsedTimer?.cancel();
    _elapsedSeconds = 0;
    _elapsedTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted && _claiming) {
        setState(() => _elapsedSeconds++);
      }
    });
  }

  void _stopElapsedTimer() {
    _elapsedTimer?.cancel();
    _elapsedTimer = null;
  }

  /// Cancels the running attempt: the button comes back immediately
  /// and the in-flight Future's late result is ignored (see
  /// [_attemptId]). The pairing itself is not half-done on the
  /// phone — nothing is saved until the watcher answers.
  void _cancelAttempt() {
    _attemptId++;
    _stopElapsedTimer();
    setState(() {
      _claiming = false;
      _statusText = null;
      _info = 'Pairing attempt cancelled — tap Connect to try again.';
    });
  }

  Future<void> _connect() async {
    final attempt = ++_attemptId;
    final state = AppStateScope.of(context);
    setState(() {
      _claiming = true;
      _error = null;
      _errorDetails = null;
      _showDetails = false;
      _info = null;
      _statusText = 'Connecting to the shop\'s mailbox…';
    });
    _startElapsedTimer();
    try {
      await state.pairing.confirmPairing();
      if (!mounted || attempt != _attemptId) return;
      state.setPaired(true);
      context.push('/pin?next=/pair/sync');
    } on PairingFailure catch (e) {
      if (!mounted || attempt != _attemptId) return;
      // The message is the SPECIFIC cause (e.g. anonymous sign-in
      // switched off for the shop's project); the details line
      // (project + step + error code, no secrets) sits behind
      // "Show details" so the booker can report it to the desk.
      setState(() {
        _error = e.message;
        _errorDetails = e.details;
      });
    } catch (e) {
      // 2026-12-05: an unexpected error used to escape here uncaught
      // (the handler only caught PairingFailure), the button silently
      // reset, and the booker saw nothing at all. Nothing escapes
      // any more: every failure becomes a visible error with the
      // step + error code behind "Show details".
      if (!mounted || attempt != _attemptId) return;
      final failure = MailboxConnectFailure.fromError(
        stage: MailboxConnectStage.unknown,
        error: e,
      );
      setState(() {
        _error = failure.userMessage;
        _errorDetails = failure.detailsLine;
      });
    } finally {
      _stopElapsedTimer();
      if (mounted && attempt == _attemptId) {
        setState(() {
          _claiming = false;
          _statusText = null;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final pairing = AppStateScope.of(context).pairing;
    final business = pairing.confirmationBusiness();
    return Scaffold(
      appBar: AppBar(title: const Text('Connect business')),
      // Gesture-bar safe (2026-12-05 audit): the pinned Connect
      // button never hides behind the Android gesture navigation
      // bar. Visual-only padding change — no logic touched.
      body: Padding(
        padding: EdgeInsets.fromLTRB(
          24,
          24,
          24,
          24 + MediaQuery.of(context).viewPadding.bottom,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Scrollable content: with the error/details block shown
            // the screen is taller than a short viewport — the
            // Connect button stays pinned at the bottom and the rest
            // scrolls (2026-12-05: the Column overflowed by 73px in
            // tests once the status line was added).
            Expanded(
              child: SingleChildScrollView(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Card(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Row(
                          children: [
                            CircleAvatar(
                              radius: 28,
                              backgroundColor: scheme.primary,
                              child: Text(
                                business.name.isNotEmpty
                                    ? business.name[0].toUpperCase()
                                    : 'K',
                                style: const TextStyle(
                                  color: Colors.white,
                                  fontWeight: FontWeight.w700,
                                  fontSize: 18,
                                ),
                              ),
                            ),
                            const SizedBox(width: 16),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    business.name.isNotEmpty
                                        ? business.name
                                        : 'Business to be confirmed',
                                    style: Theme.of(context)
                                        .textTheme
                                        .titleLarge,
                                  ),
                                  Text(
                                    business.name.isNotEmpty
                                        ? 'Karobar-App business'
                                        : 'The shop computer confirms the '
                                              'business when you connect.',
                                    style: const TextStyle(fontSize: 13),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 20),
                    const Text(
                      'This app will be able to:',
                      style: TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 8),
                    for (final item in business.scope)
                      _ScopeRow(icon: Icons.check_circle_outline, text: item),
                    const SizedBox(height: 12),
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: scheme.surfaceContainerHigh,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Icon(
                            Icons.block_outlined,
                            color: scheme.onSurfaceVariant,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              'It does NOT ${business.scopeDoesNotInclude.join(', ').toLowerCase()}.',
                              style: const TextStyle(fontSize: 14),
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (_error != null) ...[
                      const SizedBox(height: 12),
                      Container(
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: scheme.errorContainer,
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Icon(
                                  Icons.error_outline,
                                  color: scheme.onErrorContainer,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    _error!,
                                    style: TextStyle(
                                      color: scheme.onErrorContainer,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            if (_errorDetails != null) ...[
                              const SizedBox(height: 8),
                              Row(
                                children: [
                                  TextButton(
                                    onPressed: () => setState(
                                      () => _showDetails = !_showDetails,
                                    ),
                                    child: Text(
                                      _showDetails
                                          ? 'Hide details'
                                          : 'Show details',
                                    ),
                                  ),
                                  TextButton(
                                    onPressed: () =>
                                        context.push('/more/diagnostics'),
                                    child: const Text('View diagnostics'),
                                  ),
                                ],
                              ),
                              if (_showDetails)
                                SelectableText(
                                  _errorDetails!,
                                  style: TextStyle(
                                    color: scheme.onErrorContainer,
                                    fontSize: 13,
                                  ),
                                ),
                            ],
                          ],
                        ),
                      ),
                    ],
                    if (_info != null) ...[
                      const SizedBox(height: 12),
                      Container(
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: scheme.surfaceContainerHigh,
                          borderRadius: BorderRadius.circular(12),
                        ),
                        child: Text(
                          _info!,
                          style: const TextStyle(fontSize: 14),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            // While an attempt runs the step + elapsed time stay
            // visible ("Waiting for the shop computer… 12s") so a
            // stall is a named step with a duration, never a dead
            // button. 2026-12-05: the old button showed only a
            // primary-coloured spinner on a primary button — invisible
            // — so a stalled attempt looked exactly like a dead tap.
            if (_claiming && _statusText != null) ...[
              Center(
                child: Text(
                  '$_statusText ${_elapsedSeconds}s',
                  style: TextStyle(
                    fontSize: 14,
                    color: scheme.onSurfaceVariant,
                  ),
                ),
              ),
              const SizedBox(height: 12),
            ],
            FilledButton(
              onPressed: _claiming ? null : _connect,
              child: _claiming
                  ? Row(
                      mainAxisSize: MainAxisSize.min,
                      children: const [
                        SizedBox(
                          height: 20,
                          width: 20,
                          // Explicitly white: the default spinner is
                          // primary-coloured and invisible on this
                          // primary button.
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Colors.white,
                          ),
                        ),
                        SizedBox(width: 12),
                        Text('Connecting…'),
                      ],
                    )
                  : Row(
                      mainAxisSize: MainAxisSize.min,
                      children: const [
                        Icon(Icons.link_outlined),
                        SizedBox(width: 12),
                        Text('Connect this business'),
                      ],
                    ),
            ),
            const SizedBox(height: 12),
            TextButton(
              onPressed: _claiming ? _cancelAttempt : () => context.pop(),
              child: Text(
                _claiming ? 'Cancel attempt' : 'Cancel / switch business',
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _ScopeRow extends StatelessWidget {
  const _ScopeRow({required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(
        children: [
          Icon(icon, color: Theme.of(context).colorScheme.primary),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: const TextStyle(fontSize: 15))),
        ],
      ),
    );
  }
}

/// A5 — Booker sign-in (PIN). 4-digit pad; 4th digit auto-advances.
/// The PIN is issued by the manager (the desk sets it, api-contract.md
/// §4.1) and verified through PairingService over the Firebase mailbox
/// (Correction 1: no server address is ever typed or stored). Wrong PIN
/// clears the dots; 5 failures in 2 minutes locks the PIN for 60 seconds.
class PinScreen extends StatefulWidget {
  const PinScreen({super.key, this.next = '/home'});

  /// Where a successful PIN entry goes: '/pair/sync' (A6) straight
  /// after pairing, '/home' for a returning sign-in.
  final String next;

  @override
  State<PinScreen> createState() => _PinScreenState();
}

class _PinScreenState extends State<PinScreen> {
  String _pin = '';
  String? _error;

  bool _busy = false;

  void _press(String digit) {
    if (_pin.length >= 4 || _busy) return;
    setState(() {
      _pin += digit;
      _error = null;
    });
    if (_pin.length == 4) {
      _submitPin(_pin);
    }
  }

  Future<void> _submitPin(String pin) async {
    final state = AppStateScope.of(context);
    setState(() => _busy = true);
    try {
      final ok = await state.verifyPin(pin);
      if (!mounted) return;
      if (ok) {
        showAppSnack(context, 'PIN accepted');
        context.go(widget.next);
      } else {
        setState(() {
          _error = 'Wrong PIN — try again.';
          _pin = '';
        });
      }
    } on PairingFailure catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _pin = '';
      });
    } catch (_) {
      // Any other failure (e.g. a raw mailbox error that escaped the
      // transport) must never leave the screen stuck: before this
      // catch-all the PIN stayed at 4 filled dots, the pad ignored
      // every tap, and there was no error and no way forward
      // (real phone, 2026-12-05). Show the failure and clear the PIN
      // so the booker can try again.
      if (!mounted) return;
      setState(() {
        _error = 'Could not check the PIN — try again.';
        _pin = '';
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _backspace() {
    if (_pin.isEmpty) return;
    setState(() => _pin = _pin.substring(0, _pin.length - 1));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text('Enter your PIN')),
      body: SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            children: [
              Text(
                'Enter your PIN',
                style: Theme.of(context).textTheme.headlineMedium,
              ),
              const SizedBox(height: 8),
              const Text(
                'Your 4-digit PIN is issued by your manager.',
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 28),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: List.generate(4, (i) {
                  final filled = i < _pin.length;
                  return Container(
                    margin: const EdgeInsets.symmetric(horizontal: 8),
                    width: 18,
                    height: 18,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: filled ? scheme.primary : Colors.transparent,
                      border: Border.all(color: scheme.primary, width: 2),
                    ),
                  );
                }),
              ),
              if (_error != null) ...[
                const SizedBox(height: 12),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(Icons.error_outline, size: 18, color: scheme.error),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        _error!,
                        style: TextStyle(color: scheme.error),
                      ),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 24),
              _pinPad(),
              const SizedBox(height: 16),
              // Explicit way forward: the pad auto-submits on the 4th
              // digit, but a visible Continue button must always exist —
              // without one a failed check left the booker staring at 4
              // filled dots with nothing to tap (real phone, 2026-12-05).
              if (_busy)
                const Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                    SizedBox(width: 12),
                    Text('Checking PIN…'),
                  ],
                )
              else
                FilledButton(
                  onPressed: _pin.length == 4 ? () => _submitPin(_pin) : null,
                  child: const Text('Continue'),
                ),
              const SizedBox(height: 16),
            ],
          ),
        ),
      ),
    );
  }

  Widget _pinPad() {
    return Column(
      children: [
        for (final row in [
          ['1', '2', '3'],
          ['4', '5', '6'],
          ['7', '8', '9'],
          ['', '0', '⌫'],
        ])
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 5),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: row.map((d) {
                if (d.isEmpty) return const SizedBox(width: 72, height: 72);
                return Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: InkWell(
                    onTap: () => d == '⌫' ? _backspace() : _press(d),
                    borderRadius: BorderRadius.circular(36),
                    child: Container(
                      width: 72,
                      height: 72,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: Theme.of(context)
                            .colorScheme
                            .surfaceContainerHigh,
                      ),
                      child: Center(
                        child: d == '⌫'
                            ? const Icon(Icons.backspace_outlined)
                            : Text(
                                d,
                                style: const TextStyle(
                                  fontSize: 26,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                      ),
                    ),
                  ),
                );
              }).toList(),
            ),
          ),
      ],
    );
  }
}
