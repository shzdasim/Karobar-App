/// No Platform.environment on web. The web integration test drives the QR
/// accept directly (PairingService.acceptQr) and never needs the
/// placeholder, so this is always false here.
bool get isFlutterTest => false;
