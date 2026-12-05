// Whether the app runs under `flutter test` (no camera on the VM, so the
// QR screen shows a static placeholder instead of the live scanner).
// `dart:io` does not exist on web, so the environment check lives behind
// a conditional import.
export 'test_environment_io.dart'
    if (dart.library.js_interop) 'test_environment_web.dart';
