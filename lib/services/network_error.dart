// Cross-platform network-error check. `dart:io` does not exist on web,
// so the socket check lives behind a conditional import (2026-12-05:
// needed to build the app for the web reproduction of the dead Connect
// button, where the real Firebase web SDK runs).
export 'network_error_io.dart'
    if (dart.library.js_interop) 'network_error_web.dart';
