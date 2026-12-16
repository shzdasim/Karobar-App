# City Pharmacy — Android customer app (source only)

Native Kotlin + Jetpack Compose, single module. Customers **register
first, then log in** (mobile number + password, email optional, OTP
sent to the mobile to verify it), browse **all** medicines published
by desktop Karobar, order for delivery (COD) or pickup (pay at
counter), and watch live order status. A prescription reference
**and at least one uploaded prescription photo/PDF** are asked **only**
when the cart contains a controlled/narcotic medicine
(`requires_prescription: true`); every other medicine orders normally.
Stock quantity is never shown — only **Available / Not Available**.

> Status: source written 2026-12-16. **No APK has been built** (toolchain
> work is stopped on Malik's order) and nothing here is pushed. The PNGs in
> `preview/` are labelled HTML design previews, **not** app screenshots.

## How it connects (same Firebase relay idea as Booker)

Firebase Auth customer accounts (see "Accounts & OTP" below).
Firestore contract:

| Collection | Doc | Direction | Shape |
|---|---|---|---|
| `customer_catalogue_manifest` | `current` | desktop → app | `{ manifest: {version, chunk_ids[] or chunk_count}, profile: {name, phone, address, delivery_fee, free_delivery_above, minimum_order} }` |
| `customer_catalogue_chunks` | chunk docs | desktop → app | `{ products: [row, …] }` |
| `customer_orders` | id = `idempotency_key` | app → desktop | `{ relay_status: "pending", uid, payload: order }` |
| `customer_order_status` | id = `idempotency_key` | desktop → app | `{ uid, status, reference, message, confirmed_total, delivery_fee }` (app reads its own) |
| `customer_profiles` | id = uid | app → app | `{ uid, name, phone_e164, email, updated_at }` (own doc only) |
| Cloud Storage `prescriptions/{uid}/{orderDraftId}/{fileId}-{file_name}` | object | app → desktop | prescription JPG/PNG/WebP/PDF; `orderDraftId` **is** the `idempotency_key` |

Catalogue row:
`{ id, name, formulation, pack_label, brand, category, sell_options: [{kind: "unit"|"pack", label, price}], availability: "available"|"not_available", image_url, requires_prescription }`

Order payload:
`{ idempotency_key, customer: {name, phone, address, area}, fulfilment: "delivery"|"pickup", payment_method: "cod"|"pay_at_pickup", lines: [{product_id, sell_kind, qty}], prescription_refs: [], prescription_files: [] }`

### Prescription upload contract (exact)

At checkout, only when the cart has a controlled/narcotic line, the customer
attaches prescription files by **camera** (`TakePicture` + `FileProvider`,
no CAMERA permission), **gallery** (`PickMultipleVisualMedia` /
`PickVisualMedia`), or **PDF picker** (`OpenMultipleDocuments` /
`OpenDocument`, `application/pdf`). Rules, enforced on-device and mirrored
in `storage.rules.example`:

- **Max 5 files**, each **JPG/PNG/WebP/PDF** (`image/jpeg`, `image/png`,
  `image/webp`, `application/pdf`) and **max 10 MB** (`10 * 1024 * 1024`
  bytes), non-empty. Invalid/extra files are reported, never silently dropped.
- Each file uploads immediately to
  `prescriptions/{uid}/{orderDraftId}/{fileId}-{file_name}` where `uid` is
  the anonymous Firebase uid, `orderDraftId` is the order's
  `idempotency_key` (created on first attach, persisted, reused on retry),
  `fileId` is a per-file UUID, and `file_name` is sanitised
  (`[A-Za-z0-9._-]`, canonical `.jpg`/`.png`/`.webp`/`.pdf` extension).
  Storage object content-type is set, plus custom metadata
  `order_draft_id` / `file_id` (no customer details).
- UI shows a thumbnail (PDF icon for PDFs), size/type, **upload progress %**,
  and per-file **Cancel upload** (while uploading), **Retry** (failed/
  cancelled — re-uploads to the same path), **Replace** (new fileId, old
  object deleted best-effort) and **Remove** (cancels + deletes object
  best-effort). Camera captures are private files, deleted on remove/replace
  and after a successful order.
- The order cannot be placed for a narcotic cart until the reference text
  is filled, **≥1 file is `Uploaded`, and no attached file is still
  uploading/failed/cancelled**. Non-narcotic orders send
  `prescription_files: []` (and any stale attachments are deleted, not sent).
- The order document carries metadata only — **no public/download URL is
  created, requested, or stored**:

  ```json
  "prescription_refs": ["Dr. Khan — 14 Dec 2026"],
  "prescription_files": [
    {
      "storage_path": "prescriptions/<uid>/<idempotency_key>/<fileId>-prescription_20261216_075128.jpg",
      "file_name": "prescription_20261216_075128.jpg",
      "content_type": "image/jpeg",
      "size_bytes": 2516582,
      "uploaded_at": "2026-12-16T07:51:28Z"
    }
  ]
  ```

  `size_bytes` is a number, `uploaded_at` an ISO-8601 UTC string. Desktop
  Karobar must validate each `storage_path` is under
  `prescriptions/{payload uid}/{idempotency_key}/` and fetch the object by
  path with the Admin SDK; the app itself cannot read/list Storage
  (`storage.rules.example`: own-uid create/update/delete only, read denied).
  Orphaned objects (app killed after upload, failed deletes) are
  unreferenced and unreadable by customers — cover them with a server-side
  lifecycle/cleanup rule.

Idempotency: the order doc id **is** the UUID key, and the app persists the
key across a failed submit, so a retry can never duplicate the order on the
desktop. The last order key is kept on-device so status survives restarts.

Suggested security rules: `firestore.rules.example` (merge with the Booker
rules; desktop writes via Admin SDK). Note the status doc must carry `uid`
for the read-own rule.

## Accounts & OTP

- **Register:** name, mobile number, optional email, password
  (≥8 chars, letter + number). An OTP SMS verifies the mobile;
  ordering is blocked until verification completes.
- **Login:** mobile number + password. Session persists; logout is
  on the Account tab. **Forgot password:** OTP to the registered
  mobile, then set a new password.
- Identity: the login credential is Firebase email/password with a
  synthetic internal email derived from the number
  (`92300…@phone.citypharmacy.app`, never shown/mailed); the real
  email, when given, is a contact email on the profile. The OTP
  phone credential is **linked to the same uid** — including onto a
  pre-existing anonymous uid, so earlier orders/uploads stay
  attached. Firestore rules require the order's phone to equal the
  OTP-verified `phone_number` claim; anonymous ordering is closed.
- **OTP channel/cost (researched 2026-12-16):** Firebase Phone Auth
  SMS. First **10 SMS/day are not billed** — effectively free at
  launch volume — then **US$0.20/SMS to Pakistan** (~Rs 56). The
  project must be on the **Blaze** plan (card on file) with the SMS
  region policy restricted to PK only, plus a budget alert
  (SMS-pumping fraud is the main cost risk). At sustained
  >10–15 OTPs/day, move OTP delivery to a local PK short-code
  gateway (~**Rs 4.8/SMS**, e.g. SendPK Rs 10,000/2,083 OTPs, NTN +
  authorization paperwork) and mint Firebase custom tokens
  server-side. **Never send OTPs from the shop's WhatsApp number**
  via unofficial automation — a ban would kill the shop inbox.
  Email/Google sign-in is the free fallback if OTP is ever down.

## Firebase setup (config needed from Malik)

1. In the **same Firebase project** the desktop relay/Booker uses, enable
   **Authentication → Anonymous**, **Email/Password**, and **Phone**
   sign-in. Phone OTP needs the **Blaze** plan; set the SMS region
   policy to **Pakistan only** and add a budget alert.
2. Register an Android app in that project. **Package name decision
   needed:** source currently uses placeholder `com.citypharmacy.customer`
   (`app/build.gradle.kts` → `applicationId`/`namespace`). Confirm or change
   it *before* registering — it cannot change after Play Store release.
3. Download the real **`google-services.json`** and place it at
   `app/google-services.json`. It is git-ignored; never commit it.
   `app/google-services.json.example` is only a labelled placeholder with
   `REPLACE_ME` values — **no fake key is bundled**.
   - The google-services Gradle plugin is applied only when the real file
     exists. Without it the app shows a "Firebase is not configured" screen
     instead of crashing.
4. Deploy/merge the Firestore rules (above).
5. Enable **Cloud Storage** in the same project (check the project's
   plan/billing requirements for Storage in the Firebase console) and
   deploy/merge `storage.rules.example`. Without Storage enabled/rules,
   prescription uploads fail with a Retry option and narcotic orders
   cannot be placed; non-narcotic ordering is unaffected.

## CI builds (Malik's rule: Android push -> Android app)

`.github/workflows/city-pharmacy-android.yml` (city-pharmacy branch only)
runs on pushes touching `city-pharmacy-android/**`: JDK 17 + Android SDK
35 + Gradle 8.9, version `1.0.<run number>` / versionCode = run number.
APK is uploaded as a workflow artifact and published to the rolling
**`city-pharmacy-android-latest`** prerelease -- never `electron-latest`.

- **Signed release** (APK + AAB) when these repo secrets exist:
  `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
- Without them: **debug-signed APK** (`-debug` suffix) -- installable for
  phone testing, never a Play/customer release.
- `CITY_PHARMACY_GOOGLE_SERVICES_JSON_BASE64` secret injects the real
  `google-services.json` at build time; without it the APK shows the
  Firebase-not-configured screen.

Desktop counterpart: `.github/workflows/city-pharmacy-desktop.yml` builds
the City desktop installers (separate appId, version `3.1.<run>`) to the
`city-pharmacy-desktop-latest` prerelease. The public nodejs release
(`release.yml`, `electron-latest`) is untouched by both.

Local build: Android Studio / JDK 17 / SDK 35; no Gradle wrapper is
committed yet, CI provides Gradle 8.9 directly.

## Layout

```
app/src/main/java/com/citypharmacy/customer/
  MainActivity.kt                  Firebase init guard + Compose entry
  model/Models.kt                  contract types + order/status models
  data/CityPharmacyRepository.kt   anon auth, catalogue, Storage upload, order submit, status
  data/PrescriptionFiles.kt        type/size/count validation + file-name sanitising
  ui/AppViewModel.kt               cart/checkout + prescription upload state (progress/retry/cancel)
  ui/PrescriptionUploadSection.kt  camera/gallery/PDF launchers, thumbnails, file rows
  ui/App.kt                        Products / Cart / Checkout / My order screens
  ui/Theme.kt                      deep green #064E3B / gold #B45309 (locked logo colours)
preview/                           labelled HTML design previews (not the APK),
                                   incl. prescription-upload.html
```

## Known limits / not yet done

- Not compiled, not run on a device — syntax was sanity-checked only.
- No launcher icon yet (add City Pharmacy logo adaptive icon before release).
- Prescription attachments are session-only: if the app process is killed
  mid-checkout the customer re-attaches (the draft/idempotency key and any
  already-uploaded objects survive; re-attached files get new fileIds under
  the same draft). Gallery/PDF Uris are not copied into app storage.
  Pharmacy still verifies the original before supplying a controlled medicine.
- Delivery fee/minimum from `profile` are parsed but the final total is
  left to the pharmacy's confirmation (`confirmed_total` in status).
- One order's status is tracked on-device (the latest); no order history.
- Desktop side must publish the catalogue chunks and write status docs
  (including `uid`) for the app to show data.
