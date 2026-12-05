# Karobar-App Order Booker — Build Start Report

Date: 2026-12-04 (build finished ~07:15 UTC / ~12:15 PKT)
App: `~/workspace/karobar-order-booker/app/` — Flutter, package `com.karobar.orderbooker`, version 1.0.0+1
Spec: `~/workspace/karobar-order-booker/stage-3/design.md` v2.3 + verified HTML prototype `stage-3/prototype-v2/index.html`
Status: **first working slice built, analyzed, tested, APK produced. Stage 1 pairing + auth built on top (2026-12-04 ~15:00 PKT) — see the Stage 1 section below.**

## Stage 1 — Pairing + auth (api-contract.md, 2026-12-04)

Contract: `~/workspace/karobar-order-booker/api-contract.md` (277 lines, server side verified 15/15). All names live in one file, `lib/services/api_contract.dart` — **no placeholder values remain in the pairing path**. Stage 2+ endpoints are listed there as NOT BUILT and are never called.

### Exact names wired

- Firebase project: `karobar-app-399ae` (Spark). Collection: `booker_pairing_claims` — the only Stage 1 collection.
- QR payload `{v, project, b, c, e}` — the app checks `v == 1` and `project == 'karobar-app-399ae'` and refuses any other project/version with a clear error; `c` is 32 hex chars, `e` is ms-since-epoch.
- Claim written (§3.1): `{uid, code, device_id, device_name?, status: "pending", created_at: serverTimestamp}` — one `code` field for both the QR `c` value and the 6-digit manual code. The anonymous uid ties the claim to the phone (enforced by the live Firestore rules).
- Claim answer (§3.2): `status` `paired` (with `device_token` `<id>|<64 hex>`, `pairing_id`, `booker {id, name, email}`, `business_name`, `scope`, `scope_does_not_include`, `paired_at`) or `failed` (with `error` + booker-facing `message`). Error codes: `invalid_claim`, `invalid_code`, `already_claimed`, `expired`, `device_already_paired`, `booker_inactive`, `server_error` — mapped to the F4 error gallery.
- Phone HTTP endpoints (§4.2, new `lib/services/booker_http.dart`): `POST /api/booker/pairing/disconnect`, `POST /api/booker/auth/pin` (200 valid / 422 wrong / 429 locked with wait-seconds parsed / 401 session expired → sign out + wipe), `GET /api/booker/sync/state` (stamps recorded; Stage 1 proves auth + stamp stability).

### What was built / changed

- Services: `lib/services/pairing_service.dart` (state machine, QR parse + project check, claim write + answer mapping, PIN, disconnect), `lib/services/mailbox_service.dart` (Firebase gateway: anonymous sign-in + Firestore; in-memory fake for tests/demo), `lib/services/sync_service.dart` (A6 stages + `sync/state` call, F4 gallery on contract codes), `lib/services/booker_http.dart` (new), `lib/services/api_contract.dart` (rewritten from placeholders to the frozen names).
- Screens: A3 real camera scan via `mobile_scanner` (maintained) + manual 6-digit fallback + simulate-scan helpers with contract-shaped payloads; A4 business + scope and does-not-include in plain language (manual-code path honestly says the business is confirmed by the shop computer); **A5 is enter-only now — the PIN is set by the desk (contract §4.1), the phone never creates one**; A6 first sync (sync/state when live, demo otherwise); A7 ready; G3 disconnect/re-pair (server revoke when configured, local wipe always); F1–F4 sync states + error gallery.
- Demo mode preserved throughout: if Firebase/the server is unreachable the app still opens and the demo flow works with a clear "not paired — demo mode" state, never a crash or dead end.
- Bug found + fixed during Stage 1 (real app bug, not just a test): the "PIN set" snackbar from A5 covered A6's Continue button (snackbar rect y 543–600, button centre y 550) so the tap never landed. `hideCurrentSnackBar()` does not remove a snackbar that is still queued (not yet displayed) — fixed with `clearSnackBars()` in A6's post-frame callback. The flow test now passes.

### Verification results (Stage 1)

- `flutter analyze`: **No issues found**.
- `flutter test`: **58 passed, 1 skipped** — the skipped test is the live proof (`test/live/live_pairing_test.dart`, runs only with `RUN_LIVE_PROOF=1`). New coverage: `test/booker_http_test.dart` (PIN 200/422/429/401, sync/state, disconnect), expanded `test/pairing_service_test.dart` (QR project/version/code-format checks, exact §3.1 claim shape, all six watcher error codes, server-PIN paths via mocked HTTP, disconnect), `test/sync_service_test.dart` (live sync/state stamps, demo-when-unconfigured).
- **Live proof — PASSED, all checks** (`app/tool/phone_proof.cjs` + `app/test/live/live_pairing_test.dart` + `app/test/live/rest_mailbox_gateway.dart`): a real TEST booker was created on the live server (port 3001), its PIN set on the desk, a real pairing code generated, the desk QR PNG decoded to the real payload (scan path), and the real `PairingService` claimed it through live Firebase — the PC watcher answered with a device token (shape `<id>|<64 hex>`, never printed) + business identity and the app reached the paired state; wrong PIN → false, desk PIN → verified server-side; `sync/state` authenticated with the token (catalogue `14203:2026-12-04 06:29:13`, shops `0` — the fresh TEST booker has no assigned shops, as expected); disconnect revoked the token and the next call 401'd. The TEST booker + its codes/pairings/pins/tokens/audit were deleted afterwards. The harness drives the same service code over the Firestore/Identity REST APIs (the Firebase plugins have no Linux implementation on this VM) — the only differences are polling instead of snapshot listeners and a client timestamp instead of serverTimestamp; both are documented in `rest_mailbox_gateway.dart`.
- `flutter build apk --debug`: **FAILED — see blocker below.** Gradle failed with "Gradle threw an error while downloading artifacts from the network" after 96.5 s (exit code 1). The APK on disk is still the first-slice build (SHA-1 `fe753b0…`, 07:15 UTC) and does NOT contain the Stage 1 code. Network to dl.google.com / repo.maven.apache.org / pub.dev tested reachable (all HTTP 200) right after the failure, so it looks transient (or the post-restart Gradle daemon hitting the known sandbox TLS/IPv4 gotchas). **Needs a retry once approved — the rebuild was not re-attempted because the exec approval for it timed out.** (Update 2026-12-04 ~12:34 UTC: rebuilt successfully in the multi-shop verification — see the multi-shop section above. The cause was the post-restart toolchain state: missing `/root/.gradle/gradle.properties`, stale daemon lock, rotated egress CA, missing platform 35.)

### Still open after Stage 1

- **Real-phone gate (owned by this lane):** scan → connect → PIN → first sync on a physical phone cannot be proven from this VM. The APK above is the build to install for it.
- **Server base URL is not in the Stage 1 contract or QR** (the QR carries the Firebase project, not a server address). The HTTP client ships unconfigured (`BookerHttpClient(baseUrl: '')`) — pairing works through the mailbox, but PIN / sync / disconnect server calls need a transport address decision first (Tailscale MagicDNS, shop Wi-Fi address, or a future QR field). The endpoints are built and proven against the local server by the harness; the app just has no address to call yet.
- **Android Firebase appId not registered:** `lib/firebase_options.dart` carries the web app config; the Android appId for `com.karobar.orderbooker` still needs registering in the Firebase console. Until then `Firebase.initializeApp` may fail on Android and the app treats that as demo mode.
- **Stage 2+ not built:** catalogue / shops / schemes / order-requests endpoints and the desk queue (contract §4.3). A6's stages complete against local sample data; only the `sync/state` stamps are live in Stage 1.
- **First-sync data is sample data** until Stage 2 pulls the catalogue/shops/schemes.

## Real-phone pairing failure (2026-12-04 ~20:17 PKT) — diagnosed + fixed in code

