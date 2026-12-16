# City Pharmacy — Android customer app (source only)

Native Kotlin + Jetpack Compose, single module. Customers browse **all**
medicines published by desktop Karobar, order for delivery (COD) or pickup
(pay at counter), and watch live order status. A prescription reference is
asked **only** when the cart contains a controlled/narcotic medicine
(`requires_prescription: true`); every other medicine orders normally.
Stock quantity is never shown — only **Available / Not Available**.

> Status: source written 2026-12-16. **No APK has been built** (toolchain
> work is stopped on Malik's order) and nothing here is pushed. The PNGs in
> `preview/` are labelled HTML design previews, **not** app screenshots.

## How it connects (same Firebase relay idea as Booker)

Anonymous Firebase Auth (no customer accounts). Firestore contract:

| Collection | Doc | Direction | Shape |
|---|---|---|---|
| `customer_catalogue_manifest` | `manifest` | desktop → app | `{ manifest: {version, chunk_ids[] or chunk_count}, profile: {name, phone, address, delivery_fee, free_delivery_above, minimum_order} }` |
| `customer_catalogue_chunks` | chunk docs | desktop → app | `{ products: [row, …] }` |
| `customer_orders` | id = `idempotency_key` | app → desktop | `{ relay_status: "pending", uid, payload: order }` |
| `customer_order_status` | id = `idempotency_key` | desktop → app | `{ uid, status, reference, message, confirmed_total, delivery_fee }` (app reads its own) |

Catalogue row:
`{ id, name, formulation, pack_label, brand, category, sell_options: [{kind: "unit"|"pack", label, price}], availability: "available"|"not_available", image_url, requires_prescription }`

Order payload:
`{ idempotency_key, customer: {name, phone, address, area}, fulfilment: "delivery"|"pickup", payment_method: "cod"|"pay_at_pickup", lines: [{product_id, sell_kind, qty}], prescription_refs: [] }`

Idempotency: the order doc id **is** the UUID key, and the app persists the
key across a failed submit, so a retry can never duplicate the order on the
desktop. The last order key is kept on-device so status survives restarts.

Suggested security rules: `firestore.rules.example` (merge with the Booker
rules; desktop writes via Admin SDK). Note the status doc must carry `uid`
for the read-own rule.

## Firebase setup (config needed from Malik)

1. In the **same Firebase project** the desktop relay/Booker uses, enable
   **Authentication → Anonymous** sign-in.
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

## Building (when Malik re-opens toolchain work)

Requires Android Studio / JDK 17 / Android SDK 35. There is **no Gradle
wrapper** in this folder yet (adding one needs a Gradle install); open the
folder in Android Studio and let it generate the wrapper, or run
`gradle wrapper` once. Versions are pinned in `gradle/libs.versions.toml`
(AGP 8.7.3, Kotlin 2.0.21, Compose BOM 2024.12.01, Firebase BOM 33.7.0,
compileSdk/targetSdk 35, minSdk 26).

## Layout

```
app/src/main/java/com/citypharmacy/customer/
  MainActivity.kt                  Firebase init guard + Compose entry
  model/Models.kt                  contract types + order/status models
  data/CityPharmacyRepository.kt   anon auth, catalogue load, order submit, status listener
  ui/AppViewModel.kt               cart/search/checkout state, idempotency persistence
  ui/App.kt                        Products / Cart / Checkout / My order screens
  ui/Theme.kt                      deep green #064E3B / gold #B45309 (locked logo colours)
preview/                           labelled HTML design preview (not the APK)
```

## Known limits / not yet done

- Not compiled, not run on a device — syntax was sanity-checked only.
- No launcher icon yet (add City Pharmacy logo adaptive icon before release).
- Prescription is a text reference only; photo upload (Firebase Storage)
  is a later decision. Pharmacy verifies the original before supplying a
  controlled medicine.
- Delivery fee/minimum from `profile` are parsed but the final total is
  left to the pharmacy's confirmation (`confirmed_total` in status).
- One order's status is tracked on-device (the latest); no order history.
- Desktop side must publish the catalogue chunks and write status docs
  (including `uid`) for the app to show data.
