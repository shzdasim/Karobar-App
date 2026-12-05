import 'package:http/http.dart' as http;

/// On web there is no dart:io: package:http surfaces transport failures
/// as [http.ClientException] (the browser fetch failing), so that is the
/// network-error signal here.
bool isNetworkError(Object e) => e is http.ClientException;
