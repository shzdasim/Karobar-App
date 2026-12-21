<p align="center">
  <img src="app/src/main/res/drawable-nodpi/city_pharmacy_logo.png" alt="City Pharmacy" width="320">
</p>

<h1 align="center">City Pharmacy — Official Android App</h1>

<p align="center"><strong>Order your medicines online · اپنی ادویات آن لائن آرڈر کریں</strong></p>

<p align="center">
  <a href="https://github.com/shzdasim/Karobar-App/releases/download/city-pharmacy-android-latest/CityPharmacy-Android.apk">
    <img src="https://img.shields.io/badge/Download_Android_App-1.0.31-064E3B?style=for-the-badge&logo=android&logoColor=white" alt="Download City Pharmacy Android app">
  </a>
</p>

<p align="center">Version <strong>1.0.31</strong> · Android 8.0 or newer · Free · Cash on Delivery</p>

## Download / ڈاؤن لوڈ

Tap the green **Download Android App** button above. The button always
downloads the latest signed City Pharmacy app.

اوپر والے سبز بٹن پر کلک کریں۔ یہ ہمیشہ سٹی فارمیسی ایپ کا تازہ ترین
دستخط شدہ ورژن ڈاؤن لوڈ کرے گا۔

### Why does my phone show a warning?

This is normal for now. The app is not on Google Play yet, so Chrome
warns about any app downloaded from a website, and Android asks before
installing an app that did not come from Google Play. The warning does
**not** mean this official app is harmful. We are preparing the Google
Play Store release; after that, this warning will not appear.

### Safe install steps

1. Tap **Download Android App**.
2. If Chrome asks, tap **Keep** or **Download anyway**.
3. Open the downloaded file.
4. If Android asks, allow **Install unknown apps** for Chrome.
5. Tap **Scan app** if Play Protect offers a scan, then **Install anyway**
   / **Install**.
6. Open **City Pharmacy** and register with your mobile number.

### فون وارننگ کیوں دیتا ہے؟

یہ ابھی نارمل ہے۔ ایپ ابھی گوگل پلے اسٹور پر نہیں ہے، اس لیے ویب سائٹ
سے ڈاؤن لوڈ ہونے والی ہر ایپ پر کروم وارننگ دیتا ہے اور اینڈرائیڈ
انسٹال کرنے سے پہلے اجازت مانگتا ہے۔ اس کا مطلب یہ نہیں کہ یہ ہماری
اصل ایپ نقصان دہ ہے۔ گوگل پلے اسٹور ریلیز کی تیاری جاری ہے؛ اس کے بعد
یہ وارننگ نہیں آئے گی۔

### محفوظ طریقے سے انسٹال کریں

1. **Download Android App** پر کلک کریں۔
2. کروم پوچھے تو **Keep** یا **Download anyway** دبائیں۔
3. ڈاؤن لوڈ شدہ فائل کھولیں۔
4. اینڈرائیڈ پوچھے تو کروم کے لیے **Install unknown apps** کی اجازت دیں۔
5. پلے پروٹیکٹ اسکین کی پیشکش کرے تو **Scan app**، پھر **Install anyway**
   / **Install** دبائیں۔
6. **City Pharmacy** کھولیں اور موبائل نمبر سے رجسٹر کریں۔

### Verify it is ours

- Package: `com.citypharmacy.customer`
- Signing certificate SHA-256:
  `8B:F9:31:26:81:32:4E:D4:11:5B:9D:4D:B5:23:18:4D:F2:B3:FA:8D:D4:C6:F4:DE:E5:C4:76:B3:B0:B8:73:4C`
- Version 1.0.31 file SHA-256:
  `63a23978c4024236acf91d9164e920d6e7f25f22ec6496606443e3f8e5a7ff54`

> **Coming soon: Google Play Store.** Until then, download only from
> this official City Pharmacy page or the QR code shown in our shop.

---

## For developers

