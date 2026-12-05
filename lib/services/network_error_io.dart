import 'dart:io';

/// True for transport failures: no route to the shop computer / Google.
/// (On IO this is what `on SocketException` / `on HttpException` used to
/// catch in booker_http.dart; mailbox_failure.dart mapped SocketException
/// only — HttpException now maps the same way, which is the same
/// "could not be reached" cause.)
bool isNetworkError(Object e) => e is SocketException || e is HttpException;
