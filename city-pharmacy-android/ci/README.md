# CI emulator flow

`emulator-flow.sh` drives the published City Pharmacy APK on a GitHub
Actions KVM emulator (the local VM has no Docker/KVM, so CI is the
emulator). It runs after the signed APK publishes, in the non-blocking
`emulator-screenshots` job of `.github/workflows/city-pharmacy-android.yml`,
at three sizes: 1080×2400, 1080×1920, 720×1280.

Journey: onboarding → home → pull-to-refresh → deals → prescription →
profile/login → search (typed) → product detail → quantity popup →
cart → checkout login-gate → drawer/orders login-gate → real
update-check dialog → home. Taps and assertions use UIAutomator
hierarchy text/content-descriptions (the app has no Compose testTags).

Artifacts per size (`emulator-flow-<size>-<version>`):
`assertions.txt` (PASS/FAIL verdict — there are no silent skips; an
unreachable step is a FAIL and the script exits nonzero),
`screenshots/*.png`, `hierarchy/*.xml`, `emulator-flow.mp4` (first
180s — Android's screenrecord cap; screenshots cover the whole journey
regardless), `logcat.txt`, `logcat-crashes.txt`, `install.txt`,
`package.txt`. Uploaded always, pass or fail; the job is
`continue-on-error`, so a red flow never blocks a release, but the
workflow copies `assertions.txt` into the run summary and raises an
error annotation on any FAIL so it cannot pass unnoticed. Each
hierarchy capture deletes the previous on-device dump first, so a
failed `uiautomator dump` can never re-judge the previous screen.
Exact-match labels use rendered casing: `PrimaryButton` uppercases, so
the guest profile button is `LOGIN / REGISTER` in the hierarchy.

Honest limits: checkout form and My Orders need a verified WhatsApp-OTP
account, so CI asserts the login gate and never places an order. The
update dialog is the real check (no mock server, no backdoor);
"Update now" is never tapped. Product steps need the live catalogue;
if it fails to load they FAIL loudly instead of skipping.

Local checks (no device): `bash -n emulator-flow.sh` and
`EMULATOR_FLOW_SELF_TEST=1 bash emulator-flow.sh` (parser unit checks).

Workflow-file changes cannot be pushed by Muse's GitHub App (no
Workflows permission) — apply them through the GitHub web editor.
The script itself is a normal file and pushes normally; the workflow
change is what wires it in (checkout + one-line script invocation +
3-size matrix + artifact upload).