Native Kotlin + Jetpack Compose, single module. Customers **register
first, then log in** (mobile number + password, email optional, a
6-digit code sent on WhatsApp by the shop PC to verify the mobile),
browse **all** medicines published
by desktop Karobar, order for delivery (COD) or pickup (pay at
counter), and watch live order status. A prescription reference
**and at least one uploaded prescription photo/PDF** are asked **only**
when the cart contains a controlled/narcotic medicine
(`requires_prescription: true`); every other medicine orders normally.
Stock quantity is never shown — only **Available / Not Available**.

> Status: signed Android **1.0.31** is published to the
> `city-pharmacy-android-latest` release (download button above).
> The PNGs in `preview/` are labelled HTML design previews, **not**
> app screenshots.

## How it connects (same Firebase relay idea as Booker)

Firebase Auth customer accounts (see "Accounts & OTP" below).
Firestore contract:

| Collection | Doc | Direction | Shape |
|---|---|---|---|
| `customer_catalogue_manifest` | `current` | desktop → app | `{ manifest: {version, chunk_ids[] or chunk_count}, profile: {name, phone, address, delivery_fee, free_delivery_above, minimum_order} }` |
| `customer_catalogue_chunks` | chunk docs | desktop → app | `{ products: [row, …] }` |
| `customer_orders` | id = `idempotency_key` | app → desktop | `{ relay_status: "pending", uid, payload: order }` |
| `customer_order_status` | id = `idempotency_key` | desktop → app, plus one app write | `{ uid, status, reference, message, confirmed_total, invoice_no, invoice_total, discount_amount, delivery_fee, invoice_items: [{name, qty, unit_price, line_total, is_free}], customer_received_at }` (app reads its own; the only app write is `customer_received_at`) |
| `customer_profiles` | id = uid | app → app | `{ uid, name, phone_e164, email, updated_at }` (own doc only) |
| `customer_otp_requests` | id = requestId | app ⇄ desktop | app creates `{ uid, phone_e164, purpose: "register"\|"reset", status: "pending", created_at }`, listens to its own doc, submits `{ attempt_hash, attempt_at }`; desktop stamps `status` (`sent`/`wrong`/`failed`/`verified`/`expired`/`locked`), `customer_message`, `attempts_left`, and `reset_token` (reset only) |
| `customer_prescription_uploads` | id = uploadId, `chunks/{index}` subcollection | app → desktop | prescription JPG/PNG/WebP/PDF as chunked base64 (600 KiB raw/chunk) — **no Firebase Storage / Blaze needed**; manifest carries uid/order_draft_id (= `idempotency_key`)/sha256/chunk_count/status |

Catalogue row:
`{ id, name, formulation, pack_label, brand, category, sell_options: [{kind: "unit"|"pack", label, price}], mrp_pack_price, mrp_unit_price, pack_units, availability: "available"|"not_available", image_url, requires_prescription }`

MRP is our sale price (Malik 2026-12-18): cards, detail, quantity
popup, cart and deals list **MRP (Pack)** and **MRP (Unit)** both
when present — no strike-through, no invented discount. Older
snapshots without `mrp_*_price` fall back to the `sell_options`
price (the same money). `image_url` is shown on every product
surface (cards, search suggestions, category, related, detail,
cart, checkout, deals); missing/broken images fall back to an
honest name-initial placeholder, never a guessed pack image.

Deals (profile and/or manifest `deals`, parsed tolerantly; old
snapshots without them simply show the honest empty Deals tab):

`deals: [{ id, title, type, starts_at, ends_at, buy: {product_id, name, qty, kind}, get: {product_id, name, qty, kind}, bundle: {product_ids, percent} }]`

Buy-X-get-Y-free (incl. buy 2 get 1 and buy-A-get-B) earns free
items on top of the paid quantity per complete set; a bundle earns
`percent`% off the bundle set value per complete set. Expired /
not-yet-started deals are ignored. The app mirrors this maths in
the cart (free lines at Rs 0 labelled FREE, bundle discount line,
"You save …"); **the checkout payload is unchanged — paid lines
only, the server applies the deal at invoicing.**

Order payload:
`{ idempotency_key, customer: {name, phone, address, area}, fulfilment: "delivery"|"pickup", payment_method: "cod"|"pay_at_pickup", lines: [{product_id, sell_kind, qty}], prescription_refs: [], prescription_files: [] }`