**What happened (Malik, real phone):** phone on Wi-Fi scanned the QR for the NEW shop (project `karobar-app-de9cc`, configured on the Bookers page ~19:53 PKT), hit Connect, got "Could not reach the shop's mailbox. Check the connection and try again." The web app's "Connection test passed" for the same project proves the PC watcher (service account) reaches Firebase — it proves nothing about the phone.

**Most likely root cause — Anonymous sign-in switched off for `karobar-app-de9cc` (unproven from this VM, see below):**
1. The failure is inside `connectToProject`, before any claim is written — so Firestore rules and the watcher cannot be the cause at this step. Only Firebase init or anonymous sign-in can fail here.
2. `karobar-app-de9cc` is a brand-new project. Firebase ships every sign-in provider DISABLED; Anonymous must be explicitly enabled (console → Authentication → Sign-in method → Anonymous → Enable → Save). A fresh project has it off by default, and `signInAnonymously()` then throws `FirebaseAuthException` code `operation-not-allowed` (documented at firebase.google.com/docs/auth/flutter/anonymous-auth).
3. Nothing in the Bookers-page save/test flow enables or checks Anonymous: the save validates service-account ↔ web-config project match, and the connection test uses the Admin SDK, which bypasses Auth providers entirely — so "Connection test passed" passes with Anonymous off. That is exactly the observed split (web passes, phone fails).
4. Phone was on Wi-Fi, so this is not a missing mobile connection; the failure is in the app's Firebase connect path.
5. **Ruled out as the init cause — the WEB appId on Android:** the QR carries a web appId (`1:…:web:…`) and no Android app was ever registered for `com.karobar.orderbooker`. Checked the FlutterFire plugin in the pub cache (`firebase_core-5.2.0`, `FlutterFirebaseCorePlugin.kt`): it passes `appId` straight to the native `FirebaseOptions.Builder` with no platform-segment validation, and the native SDK validates non-empty only. Init with web options is therefore NOT expected to throw. (This corrects the "Android Firebase appId not registered" open item above — registration is not required for init/auth; it remains good hygiene, not the fix.) Remaining secondary suspects, in order: API-key restrictions in Google Cloud console (`app-not-authorized` / `api-key-not-valid`), a stale/wrong `w` block in the QR, and Wi-Fi without working internet to Google (`network-request-failed`).
6. **Could NOT be verified from this VM:** `karobar-app-de9cc` appears nowhere in `~/workspace/karobar-order-booker/`; both workspace service-account keys are other projects (`karobar-app-399ae`, `karobar-shop2-test`); the live VM server (port 3001) is still on `karobar-app-399ae` via env key with an empty `booker_firebase_settings` table and `web_config: null` — the de9cc config lives on Malik's Mac server, not here. The project's public `init.json` 404s (Hosting not set up), so its web config/apiKey cannot be read from here either. No de9cc credential exists on this VM to probe Anonymous status with.

**The bug in our code (fixed):** `connectToProject` swallowed every Firebase exception into `offlineDemo` with the cause lost, and `confirmPairing` then showed the same generic line for all of them. The 20:17 failure was therefore undiagnosable from the phone.

**The fix (this job, no APK built — build happens after the simulate-removal job):**
- NEW `lib/services/mailbox_failure.dart` — `MailboxConnectStage` (deleteOldApp / init / signIn / firestore / unknown) + `MailboxConnectFailure` (stage, error code, plain-language cause + what to do, sanitised technical line, `detailsLine`). Mappings include `operation-not-allowed` → "Anonymous sign-in is switched off … enable it in the console … then scan a fresh QR", `network-request-failed`, `api-key-not-valid`, `project-not-found`, `app-not-authorized`, `permission-denied`, `timeout`. Never stores/shows apiKey, appId or tokens (regex-redacted, tested).
- `lib/services/mailbox_service.dart` — `MailboxGateway` now exposes `lastFailure` + `lastAttemptedProjectId`; `FirebaseMailboxGateway.connectToProject` records the stage + underlying error instead of swallowing it; `FakeMailboxGateway` gained a `simulatedFailure` test hook and records offline as a network failure; `MailboxService` passes both through. `test/live/rest_mailbox_gateway.dart` implements the same members and maps Identity Toolkit bodies (`OPERATION_NOT_ALLOWED` → `operation-not-allowed`, etc.).
- `lib/services/pairing_service.dart` — `PairingFailure` gained optional `details`; `confirmPairing` now throws `mailbox_connect_failed` with the specific cause + details line when a cause was recorded (generic `server_unreachable` line kept only as fallback when a gateway throws without recording).
- `lib/screens/pairing.dart` (PairingConfirmScreen only — the simulate handlers/buttons at ~231-261 / ~390-406 and `shops.dart` / `more.dart` were NOT touched) — the error box now shows the specific cause with a "Show details" toggle and a "View diagnostics" button.
- NEW `lib/screens/diagnostics.dart` + route `/more/diagnostics` — shows QR project, last connection attempt, connected project, mailbox status, anonymous sign-in yes/no, last error (step + code + technical line), and a "Copy diagnostics to send" button. No secrets anywhere. The More-menu entry was deliberately NOT added (more.dart is frozen for the separate simulate-removal job); the screen is reachable from the pairing error screen and by route.
- `lib/services/api_contract.dart` — new code `mailbox_connect_failed`.

**Verification:** `flutter analyze`: **No issues found**. `flutter test`: **81 passed, 1 skipped** (was 58 passed; new `test/mailbox_failure_test.dart`: 12 tests — code mapping incl. secret-redaction, specific-cause surfacing for anonymous + network failures, invalid/missing `w`, Diagnostics widget test; one existing test updated to the new specific message). No APK built in this job, per brief.

**What Malik must do next (in order):**
1. **Enable Anonymous sign-in for `karobar-app-de9cc`:** Firebase console → open project `karobar-app-de9cc` → Authentication → Sign-in method → click **Anonymous** → toggle **Enable** → **Save**. (If Authentication was never opened for this project, open it first — it provisions on first visit.)
2. **Publish the pairing Firestore rules for `karobar-app-de9cc` too** (rules are per-project; the workspace `firestore.rules` file is titled for `karobar-app-399ae`): Firebase console → Firestore Database → Rules → paste the rules from `~/workspace/karobar-order-booker/firestore.rules` → Publish. Without this the NEXT step (claim write) fails with `permission-denied` after sign-in starts working. Also confirm the Mac server's watcher is running against `karobar-app-de9cc` (it was reconfigured at ~19:53 — the web "Connection test passed" already proves the Admin SDK side).
3. **Retest on the phone (after the new APK is built):** generate a FRESH QR on the Bookers page (the 20:17 code is long expired — codes live 10 minutes) → scan → Connect → enter the desk PIN. It should pair.
4. **If it still fails:** on the error screen tap **Show details** (or **View diagnostics** → **Copy diagnostics to send**) and send that text back. It will name the project, the exact step (`starting Firebase` vs `anonymous sign-in`) and the error code — e.g. `network-request-failed` means the Wi-Fi has no working route to Google, `api-key-not-valid` means the Bookers-page web config is wrong/stale, `app-not-authorized` means an API-key restriction is blocking the app.

**Still unproven:** the Flutter-plugin connect path (firebase_core / firebase_auth / cloud_firestore on Android) has NEVER been proven on a real device for ANY project — all live proofs used the REST harness. The de9cc Anonymous status is inferred, not observed. The first successful real-phone pairing is still the proof that closes this.

## Connect button dead on the real phone (2026-12-05 ~10:48 PKT) — diagnosed + fixed in code

**What happened (Malik, real phone, fixed build SHA-1 `bb8440de`, console fixed — Anonymous enabled + pairing rules published for `karobar-app-de9cc`):** he scanned the QR, reached the Connect business page (A4), and tapped "Connect this business" — NOTHING happened. No spinner, no dimming, no error, no navigation. Totally dead. This is a DIFFERENT failure from the 20:17 one (which produced the "Could not reach the shop's mailbox" error): this one produced no error at all.

