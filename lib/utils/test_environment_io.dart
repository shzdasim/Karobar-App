import 'dart:io';

/// Under `flutter test` there is no camera; the scanner widget would
/// never settle, so the QR screen shows a static placeholder instead.
bool get isFlutterTest => Platform.environment.containsKey('FLUTTER_TEST');