### Prescription upload contract (exact)

At checkout, only when the cart has a controlled/narcotic line, the customer
attaches prescription files by **camera** (`TakePicture` + `FileProvider`,
no CAMERA permission), **gallery** (`PickMultipleVisualMedia` /
`PickVisualMedia`), or **PDF picker** (`OpenMultipleDocuments` /
`OpenDocument`, `application/pdf`). Rules, enforced on-device and mirrored
in `firestore.rules.example` + the desktop validator:

- **Max 5 files**, each **JPG/PNG/WebP/PDF**, non-empty. Invalid/extra
  files are reported, never silently dropped.
- **No Firebase Storage** (2026-12-19): Storage needs a Blaze plan /
  provisioned bucket the shop does not have (uploads failed "Object does
  not exist at location"). Bytes go through a **Firestore chunked-base64
  relay** instead — same free plan as the order relay:
  `customer_prescription_uploads/{uploadId}` (manifest: uid,
  order_draft_id, file_name, content_type, size_bytes, sha256,
  chunk_count, chunk_raw_bytes=614400, status uploading→complete,
  created_at, expires_at) plus `chunks/{index}` docs
  `{uid, index, data}` with 600 KiB raw bytes each (base64 doc ~800 KB,
  under Firestore's 1 MiB limit).
- **Images are compressed on-device**: kept as-is only when already
  ≤2048px and ≤~1.2 MB; otherwise EXIF-rotated, scaled to 2048px and
  JPEG-compressed (quality 82→72→62→52) toward ~1.2 MB. Picked photos up
  to 10 MB are accepted pre-compression. **PDFs upload as-is, max 3 MB**
  (clear error over that — attach a smaller PDF or a photo). Hard relay
  cap **3 MB/file, max 6 chunks**.
- `uploadId` is the per-file UUID; retry overwrites the same docs.
  `orderDraftId` is the order's `idempotency_key` (created on first
  attach, persisted, reused on retry); `file_name` is sanitised
  (`[A-Za-z0-9._-]`, canonical extension — `.jpg` when recompressed).
- UI shows a thumbnail (PDF icon for PDFs), size/type, **upload progress %**,
  and per-file **Cancel upload** (while uploading), **Retry** (failed/
  cancelled), **Replace** and **Remove** (relay docs deleted best-effort).
  Failures show a specific message (too large / unreadable / upload not
  switched on / no connection / quota), never a generic internet error
  for a configuration problem. Camera captures are private files, deleted
  on remove/replace and after a successful order.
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
      "storage_path": "prescriptions/<uid>/<idempotency_key>/<uploadId>-prescription_20261219_075128.jpg",
      "file_name": "prescription_20261219_075128.jpg",
      "content_type": "image/jpeg",
      "size_bytes": 812345,
      "uploaded_at": "2026-12-19T07:51:28Z",
      "relay": "firestore",
      "upload_id": "<uploadId>",
      "sha256": "<hex sha256 of relayed bytes>",
      "chunk_count": 2
    }
  ]
  ```

  `storage_path` is now a logical identifier binding the upload to this
  uid+draft. Desktop Karobar validates it, reassembles the chunks with
  the Admin SDK, verifies size + sha256 + sniffed type against the
  metadata, stores the file locally, then **deletes the cloud copy**.
  Uploads never attached to an order are swept by the desktop after
  7 days (`expires_at` also allows an optional Firestore TTL policy).
  Legacy orders from older app builds (no `relay` fields) are still
  fetched from Firebase Storage by `storage_path` when a bucket exists.
  Firestore rules: registered + phone-verified, own uid only,
  create/update/delete own manifest+chunks, read own doc, **no list**.

Idempotency: the order doc id **is** the UUID key, and the app persists the
key across a failed submit, so a retry can never duplicate the order on the
desktop. The last order key is kept on-device so status survives restarts.

Suggested security rules: `firestore.rules.example` (merge with the Booker
rules; desktop writes via Admin SDK). Note the status doc must carry `uid`
for the read-own rule.

## Accounts & OTP (WhatsApp — no SMS)

- **Register:** name, mobile number (must be on WhatsApp), optional
  email, password (≥8 chars, letter + number). After the password
  account is created the app requests a WhatsApp code; ordering is
  blocked until verification completes.
- **Login:** mobile number + password; the ID token is
  force-refreshed so `wa_phone_verified`/`wa_phone` claims are
  current. Session persists; logout is on the Account tab.
  **Forgot password:** WhatsApp code to the registered mobile, then
  set a new password.
- Identity: the login credential is Firebase email/password with a
  synthetic internal email derived from the number
  (`92300…@phone.citypharmacy.app`, never shown/mailed); the real
  email, when given, is a contact email on the profile. Registration
  links onto a pre-existing anonymous uid, so earlier orders/uploads
  stay attached. Firestore rules require the order's phone to equal
  the verified phone claim (`wa_phone`, legacy `phone_number`
  fallback); anonymous ordering is closed.
- **OTP contract (`customer_otp_requests`, shop PC is the
  authority):** the app creates
  `{uid, phone_e164, purpose: "register"|"reset", status: "pending",
  created_at: serverTimestamp}` and listens to its own doc. The shop
  PC sends the 6-digit code on WhatsApp and stamps `sent`, or
  `failed` with a customer-readable `customer_message` (e.g. shop
  WhatsApp disconnected / shop computer offline — shown verbatim).
  While a request stays `pending` >20s the app shows "Waiting for
  City Pharmacy… the shop computer may be offline." The customer
  types the code; the app updates only
  `attempt_hash = sha256hex(requestId + ":" + code)` and
  `attempt_at` — the plain code never leaves the phone. The shop
  answers `verified`, `wrong` (+ `customer_message`,
  `attempts_left`), `expired` or `locked`. Resend creates a new
  request after a 60s cooldown. **Register:** on `verified` the shop
  has set custom claims `wa_phone_verified`/`wa_phone`; the app
  force-refreshes its ID token and reads `phoneVerified` from the
  claims (legacy SMS `phone_number` claim still honoured).
  **Reset:** the app bootstraps an anonymous session, requests a
  `reset` code; on `verified` the doc carries `reset_token` (custom
  token for the real account) — the app signs in with it, sets the
  new password, then best-effort clears `reset_token` (rules may
  refuse after the uid changes; the shop expires it server-side).
- **No Firebase Phone Auth / SMS anywhere** — no Blaze plan or SMS
  region policy needed for OTP. The trade-off is availability: codes
  only go out while the shop PC + shop WhatsApp are online, which is
  why the waiting/offline states above exist.

## Firebase setup (config needed from Malik)

1. In the **same Firebase project** the desktop relay/Booker uses, enable
   **Authentication → Anonymous** and **Email/Password** sign-in.
   Phone sign-in is **not** needed: OTP codes are sent on WhatsApp by
   the shop PC (`customer_otp_requests`), so no Blaze/SMS setup.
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
5. **No Cloud Storage / Blaze plan needed** (2026-12-19): prescription
   uploads use the Firestore chunked relay in the rules from step 4.
   Do not enable Storage for prescriptions. (`storage.rules.example`
   is legacy-only, for orders placed by older app builds.)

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
  model/AuthValidation.kt          PK mobile/password/OTP validation (unit-tested)
  model/WhatsAppOtp.kt             WhatsApp OTP contract: attempt hash, claims, cooldown (unit-tested)
  data/AuthRepository.kt           accounts + WhatsApp OTP requests (no Phone Auth/SMS)
  data/CityPharmacyRepository.kt   anon auth, catalogue, Storage upload, order submit, status
  data/PrescriptionFiles.kt        type/size/count validation + file-name sanitising
  ui/AppViewModel.kt               account/OTP state machine + cart/checkout + prescription uploads
  ui/AuthScreens.kt                register / login / WhatsApp code / reset screens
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
- Delivery fee/free-delivery/minimum come only from the published
  `profile` settings — no hardcoded defaults in the app. Unpublished
  fee = "confirmed by the pharmacy" (never claimed FREE/Rs 0), absent
  minimum/free-above = none; a published 0 fee is FREE.
- Order stage changes (Received/Accepted/Packed/Dispatched/
  Delivered/Collected) post a **listener-driven local notification**
  plus the in-app tracking banner/timeline. There is **no FCM**: a
  change is notified while the app/listener is alive, or on next app
  open when the listener sees a stage newer than the one persisted on
  the phone. The live `invoice_total`/`discount_amount`/
  `delivery_fee` override the order total, **View Invoice** shows the
  `invoice_items` snapshot, and **Mark as Received**
  (Dispatched/Delivered/Collected) writes `customer_received_at` —
  which needs the matching one-field update rule deployed (see
  `firestore.rules.example`).
- Order history is local to the phone (orders placed from this device);
  live status comes from `customer_order_status/<key>` per order.
- Desktop side must publish the catalogue chunks and write status docs
  (including `uid`) for the app to show data.

## Phase 3-5 (2026-12-18, local-first)

- **Cart persistence**: cart + delivery/pickup choice survive restart
  (SharedPreferences). Restored lines use today's published price and
  availability; vanished/unavailable lines drop.
- **Delivery honesty**: free-delivery progress bar, published fee /
  free-above / minimum-order display. Unpublished values are labelled
  as confirmed by the pharmacy, never invented. Minimum order blocks
  delivery checkout (pickup exempt).
- **Saved addresses** (local): label/address/area, default, edit/delete,
  plus an **OpenStreetMap pin picker** in a WebView (tiles from
  tile.openstreetmap.org with attribution; no Google Maps API key is
  bundled). Drag under the centre pin, zoom +/-, "Use my location"
  (permission asked on tap), or type latitude/longitude manually.
  Checkout sends `customer.address_label/latitude/longitude` (also
  top-level), `order_note`, and `coupon_code`.
- **Coupon**: codes are not published to the app, so there is no
  preview discount. The entered code travels with the order; any
  discount returns on the status doc (`coupon_code` /
  `coupon_discount`) and is shown in My Orders / tracking.
- **Prescription tab**: Upload -> Notification -> Delivery steps,
  Gallery/Camera/PDF tiles reusing the checkout upload flow
  (attachments carry into checkout), guide checklist, saved
  prescription references (local), Talk to Pharmacist (WhatsApp/call
  from the published number; `pharmacist_hours` when published, else
  shop hours labelled as such). A **free deal narcotic** goes through
  the same Rx gate as a paid one, with a warning in cart/checkout.
- **Feedback/Complaint**: radio + name/phone/message; SUBMIT opens
  WhatsApp with the text prefilled (no fake server submit), plus a
  WHATSAPP button. **Our Shop**: address/hours/phone/licence, map link
  (published pin or address search), pharmacist card.
- **My Orders**: locally stored placed orders + live status docs,
  pull-to-refresh, reorder at today's prices (skipped items named),
  refill reminder (7/14/30 days; local inexact alarm notification +
  in-app due list, re-armed after reboot), and a once-per-order
  Google review prompt after Delivered/Collected — only when the
  profile publishes `google_review_url` (https), otherwise hidden.
  Logout clears local order history/reminders/refs.
- Pure logic lives in `model/Phase345.kt` with `Phase345Test.kt`;
  screens in `ui/Phase345Screens.kt`; alarms in `data/RefillReminders.kt`.

## Backup & device transfer (privacy)

The app backs up **nothing** — not to Google cloud backup, not in
device-to-device transfer, on any Android version
(`res/xml/backup_rules.xml` for Android 11 and lower,
`res/xml/data_extraction_rules.xml` cloud-backup + device-transfer
for Android 12+; keep the two files in step).

Why: everything stored on the phone is either sensitive or trivial
to re-create. The `city_pharmacy` preferences hold saved addresses,
cart, placed-order history, refill reminders, doctor/patient names
and prescription references; Firebase Auth keeps its session in its
own preference files and Firestore its cache in a database;
prescription camera captures live in `files/prescription_captures/`.
The catalogue and the account live on the server. So a new or
restored phone starts fresh and the customer simply logs in again —
no session, address, order history or prescription photo ever
leaves the device through backup or transfer.