**Root cause — proven by reproduction tests, two defects combining:**
1. **Silent escape (the actual dead end):** any failure AFTER the mailbox connect escaped `confirmPairing()` as a raw exception — a Firestore `permission-denied` on the claim write, a listen error on the watcher stream, a secure-storage failure reading the device id. The A4 handler caught only `PairingFailure`, so the exception became an unhandled async error, the `finally` reset the button, and the booker saw nothing at all. Reproduced in `test/connect_dead_button_test.dart` against the old code: claim-write `permission-denied` → "any error shown=false, button back to enabled label=true"; watch-stream error → "any error shown=false".
2. **Invisible loading state (why a stall also looked dead):** the button showed only a `CircularProgressIndicator` with no colour — which defaults to `ColorScheme.primary` (#006DE3) — on a primary button. The old theme's `FilledButton.styleFrom(backgroundColor: primary)` also resolved the primary fill in every state, so a disabled-while-waiting button looked exactly like a live one. A stalled attempt was indistinguishable from a dead tap. (Checked against the Flutter SDK source: `defaultColor` resolves the disabled colour to null when none is given, so the fix had to be explicit.)
3. **Steps with no timeout:** `Firebase.initializeApp`, the old-app `delete()`, and the Firestore claim write (`.add()`) had no bound — a stall there could last forever. Sign-in already had 20s, the watcher wait already had 30s.

**Ruled out by code reading (button-side):** the tap wiring itself is correct — `onPressed: _claiming ? null : _connect`, `_connect` sets `_claiming = true` synchronously before any await, and the flow test taps the same button successfully with the fake gateway. No overlay, `AbsorbPointer`, snackbar, or competing route sits over the button (grep-verified); the screen is a fresh state per navigation, so the button cannot start disabled. The tap DID reach the handler; the failure was downstream and silent (or a stall rendered invisibly).

**The fix:**
- `lib/services/mailbox_service.dart` (`FirebaseMailboxGateway`) — timeouts on every step: init 20s, old-app delete 10s, sign-in 20s (was already), Firestore write/update/read 20s each. A timeout is recorded as a `MailboxConnectFailure` (code `timeout`) instead of hanging.
- `lib/services/pairing_service.dart` — `confirmPairing` now: overall connect backstop timeout 60s (configurable via constructor `connectTimeout`); claim-write timeout 20s (`writeTimeout`); prefs/device-id/save steps bounded at 10s/20s; progress steps emitted on a new `progressMessages` stream ("Connecting to the shop's mailbox…", "Writing the pairing request…", "Waiting for the shop computer…"); and a catch-all after the `PairingFailure` catch that converts ANY escape into a diagnosable `PairingFailure` (`mailbox_connect_failed`, specific message + details line via `MailboxConnectFailure.fromError`, stage `firestore`).
- `lib/screens/pairing.dart` (A4 only) — the button while claiming now shows a WHITE spinner + "Connecting…" text (visible on the primary fill); a status line shows the current step + elapsed seconds ("Waiting for the shop computer… 12s"); the Cancel button becomes "Cancel attempt" while claiming (cancels immediately, late results ignored via an attempt id); the handler now has a catch-all so no error can ever escape silently again; the body is scrollable (`Expanded` + `SingleChildScrollView`, button pinned at the bottom) after the new status line overflowed the short test viewport by 73px.
- `lib/theme.dart` — `filledButtonTheme` now resolves disabled colours explicitly (disabled: faint grey fill + faint text; enabled: primary + white), so a disabled button visibly dims app-wide. Enabled appearance is unchanged.
- `test/connect_dead_button_test.dart` (new, 9 tests) — service: hanging connect → timeout `PairingFailure`; claim-write `permission-denied` → rules error; watch-stream error → diagnosable failure; secure-storage failure → diagnosable failure. Widget (real A4 screen): hanging connect shows spinner + "Connecting…" + step, then a timeout error and the button back; cancel returns the button immediately (late result ignored); write-denied and watch-error show errors on screen; watcher never answers → "The shop computer did not answer" after the 30s claim timeout.

**Verification:** `flutter analyze`: **No issues found**. `flutter test`: **90 passed, 1 skipped** (live proof only; was 81). APK rebuilt — see the APK section below.

**What Malik must do next (retest):**
1. Install the new APK from the same Drive link.
2. Generate a FRESH QR on the Bookers page (codes live 10 minutes) → scan → Connect.
3. This time the button MUST show "Connecting…" + the step + elapsed seconds. Watch what it says:
   - If it stops on "Waiting for the shop computer…" and then errors "The shop computer did not answer" — the claim reached Firebase but the Mac watcher is not answering for `karobar-app-de9cc` (check the watcher is running against that project).
   - If it errors earlier, tap "Show details" (or Diagnostics → "Copy diagnostics to send") and send that text — it now names the step and error code for every failure, including the ones that were silent before.
   - If the button is STILL totally dead with no "Connecting…" at all, say so exactly — that would mean the tap itself is not reaching the handler on the real phone, which no test here can reproduce.

**Still unproven:** the Flutter-plugin connect path on a real device (all live proofs used the REST harness). The first successful real-phone pairing is still the proof that closes this. Also still open from before: server base URL not in the QR; v1-vs-v2 QR standardisation; Android appId registration (good hygiene only).

## `no-app` on the real phone (2026-12-05 ~11:56 PKT) — diagnosed + fixed in code

**What happened (Malik, real phone, build SHA-1 `7f40309d`, project `karobar-app-de9cc`):** the mailbox now connected — diagnostics showed Mailbox Online + Signed in anonymously: yes — but pairing still failed. "Show details" read: `Project: karobar-app-de9cc · Step: mailbox access · Error: no-app` — i.e. `FirebaseException ([core/no-app] No Firebase App has been created - call Firebase.initializeApp())`.

**Root cause — NOT what was first suspected:** the app's own code never touches a default Firebase instance (grep-verified: every accessor is `instanceFor(app: named)`). The throw comes from INSIDE the FlutterFire plugins (cloud_firestore 7.2.0 / cloud_firestore_platform_interface 8.2.0, verified against the installed plugin source): `FirebaseFirestore.instanceFor(app: named)` resolves its platform delegate lazily through `FirebaseFirestorePlatform.instance`, whose getter builds the default delegate with `Firebase.app()` — the DEFAULT app — and throws `[core/no-app]` when no default app was ever initialized, even though the caller passed a named app. Auth has no such dependency (its platform instance is a plain singleton), which is exactly why anonymous sign-in succeeds on the phone and the FIRST Firestore use — the claim write in `confirmPairing()` — is what fails. The REST harness and the fake-gateway tests never exercise the plugin delegate resolution, which is why no earlier proof caught it.

**Reproduced first, then fixed (Malik's rule):** new `test/no_app_firestore_test.dart` (3 tests) drives the REAL `FirebaseMailboxGateway` with mocked core init (`TestFirebaseCoreHostApi`: no native apps, named-app init echoes options), a fake Auth platform delegate (anonymous sign-in returns a canned uid), and a raw mock for the Firestore `documentReferenceSet` Pigeon call. Before the fix the gateway test failed with the phone's exact stack: `writeDocument` → `.collection()` → `_delegate` → `instanceFor` → `instance` getter → `Firebase.app()` → `no-app`. (Side finding: the production `PigeonCodec` cannot DECODE a request containing `FieldValue.serverTimestamp()` — only `TestFirestoreMessageCodec` handles FieldValue types — so the mock uses a raw message handler that never decodes the request.)

**The fix:**
- `lib/services/mailbox_service.dart` — `connectToProject` now also initializes a DEFAULT Firebase app from the same QR config (`_ensureDefaultApp`, called in both the reuse and fresh branches, before sign-in, bounded by the 20 s init timeout). The default app is NEVER used by app code — Auth/Firestore always go through the named `shop-mailbox` app via `instanceFor`. It exists only so the Firestore platform bootstrap can resolve. A default app cannot be deleted, so after a shop switch it keeps pointing at the first shop — harmless, because nothing reads it (`instanceFor(app: named)` returns a delegate for the named app regardless of which project the default app holds). Options construction factored into `_optionsFor(config)` (was duplicated).
- `lib/services/mailbox_failure.dart` — `no-app` now has its own canned technical + booker-facing messages instead of falling through to the generic line.
- `test/no_app_firestore_test.dart` — test 1 pins the plugin quirk (`FirebaseFirestorePlatform.instance` throws `no-app` with no default app); test 2 is the gateway regression (connect + claim write succeed with only the named app scanned); test 3 is a static audit that fails if any pairing-path code touches a default Firebase instance (`FirebaseFirestore.instance` / `FirebaseAuth.instance` / bare `initializeApp()`), allowing exactly one default-app touch: the existence probe inside `_ensureDefaultApp`.
- `pubspec.yaml` — the three platform-interface packages are now direct `dev_dependencies` (pinned to the resolved versions) because the test imports them; the analyzer's `depend_on_referenced_packages` lint requires it. Also fixed two pre-existing analyze infos in `integration_test/pairing_repro_test.dart` (unused `dart:async` import, deprecated `material.dart` import → `material_ui`).
- Teardown race checked: disconnect deletes the named app, but it is only reachable from G3 while pairing runs on A4, and the A4 handler ignores late results via the attempt id — no race reachable from the UI.

**Verification:** `flutter analyze`: **No issues found**. `flutter test`: **94 passed, 1 skipped** (live proof only; was 90 — the 3 new no-app tests). APK rebuilt — see the APK section below.

**What Malik must do next (retest):** install the new APK from the same Drive link, generate a FRESH QR on the Bookers page (codes live 10 minutes) → scan → Connect. The claim write should now go through; the next expected stop is "Waiting for the shop computer…" — if it then errors "The shop computer did not answer", the Mac watcher is not answering for `karobar-app-de9cc` (the standing suspect from the previous job).

**Still unproven:** the Flutter-plugin Firestore write on a real device (the test proves the delegate resolves with mocked core/Auth/Pigeon layers, not a live Firestore write from the phone); the watcher-listen half (`watchDocument` snapshots) shares the same delegate so the same fix covers it, but it is not covered by the new test (it needs snapshot EventChannel mocks). The first successful real-phone pairing is still the proof that closes this. Also still open from before: server base URL not in the QR; v1-vs-v2 QR standardisation; Android appId registration (good hygiene only).

## `processing` wakes the wait (2026-12-05 ~12:27 PKT) — diagnosed by the server lane, proven live, fixed in code

**What happened:** after the `no-app` fix, the phone writes the pairing claim (status `pending`) and waits — but the watcher marks the claim `processing` while it does the database work, then `paired`. The phone woke up on `processing`, saw it wasn't `paired`, and threw "The shop computer could not process the pairing" — while the pairing actually SUCCEEDED on the server.

**Proof (live, server lane, running the app's exact wait against the live server + first Firebase project):** the listener saw `pending` at 5.30 s, `processing` at 7.46 s — the app's condition wakes there — and the pairing still completed on the server afterwards (cleanup showed 1 pairing revoked). The verify harness never caught this because it waits for `paired` or `failed` only, which is the correct condition.

**Root cause — confirmed in code:** `confirmPairing()` in `lib/services/pairing_service.dart` waited with `doc[status] != MailboxStatus.pending` — i.e. it woke on ANY status change, including the watcher's in-progress marker. The `failed` branch (`_failureFromWatcher`) and the `paired` branch after it were already correct; only the wait condition was wrong.

**The fix (no server change — the watcher's `processing` marker is load-bearing for its dedup guard, left untouched):**
- `lib/services/pairing_service.dart` — the wait is now terminal states only: `doc[status] == MailboxStatus.paired || doc[status] == MailboxStatus.failed`. Everything after it is unchanged.
- `lib/services/api_contract.dart` — `MailboxStatus.processing` added and documented as the watcher's in-progress marker, explicitly NOT a terminal state.
- Other waits checked: `watchDocument` has exactly one consumer in `lib/` (this wait); no other claim-status wait exists in the app. The `status != MailboxStatus.paired` guard after the wait is now unreachable-but-harmless (defensive; `failed` is handled just above it).

**Reproduced first, then fixed (Malik's rule):** two new tests in `test/pairing_service_test.dart` (`claim (contract §3)` group) drive the real `confirmPairing()` with the fake gateway, pushing `processing` then the terminal state via `answerDocument`. Against the OLD condition both failed (`Expected: PairingState.claiming, Actual: PairingState.failed` — the wait woke on `processing` and failed, exactly the real-phone bug). After the fix both pass: `processing` then `paired` ends paired (state stays `claiming` while `processing`); `processing` then `failed` still wakes and maps to the watcher error code.

**Verification:** `flutter analyze`: **No issues found**. `flutter test`: **96 passed, 1 skipped** (live proof only; was 94 — the 2 new tests). APK rebuilt — see the APK section below (Gradle 34.5 s, incremental).

**What Malik must do next (retest):** his phone is probably already paired on the server from the failed attempt (orphan pairing, phone has no token). Before rescanning: clear the orphan from the Bookers page "Paired phones" list, then generate a FRESH QR (the old code is single-use and already consumed) → install the new APK → scan → Connect. The claim should now wait through `processing` and land on the PIN screen.

**Still unproven:** the first successful real-phone pairing is still the proof that closes this. Also still open from before: server base URL not in the QR; v1-vs-v2 QR standardisation; Android appId registration (good hygiene only).

## Simulate/demo removal — production UI cleanup (2026-12-04 ~20:30–21:20 PKT, Malik's order: "this is a production build, no dummy text should be on app")

**Removed from the shipped UI (all user-facing simulate/demo controls):**
- `lib/screens/pairing.dart` (A3 scan screen) — "Simulate scan", "Simulate: expired QR", "Simulate: old QR" buttons + the `_simulateScan` / `_simulateExpired` / `_simulateOutdated` handlers + `_testFirebaseConfig` fake payload + `_onDetectForTest` are GONE. The real camera scan (mobile_scanner) + manual 6-digit code entry stay. The test-only static placeholder shown under `flutter test` (no camera) stays — it is not user-facing. Removed the now-unused `dart:convert` and `sample_data` imports.
- `lib/screens/shops.dart` (C3 shop details) — "Simulate: manager approved ✓" button GONE (pending-approval state + disabled "Waiting for manager approval" button stay; new shops still need real manager approval). `AppState.approveShop` (now uncalled) removed.
- `lib/screens/review.dart` (D10 result) — the outcome-preview `ChoiceChip` row (`submitted` / `queued` / `failed` / `unknown`) that let the user flip the result outcome GONE. The screen now shows only the outcome the flow actually produced; the other three outcomes render only when the backend returns them (Stage 2).
- `lib/screens/shops.dart` (C3) — "Navigate" button GONE ("Directions open in the full build." was dummy text; real map navigation is not built). "Call shop" now actually dials: new `url_launcher` dependency, `tel:` launch with digits-only number, `Could not open the dialler.` fallback; AndroidManifest `<queries>` gained the `DIAL`/`tel` intent (Android 11+ package visibility).
- "Demo mode" banners → honest unpaired wording (no silent dead ends — every unpaired state now says what to do):
  - `lib/screens/pairing.dart` (A4) — the post-connect "Demo mode" snackbar removed (unreachable in the new flow: offline pairing fails instead); the business subtitle is now always "Karobar-App business".
  - `lib/screens/more.dart` (G3 Connected business) — when unpaired the card now reads "No business connected — Scan the shop's QR to connect this phone." with a "Scan QR" button; the "Disconnect / Re-pair…" button becomes "Scan QR to connect" when unpaired (it was briefly wired to the wrong button — Sign out — during the edit and immediately corrected; verified in the final file).
  - `lib/screens/more.dart` (F1 Sync center) — the "Demo mode" tile is now "Not paired yet — Scan the shop's QR to connect this phone to the business." and taps through to the QR scanner.
  - `lib/screens/sync.dart` (A6 first sync) — "Demo mode — synced from sample data…" is now "Sample data on this phone — connect to the shop computer to sync real data." (A7) — "Demo mode — not connected…" is now "Not paired yet — scan the shop's QR to connect." with a "Scan QR to connect" button.
- `lib/state/app_state.dart` — `approveShop` removed; the `demoMode` doc comment reworded ("Not paired yet"); the `demoMode` getter name stays (used by the UI conditions above).

**Kept deliberately (reported, not silently stripped):** SAMPLE labels stay on all sample data — home header "· SAMPLE", order refs `ORD-SAMPLE-*`, review "Reference: … (SAMPLE — server-supplied in the real app)", More "Version 1.0.0 · SAMPLE build", the shops-map "wireframe stand-in (SAMPLE pins only)". Stripping them would make fake data look real. Sample data is still the only data until Stage 2 (real catalogue sync) lands. **Remaining item:** Stage 2 replaces the sample catalogue/shops/orders with real synced data; until then the labels are what keep the app honest. Also kept: the "I already connected" welcome path (a returning booker re-entering their PIN — a real flow, not a simulate control) and the test helpers in `test/` + `FakeMailboxGateway` (never shipped in UI).

**Test update:** `test/flow_test.dart` "pairing flow reaches Home after PIN entry" previously tapped "Simulate scan" — it now drives the QR accept directly through `PairingService.acceptQr` with the same v2 payload, then navigates via `GoRouter` to `/pair/confirm`. No production code changed for tests.

**Verification:** `flutter analyze`: **No issues found**. `flutter test`: **81 passed, 1 skipped** (live proof only). APK rebuilt — see the APK section below (fresh build 2026-12-04 16:20 UTC, SHA-1 `bb8440de…`). Verified inside the APK (`kernel_blob.bin`): 0 occurrences of "Simulate scan", 5 of "Not paired yet", `mailbox_connect_failed` + `MailboxConnectFailure` present. Build notes: first attempt failed on a Gradle artifact-download timeout from storage.googleapis.com (transient, exit 1); second attempt was killed mid-build by a runtime restart (SIGTERM); third attempt succeeded (Gradle task 1,356.9 s).

## Multi-shop verification (independent, 2026-12-04 ~12:35 UTC / ~17:35 PKT)

Verifier: independent re-check of the multi-shop implementation against
`api-contract.md` as updated Dec 4 11:24 UTC (23,645 bytes, Stage 2 Firebase,
QR v2/`w`). Server repo `~/workspace/Karobar-App` HEAD `1c6c8bf`, untouched
(read-only; no repo changes, no pushes).

### Static verification

- `flutter analyze`: **No issues found** (0 errors/warnings/infos). Re-run after
  the harness fixes below: still clean.
- `flutter test`: **69 passed, 1 skipped** (live proof, `RUN_LIVE_PROOF=1` only).
  (The implementer's earlier count was 58; multi-shop work added tests.)
- Grep under `app/lib/`: no `karobar-app-399ae`, no `AIzaSy`, no
  `162674854334`, no `firebase_options` import. Test fixtures use clearly fake
  TEST values (`test-shop-project` / `TEST-API-KEY`). The only
  `karobar-app-399ae` references are in `tool/phone_proof.cjs` (the proof
  driver for the TEST project — expected).
- Fresh APK `kernel_blob.bin`: **0 occurrences of `karobar-app-399ae`, 0 of
  `AIzaSy`** — no baked project in the shipped app.

### Code review vs contract + task spec

- `shop_firebase_config.dart`: six fields; `fromJson` throws on a missing/empty
  field → `qr_outdated`. Matches §2 `w` shape.
- `QrPayload.parse`: accepts v1+`firebase` AND v2+`w`; v2 without config →
  "This shop has not set up its Firebase connection yet" (contract §1
  wording); project mismatch → refuse; expiry checked. Manual-code rule:
  no known config → refuse ("first scan the shop's QR").
- `FirebaseMailboxGateway`: named app `'shop-mailbox'`; same project reused,
  different project deletes the old app first; `disconnectProject` drops the
  app + auth/Firestore refs. `RestMailboxGateway.connectToProject` swaps
  apiKey/projectId and re-signs in.
- `PairingService`: config persisted as `pairing_firebase_config` (JSON, public
  client config); `restore()` re-connects best-effort; `disconnect()` wipes
  token/PIN/business/config + `disconnectProject`.
- Demo-mode behaviour change CONFIRMED as reported: `confirmPairing` now fails
  offline with `server_unreachable` (`pairing_service_test`: "mailbox
  unreachable fails pairing with server_unreachable", "Firebase init failure
  fails pairing with server_unreachable"); the `flow_test` pairing-flow test
  was reworked to use an online fake and play the watcher. No demo pairing
  path remains in `confirmPairing` (the demo PIN stand-in in `verifyPin` when
  no server address is configured is unchanged and documented).
- `pairing.dart` simulate helpers: `_simulateScan` now emits v2/`w` (fixed
  during verification to mirror the live server); `_simulateExpired` still
  v1/`firebase` (exercises the legacy path); `_simulateOutdated` still v1
  with no config (`qr_outdated` path). All use fake TEST values.

### Discrepancies flagged (not silently fixed)

1. Contract §2 says "v: 1 QRs … are legacy — the current app refuses them."
   The app ACCEPTS v1 QRs that carry a `firebase` config (the original task
   spec). Per the task brief the implementation intentionally accepts both;
   standardisation is still open. Do not treat v1 acceptance as a bug — but
   it contradicts the contract as written; the contract or the app needs one
   decision.
2. `QrPayload.parse`: when `project` is empty/null but `w` is present, the app
   uses `w.projectId` instead of refusing. The contract only defines
   project:null together with absent `w` (refuse). Lenient, low risk.
3. `api_contract.dart` header still says "Stage 1" and describes the
   deviation as superseding contract §1/§2 — now partly stale, since the
   contract itself was updated to v2/`w`. The deviation note should be
   refreshed to say the contract now matches the app, except the v1-refusal
   point above.

### Harness defects found + fixed (real defects — the QR path was never actually proven before)

1. `tool/phone_proof.cjs` `decodeQr` rejected every v2 QR (`payload.v !== 1`
   → null) and silently fell back to the manual code. Fixed: accept v2 with
   `w.projectId == project`, and v1 legacy. The Stage 1 "live proof PASSED"
   therefore proved the manual-code path only, not the scan path.
2. `test/live/live_pairing_test.dart` built the REST gateway from the baked
   `phone-config.json` unconditionally, even on the QR path. Fixed: on the QR
   path the gateway is built from the scanned QR's `w` (apiKey/projectId),
   with a project-match assertion; `phone-config.json` is now only the
   manual-code fallback. The result now also records `mailboxProject`.
3. `tool/phone_proof.cjs` required pngjs/jsqr from `/tmp/qr-decode/
   node_modules`, which the restart had wiped — the proof could not start.
   Fixed: npm-installed pngjs + jsqr into `app/tool/node_modules` and
   switched the requires to plain `require('pngjs')` / `require('jsqr')`
   (durable, under the app tree).

### Live proof — project 1 (karobar-app-399ae, TEST project) — ALL CHECKS PASSED

- Server before: `firebase/status` configured=true, source=`env`, project
  `karobar-app-399ae`, `web_config`=null, watcher started. With env-only
  config the desk QR carries NO `w`, so the real v2 QR path was unprovable.
  To enable it I saved the SAME test project's UI config (`POST
  /api/booker/firebase/save` with the service-account key + web config from
  the two named files; source env→ui, private key never echoed, test
  connection 200 ok). This extends the task's step-4 authorisation (save TEST
  config when no mailbox is configured) to the missing-web-config case; no
  other shop's config existed there, nothing was overwritten.
- `node tool/phone_proof.cjs`: **exit 0**. Create TEST booker (id=34) / set PIN
  / generate code / decoded the desk QR to the real v2 payload (**scan path —
  first time the QR path has actually run**) / Dart harness: anonymous
  sign-in, claim → watcher answered → paired, token shape `<id>|<64 hex>`,
  wrong PIN → false, desk PIN verifies, sync/state (catalogue
  `14203:2026-12-04 06:29:13`, shops `0`), disconnect, token 401 after
  disconnect. TEST booker + codes/pairings/pins/tokens/audit deleted
  afterwards (cleanup confirmed: 0 leftover TEST bookers, 0 pairings).
- Server restored afterwards: `POST /api/booker/firebase/disconnect` →
  status back to configured=true, source=`env`, project `karobar-app-399ae`,
  watcher started — exactly the before-state.

### Second project proof — COMPLETE (2026-12-04 ~20:09–20:15 PKT) — full pair proof PASSED against project 2

- **Project 2 EXISTS and is fully set up (2026-12-04 ~19:53–20:01 PKT, Firebase console):** `karobar-shop2-test` ("Karobar Shop 2 Test"), same owner account, free Spark plan, Analytics off. Anonymous sign-in ENABLED. Firestore created (Native, `asia-south1`, production mode). Rules from `firestore.rules` published. Web app "Karobar Booker Shop 2" registered; its web config is saved at `stage-0-spike/phone-config-project2.json` (chmod 600, all six fields — values never printed anywhere).
- **Project-2 reachability PROVEN live (2026-12-04 ~20:05 PKT, probe `/tmp/p2-reachability.cjs`, Firebase client SDK):** anonymous sign-in OK, `spike_orders` write OK, read OK, delete OK (exists=false after delete — no leftover doc).
- **Proof harness parameterised for project 2:** `tool/phone_proof.cjs` takes `PROOF_PROJECT_ID` (default `karobar-app-399ae`; project 2 = `karobar-shop2-test`) for both hardcoded checks (QR `decodeQr` project check, `generate` response check), and passes `LIVE_PROOF_CONFIG` (project-2 config path) to the Dart harness for the manual-code fallback. The Dart harness reads the project from the QR's `w` block on the scan path — verified, no change needed there. `flutter analyze`: **0 issues**. `flutter test`: **69 passed, 1 skipped** (live proof only). No app code changed — only the proof driver + live test fallback — so no APK rebuild; the APK on disk (SHA-1 `54311208…`, 12:34 UTC) is still current.
- **Watcher pointed at project 2 (this run):** Malik sent the project-2 service-account key (generated in the console ~20:06–20:08 PKT). `POST /api/booker/firebase/save` with the key + project-2 web config: status showed `source: ui`, project `karobar-shop2-test`, watcher enabled + started; `POST /api/booker/firebase/test` returned 200. The key was stored by the endpoint as a 0600 file (`server/src/services/storage/booker-firebase-service-account.json`) — verified on disk. Key/web-config values never printed anywhere.
- **FULL PROOF — ALL CHECKS PASSED (`PROOF_PROJECT_ID=karobar-shop2-test node tool/phone_proof.cjs`, exit 0):** TEST booker created (id=35) → PIN set on the desk → pairing code generated (business CITY PHARMACY, 600 s) → **desk QR decoded to the real payload (scan path, v2 `w` carrying the project-2 config)** → Dart harness drove the real `PairingService` against live Firebase + live server: anonymous sign-in ✓, claim → watcher answered → paired state ✓, device token shape `<id>|<64 hex>` ✓, wrong PIN → false ✓, desk PIN verifies server-side ✓, `sync/state` authenticates with the token (catalogue `14203:2026-12-04 06:29:13`, shops `0`) ✓, disconnect revokes the pairing ✓, token 401s after disconnect ✓. **The same APK works on two different shops' projects — proven live, not simulated.**
- **Cleanup confirmed — 0 leftovers:** DB (test sqlite): users/pairings/codes/pins/tokens/audit for the TEST booker all 0. Firestore `karobar-shop2-test`: the proof's paired claim doc + the `connection_test` heartbeat doc were deleted by an Admin SDK cleanup pass; re-listed after: claims 0, mailbox_meta 0.
- **Watcher restored to project 1:** `POST /api/booker/firebase/disconnect` deleted the stored project-2 key file (storage dir empty afterwards); `GET /api/booker/firebase/status` shows `configured: true, source: env, project_id: karobar-app-399ae`, watcher enabled + started — exactly the before-state.
- **Project-2 key custody:** the uploaded file was moved (not copied, not deleted) to `~/workspace/karobar-order-booker/firebase-service-account-project2.json` (chmod 600), next to the project-1 key — it is the only copy, since disconnect deleted the server's stored copy. No loose copy remains in `workspace/user/files/`.

### APK — FRESH BUILD (real-phone failure fix + simulate removal, 2026-12-04 16:20 UTC — replaces the 12:34 multi-shop APK)

- `build/app/outputs/flutter-apk/app-debug.apk` — **194,243,409 bytes
  (~185 MB), SHA-1 `bb8440de077b1a175e6f1de228daf0726c026cf3`, built 2026-12-04
  16:20 UTC** (Gradle task 1,356.9 s). aapt2: `com.karobar.orderbooker`,
  versionCode 1, versionName 1.0.0, compileSdk 36.
- Verified the new code is inside: `kernel_blob.bin` contains `shop-mailbox`,
  `pairing_firebase_config`, `booker_pairing_claims`, `mailbox_connect_failed`
  / `MailboxConnectFailure`, and "Not paired yet" (5×); **0 occurrences of
  "Simulate scan"** and 0 of `karobar-app-399ae` / `AIzaSy` (no baked project).
  The 12:34 APK (193,818,414 bytes, SHA-1 `54311208cdda4171eb62e51c4c036b19e710147e`)
  is replaced — do not install it.
- Build failures along the way (toolchain/network, not app code — analyze/tests
  were green throughout): (1) first attempt failed — Gradle artifact download
  from storage.googleapis.com read-timed-out (transient); (2) second attempt
  killed mid-build by a runtime restart (SIGTERM); (3) third attempt
  succeeded. `url_launcher` added as a dependency in this build (Call shop
  now dials for real).
- Build failures fixed along the way (toolchain, not app code — analyze/tests
  were green throughout): (1) `/root/.gradle/gradle.properties` was wiped by
  the restart → Gradle had no proxy → kotlin-dsl plugin unresolvable;
  restored by copying the surviving `~/.gradle/gradle.properties`. (2) A
  stale Gradle daemon held the journal lock → killed by exact PID 15228 +
  `./gradlew --stop`. (3) The Hatch Egress CA **ROTATED** at the restart (new
  fingerprint `D1:11:8E:EB…` vs old `F6:66:94:F8…`) → the dl.google.com TLS
  handshake died instantly; re-imported the current CA from
  `/run/hatch/egress-tls/ca-bundle.pem` into the JBR cacerts (durable copy
  `~/workspace/tools/hatch-egress-ca.pem`). (4) `jni-1.2.1` needs compileSdk
  35 → installed `platforms;android-35` r02 via sdkmanager (worked this
  time). Full log: `app/apk-build.log` (EXIT=0). Note: `/root/.gradle` is
  wiped on restart and the egress CA can rotate — re-check both after any
  restart.

### v1-vs-v2 QR shape situation

- Live server emits v2 only (`project` + `w`, or `project`:null with no `w`
  when unconfigured). App accepts v1+`firebase` and v2+`w`. **The
  desk-generated multi-shop QR is now REAL** — it comes from the live server
  (decoded from the desk QR PNG in the proof), no longer hand-built.
  Standardisation still open: decide whether the app should eventually refuse
  v1 (contract says it does; it doesn't yet) and refresh the stale "Stage 1"
  header/deviation note in `api_contract.dart`.

### Still open

- **Real-phone gate (now has a concrete next step — see "Real-phone pairing
  failure" above):** enable Anonymous sign-in + publish the pairing rules for
  `karobar-app-de9cc`, then retest with the fresh APK above (16:20 UTC,
  SHA-1 `bb8440de…`): fresh QR → scan → Connect → desk PIN → first sync.
  If it still fails, the error screen's Show details / View diagnostics
  names the exact step + error code — send that text back.
- Project-2 proof — **COMPLETE** (see above): full pair proof passed live
  against `karobar-shop2-test`; same APK proven on two shops' projects;
  watcher restored to project 1.
- Server base URL still not in the QR; app HTTP client ships unconfigured
  (unchanged).
- Android Firebase appId registration (unchanged open item from Stage 1).
- Stage 2+ endpoints not built (unchanged).

## APK

- `~/workspace/karobar-order-booker/app/build/app/outputs/flutter-apk/app-debug.apk`
- **FRESH (`processing` wait fix, 2026-12-05 07:30 UTC / 12:30 PKT): 227,536,130 bytes
  (~217 MB, debug build), SHA-1 `ada8d9d248e5ae70009869a5baf028f79fb60cbf`**
- The 2026-12-05 12:14 PKT build (227,535,778 bytes, SHA-1 `ffe98d33644a939a8aa5c8bd99c6620ca767913e`)
  is replaced — do not install it.
- Verified inside the new APK (`kernel_blob.bin`): new no-app messages present — "Firebase app missing" (2×), "No Firebase app was created" (2×); "Waiting for the shop computer" (3×), "Cancel attempt" (2×), `mailbox_connect_failed` (2×); **0 occurrences of "Simulate scan"**. Package `com.karobar.orderbooker`, versionCode 1, versionName 1.0.0, compileSdkVersion 36 (aapt2-verified). Size is up from 194 MB in the previous build — no cause established (same ABIs, same code plus the fix; debug builds are not size-optimized).
- The 2026-12-05 11:13 PKT build (194,250,249 bytes, SHA-1 `7f40309d67c2e2f5f1d102b83cd45479becfa769`)
  is replaced — do not install it.
- Build time: Gradle task 828.6 s (~14 min) on this VM this time.
- **Toolchain state after the restart (2026-12-04):** `/root/.gradle/
  gradle.properties` (proxy) was wiped and had to be restored from
  `~/.gradle/gradle.properties`; the Hatch Egress CA rotated and had to be
  re-imported into the JBR cacerts; `platforms;android-35` r02 was installed
  (`jni-1.2.1` needs compileSdk 35). Re-check all three after any restart.

## Toolchain (verified this session)

| Component | Version / path |
|---|---|
| Flutter | 3.50.1 stable (Dart 3.14.0), `~/workspace/tools/flutter/` |
| Android Studio | 2026.2.2 (Rabbit 2 Patch 1), `~/workspace/tools/android-studio/` |
| JDK | Android Studio bundled JBR, OpenJDK 25.0.4, `~/workspace/tools/android-studio/jbr/` |
| Android SDK | `~/workspace/tools/android-sdk/` — platforms android-34 + **android-36 (r02)**, build-tools 28.0.3 + 34.0.0 + **36.0.0**, platform-tools 37.0.3, cmdline-tools 16111833, **NDK 28.2.13676358 (r28c)** |
| Env script | `~/workspace/tools/flutter-env.sh` (source before every command) |
| Gradle | 9.5.0 (wrapper), `~/.gradle` + `/root/.gradle` (Gradle's user home is `/root/.gradle` — Java's `user.home`, not `$HOME`) |

### Corrections to the handoff state

- The handoff said JDK 17 existed at `/usr/lib/jvm/java-17-openjdk-amd64`. **It does not exist** — `/usr/lib/jvm/` is absent. The only JDK on the machine is the Studio JBR (Java 25). `flutter-env.sh` was corrected to point `JAVA_HOME` at the JBR. A Temurin JDK 21 was also downloaded as a fallback (`~/workspace/tools/temurin-21/`, 21.0.13.1) but was not needed for the build.
- The handoff said licences were placed and `flutter doctor --android-licenses` never ran. The placed licence hashes were sufficient — no licence error appeared in any build.

### SDK 36 fix (Step 0 — done via curl fallback, sdkmanager blocked)

Downloaded from `dl.google.com` and verified size + SHA-1 against `repository2-1.xml`, `unzip -t` clean, installed into the SDK tree with `source.properties` as sdkmanager would write them:

- `platforms;android-36` r02 — `platform-36_r02.zip` (65,878,410 bytes, SHA-1 `2c1a80dd…f576`)
- `build-tools;36.0.0` — `build-tools_r36_linux.zip` (63,737,259 bytes, SHA-1 `b0b63769…c6fb`)
- `build-tools;28.0.3` — also installed (28,0.3 was named in the doctor message; 36.0.0 alone satisfies it, 28.0.3 is belt-and-braces)
- `ndk;28.2.13676358` (r28c) — `android-ndk-r28c-linux.zip` (722,261,334 bytes, SHA-1 `a7b54a5d…e72a64`), installed at `ndk/28.2.13676358/` (clang 19.0.1 verified). This was needed because the first build stalled ~20 min on the NDK download (see below).

### Three sandbox gotchas found and fixed (all in the toolchain, not the app)

1. **JVM IPv4 loopback is sinkholed.** Any JVM process connecting to 127.0.0.1 gets a fake successful connect (even to a dead port) and no data flows; Python/C behave normally. Root cause: the JVM defaults to IPv6 sockets here and IPv4-mapped loopback is misrouted out the ULA interface. Fix: `-Djava.net.preferIPv4Stack=true` — added to `android/gradle.properties` (`org.gradle.jvmargs`) and exported as `JAVA_TOOL_OPTIONS` in `flutter-env.sh`. This was the Gradle "daemon started but could not be connected to" failure.
2. **TLS MITM on dl.google.com.** The egress proxy re-signs `dl.google.com` with `CN=Hatch Sandbox Egress CA; O=Hatch`, which the JVM does not trust (PKIX failure) — while `repo.maven.apache.org` and `plugins.gradle.org` pass through with real certs. Fix: extracted that CA from `/run/hatch/egress-tls/ca-bundle.pem` and imported it into the JBR + Temurin cacerts (alias `hatch-sandbox-egress-ca`). Durable copy: `~/workspace/tools/hatch-egress-ca.pem`. This was the "AGP 9.3.1 not found" failure.
3. **Gradle daemon + NDK download stalls.** The AGP's NDK download through the daemon's HTTP client stalls at 0 bytes. Fix: pre-downloaded the NDK via curl (fast) and installed it by hand (above). Also: Gradle heap reduced from `-Xmx8G` to `-Xmx2g` in `android/gradle.properties` (template default exceeds this VM's RAM), and proxy settings (host/port + auth, from env, host/port only recorded here) were written to `/root/.gradle/gradle.properties` — the `/home/hatch/.gradle` copy alone is ignored because Gradle's user home is `/root/.gradle`.
4. **`/tmp` is a 512 MB tmpfs.** The NDK unzip filled it. Large extractions must go under `~/workspace/` (57 GB free), never `/tmp`.

### flutter doctor — final state (after the SDK 36 fix)

- `[✓] Flutter (3.50.1)` · `[✓] Android toolchain — Android SDK version 36.0.0` · `[✓] Proxy Configuration` · `[✓] Connected device (1 available)` · `[✓] Network resources`
- `[✗] Chrome` and `[✗] Linux toolchain` — irrelevant (Android-only target, no GUI here).

## What was built

Navigation: **go_router** with a `ShellRoute` bottom nav (Home / Shops / Orders / More). State: single `AppState` ChangeNotifier (`lib/state/app_state.dart`) behind an `InheritedNotifier`. Theme: **Karobar Blue, Material 3 Expressive** — primary `#006DE3`, navy `#002458`, success green `#069539` (signal only; text green `#067A2E`), light/dark/system modes. Logo asset copied to `assets/karobar-app-logo.jpg`. Money: `formatMoney` (`Rs. 8,700` / `Rs. 8.50`). All lifecycle wording verbatim from design.md §6.2.

### Screens done (first slice + supporting screens)

| Flow | Screens | Notes |
|---|---|---|
| A — pairing | A1 Splash, A2 Welcome, A3 QR scanner, A4 Pairing confirmation, A5 PIN entry | A1 auto-advances (1.4 s) to Welcome/Home by paired state; A3 has scan-frame placeholder + 6-digit code entry with the exact inline error; A5 is a 4-digit pad, 4th digit auto-advances |
| B — home | B1 Home, B3 Notifications (minimal) | Greeting, date, 1 Draft / 3 Submitted / 0 Waiting-to-sync cards (tap → E1 tab), top New Order + Add Shop, "Continue where you left off" draft card, Previous orders with Order again, My route, sync card |
| C — shops | C1 Shops list, C2 Shops map (wireframe stand-in), C3 Shop details, C4 Add shop | C1 sticky top "+ Add Shop" + Map toggle (v2.3), search + chips, pending-approval pill; C3 blocks ordering on pending shops + "Simulate: manager approved ✓" demo action; C4 submits for approval, duplicate-name warning |
| D — catalogue/order | D1 Catalogue, D4 Product detail (full screen), D5 Quantity sheet, D6 Cart, D7 Empty cart, D8 Review, D9 Confirm, D10 Result | Pack/unit switcher + stepper + keypad (≤9,999), scheme badges, over-stock warning "Needs stock confirmation" (never clamped, Q4), Add disabled at qty 0, remove-with-Undo, "Estimated order total" throughout, D9 double-tap protection, D10 all four outcomes (submitted live; queued/failed/unknown previewable via chips) |
| E — orders | E1 Orders list (4 tabs), E2 Order details | E1 sticky New Order, search, "Order again" on submitted/delivered; E2 timeline, Edit/Cancel at the top (Q9: allowed while Received; cancel really marks Cancelled) |
| F/G — support | F1 Sync center (lite), G1 More, G3 Connected business, G4 Settings, G5 Language, G6 Help (lite) | G4 mode picker Light/Dark/System (works — rebuilds via `ListenableBuilder`), toggles, sign-out with confirm; G3 disconnect/re-pair confirm (one business per phone) |

### Verified end-to-end in widget tests

Splash → Welcome → QR → pairing → PIN → Home → New Order → Al-Madina → catalogue → Paracetamol ×10 packs + Vitamin C ×2 packs → cart → review → confirm → result: **"Estimated order total Rs. 8,700"** at every step; "Order again" from Home copies ORD-SAMPLE-001 into a new draft cart (Rs. 8,700).

### Remaining 42-screen backlog (by flow)

- **A: A6 Initial data sync, A7 Connection ready — BUILT in Stage 1** (see Stage 1 section). PIN now goes to A6 after pairing, A7 after sync.
- **B: B2 Quick action sheet** — not built (B1 buttons go direct instead).
- **C: none outstanding** (C1–C7: C7 Shop visit started not built — C3's "Start Visit / New Order" goes straight to the catalogue).
- **D: none outstanding for the slice** (D1–D10 all present).
- **E: E3 timeline is inside E2 (as specced), E4 Draft editor, E5 Cancel/edit screen** — E4's change-notice/accept-prices flow not built (draft loads directly into the cart); E5's confirm is inline in E2 instead of a separate screen.
- **F: F2 Offline banner/screen, F3 Sync conflict, F4 Error gallery — BUILT in Stage 1** (see Stage 1 section).
- **G: none outstanding at lite level** (G1–G6 present; G2 Profile is folded into More/Settings — no separate profile screen yet).

## Verification results

- `flutter analyze`: **No issues found** (0 errors, 0 warnings, 0 infos).
  - Note: Flutter 3.50.1 deprecates `package:flutter/material.dart` in favour of the `material_ui` package (the template's own dependency) — all imports were switched to `package:material_ui/material_ui.dart`, which is the same Material library repackaged. One real bug found by the tests and fixed in the app: `Size.fromHeight(52)` in the button theme sets min-width to infinity and crashes any button placed in a `Row` — changed to `Size(0, 52)`. The quantity sheet was also made scrollable (it overflowed with the keypad open on short screens).
- `flutter test`: **81 passed, 1 skipped** (was 58 passed, 1 skipped at first slice; updated 2026-12-04 ~20:30 PKT for the real-phone pairing fix — new `test/mailbox_failure_test.dart`, 12 tests; see "Real-phone pairing failure" section above) — the skipped test is the live proof (`test/live/live_pairing_test.dart`, runs only with `RUN_LIVE_PROOF=1`).
- `flutter build apk --debug`: **exit 0**, APK as above (Gradle task 600.1 s).

## How to run it

```sh
source ~/workspace/tools/flutter-env.sh
cd ~/workspace/karobar-order-booker/app
flutter analyze        # expect: No issues found
flutter test           # expect: 58 passed, 1 skipped (live proof)
flutter build apk --debug   # ~10 min first time; APK at build/app/outputs/flutter-apk/app-debug.apk
```

Install on a phone: `adb install build/app/outputs/flutter-apk/app-debug.apk` (adb is present in the SDK platform-tools; no emulator was attempted on this VM).

## Honest gaps / known limitations

- **Emulator never run.** No GUI on this VM; the app is verified by widget tests + a successful APK build only. It has not been seen running on a real device or emulator.
- **QR scan is real now (Stage 1).** A3 uses the camera via `mobile_scanner` and claims through the Firebase mailbox; the 6-digit manual-code path claims the same pairing. "Simulate scan" helpers remain for tests/demo with contract-shaped sample payloads.
- **PIN is verified server-side when a server address is configured (Stage 1).** The PIN is set by the desk; wrong PIN → 422 → "Wrong PIN — try again.", 5 wrong in 2 min → 429 lockout, revoked token → 401 → sign out + wipe. With no server address configured (the app's current state — see Stage 1 open items) the demo stand-in applies: the first PIN entered in demo mode is accepted and stored locally.
- **No real backend for catalogue/orders — all data is local sample data.** Shops, products, prices, stock, orders and sync state are the design.md SAMPLE set (City Care Pharmacy, Ahmed Raza, 5 shops incl. pending Hassan Medical Store, 4 products, ORD-SAMPLE-001–004). Submitted orders get the SAMPLE reference `ORD-SAMPLE-004`; nothing leaves the phone except the pairing claim (Stage 1). Catalogue/shops/schemes sync is Stage 2.
- **Sync is live only for pairing + sync/state (Stage 1).** The Sync Center, F2 offline explainer, F3 conflict screen and F4 error gallery are built; order sync is Stage 2/3.
- **B2, C7, E4, E5 (separate screen), G2** are not built yet (see backlog above).
- **Debug APK is 151 MB** (debug symbols + Dart VM). A release build will be far smaller; release signing is not configured.
- **Build takes ~10 min** on this VM (1.5 shared CPUs, 2 GB Gradle heap). Subsequent builds reuse the daemon and caches.
- **Two toolchain fixes are VM-local and must be repeated if the toolchain is reinstalled:** the Hatch Egress CA in the JBR cacerts (re-import from `~/workspace/tools/hatch-egress-ca.pem`) and the `preferIPv4Stack` flag (already in `flutter-env.sh` + `android/gradle.properties`, so it survives reinstalls of the JDK but not a fresh `flutter create`).
- **An approval timed out** during an early `flutter doctor` run in this session (the doctor output itself still came through; nothing was retried on that approval). The parent should check whether anything is still pending.
- **One `env` dump during diagnosis printed the proxy URL including its password into tool output.** It was not copied anywhere else and is not in this report; only host/port (`hatch-egress-proxy:3128`) are recorded here.
