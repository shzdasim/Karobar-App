package com.citypharmacy.customer.data

import android.net.Uri
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.OrderStatusParser
import com.citypharmacy.customer.model.PrescriptionAttachment
import com.citypharmacy.customer.model.PrescriptionFileMetadata
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SellOption
import com.citypharmacy.customer.model.DealsParser
import com.citypharmacy.customer.model.MerchandisingParser
import com.citypharmacy.customer.model.ShopProfile
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.Timestamp
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Source
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageMetadata
import com.google.firebase.storage.UploadTask
import kotlinx.coroutines.tasks.await
import java.time.Instant
import java.util.UUID

/**
 * All Firebase access for the customer app. Anonymous auth only — the
 * customer never creates an account; the anonymous uid scopes their
 * orders in Firestore rules.
 */
class CityPharmacyRepository(
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance(),
    private val storage: FirebaseStorage = FirebaseStorage.getInstance(),
) {

    /** Signs in anonymously (reuses the existing anonymous user if present). */
    suspend fun ensureSignedIn(): String {
        auth.currentUser?.let { return it.uid }
        return auth.signInAnonymously().await().user?.uid
            ?: error("Anonymous sign-in returned no user")
    }

    /**
     * Loads the published catalogue: manifest doc first (profile + chunk
     * list), then every chunk doc. Chunk ids come from
     * manifest.chunk_ids when present; otherwise manifest.chunk_count
     * ("chunk-000", "chunk-001", ...) is tried, and as a last resort the whole
     * chunks collection is read.
     */
    suspend fun loadCatalogue(): Catalogue {
        ensureSignedIn()
        val manifestSnap = db.collection(COL_MANIFEST).document(DOC_MANIFEST).get().await()
        val root = manifestSnap.data ?: emptyMap()
        @Suppress("UNCHECKED_CAST")
        val manifest = (root["manifest"] as? Map<String, Any?>) ?: root
        @Suppress("UNCHECKED_CAST")
        val profileMap = (root["profile"] as? Map<String, Any?>)
            ?: (manifest["profile"] as? Map<String, Any?>)
            ?: emptyMap()

        val chunkIds = (manifest["chunk_ids"] as? List<*>)
            ?.mapNotNull { it?.toString() }
            ?.takeIf { it.isNotEmpty() }
            ?: (manifest["chunk_count"] as? Number)?.toInt()?.let { count ->
                (0 until count).map { "chunk-%03d".format(it) } // desktop chunkDocId
            }

        val chunkDocs = if (chunkIds != null) {
            chunkIds.mapNotNull { id ->
                db.collection(COL_CHUNKS).document(id).get().await().data
            }
        } else {
            db.collection(COL_CHUNKS).get().await().documents.mapNotNull { it.data }
        }

        val products = chunkDocs.flatMap { parseChunk(it) }
            .distinctBy { it.id }
            .sortedWith(compareByDescending<Product> { it.available }.thenBy { it.name.lowercase() })

        return Catalogue(
            version = manifest["version"]?.toString() ?: manifest["catalogue_version"]?.toString() ?: "",
            profile = parseProfile(profileMap, root, manifest),
            products = products,
            // Deals may be published on the profile and/or manifest.
            deals = DealsParser.parse(profileMap, manifest, root),
        )
    }

    /**
     * Creates customer_orders/<idempotency_key>. The doc id IS the
     * idempotency key, so a retry after a network drop writes the same
     * document instead of creating a duplicate order on the desktop.
     * Returns the idempotency key.
     */
    suspend fun submitOrder(
        customer: CustomerDetails,
        fulfilment: Fulfilment,
        lines: List<CartLine>,
        prescriptionRefs: List<String>,
        prescriptionFiles: List<PrescriptionFileMetadata> = emptyList(),
        idempotencyKey: String = UUID.randomUUID().toString(),
        orderNote: String = "",
        couponCode: String = "",
    ): String {
        val uid = ensureSignedIn()
        // Defence in depth (UI + storage rules already enforce this): the
        // order may only reference this customer's own uploads for THIS
        // draft, at most 5, allowed types, 10 MB each. No download URL
        // is ever written — desktop fetches by storage_path via Admin SDK.
        require(prescriptionFiles.size <= PrescriptionFileRules.MAX_FILES) {
            "At most ${PrescriptionFileRules.MAX_FILES} prescription files per order."
        }
        prescriptionFiles.forEach { file ->
            require(file.storagePath.startsWith("prescriptions/$uid/$idempotencyKey/")) {
                "Prescription file does not belong to this order draft. Please attach it again."
            }
            require(file.contentType in PrescriptionFileRules.ALLOWED_CONTENT_TYPES) {
                "Unsupported prescription file type: ${file.contentType}"
            }
            require(file.sizeBytes in 1..PrescriptionFileRules.MAX_SIZE_BYTES) {
                "Prescription file \"${file.fileName}\" must be 10 MB or smaller."
            }
        }
        val payload = mapOf(
            "idempotency_key" to idempotencyKey,
            "customer" to mapOf(
                "name" to customer.name.trim(),
                "phone" to customer.phone.trim(),
                "address" to customer.address.trim(),
                "area" to customer.area.trim(),
                // Phase 3: saved-address label + map pin (null = none).
                "address_label" to customer.addressLabel.trim(),
                "latitude" to customer.latitude,
                "longitude" to customer.longitude,
                "address_lat" to customer.latitude,
                "address_lng" to customer.longitude,
            ),
            // Same label/pin at top level for the desk order view.
            "address_label" to customer.addressLabel.trim(),
            "latitude" to customer.latitude,
            "longitude" to customer.longitude,
            "address_lat" to customer.latitude,
            "address_lng" to customer.longitude,
            "order_note" to orderNote.trim(),
            // Coupon codes are not published to the app: the code is
            // sent for the pharmacy to check at confirmation; any
            // discount returns on the order status, never previewed.
            "coupon_code" to couponCode.trim().uppercase(),
            "fulfilment" to fulfilment.wire,
            "payment_method" to fulfilment.paymentMethod,
            // Paid lines only: deal free lines / bundle discounts are
            // applied by the server at invoicing, never sent here.
            "lines" to lines.map { line ->
                mapOf(
                    "product_id" to line.product.id,
                    "sell_kind" to line.option.kind,
                    "qty" to line.qty,
                )
            },
            "prescription_refs" to prescriptionRefs.map { it.trim() }.filter { it.isNotEmpty() },
            "prescription_files" to prescriptionFiles.map { file ->
                mapOf(
                    "storage_path" to file.storagePath,
                    "file_name" to file.fileName,
                    "content_type" to file.contentType,
                    "size_bytes" to file.sizeBytes,
                    "uploaded_at" to file.uploadedAt,
                )
            },
        )
        val doc = mapOf(
            "relay_status" to "pending",
            "uid" to uid,
            "payload" to payload,
        )
        db.collection(COL_ORDERS).document(idempotencyKey).set(doc).await()
        return idempotencyKey
    }

    /**
     * Feedback/complaint relay (Phase 4): writes one pending
     * customer_feedback doc for the shop PC watcher to import to the
     * desk. Rules require a phone-verified account and phone equal to
     * the verified number; callers fall back to WhatsApp on failure.
     */
    suspend fun submitFeedback(
        category: String,
        name: String,
        phone: String,
        message: String,
    ): String {
        val uid = ensureSignedIn()
        val id = UUID.randomUUID().toString()
        val doc = mutableMapOf<String, Any?>(
            "relay_status" to "pending",
            "uid" to uid,
            "phone" to phone.trim(),
            "category" to category,
            "message" to message.trim().take(2000),
            "created_at" to Instant.now().toString(),
        )
        if (name.isNotBlank()) doc["name"] = name.trim().take(255)
        db.collection(COL_FEEDBACK).document(id).set(doc).await()
        return id
    }

    /**
     * Uploads one prescription file to
     * prescriptions/{uid}/{orderDraftId}/{fileId}-{file_name}, where
     * orderDraftId is the order's idempotency key. Progress is reported
     * as 0..100; success yields the metadata that goes into the order
     * document. No download URL is requested or returned. The caller
     * owns the returned task and may cancel() it; a cancelled upload
     * also arrives at [onFailure] (StorageException, cancelled), so the
     * caller should ignore failures for attachments it already marked
     * cancelled/removed. Retrying the same attachment overwrites the
     * same storage path.
     */
    suspend fun uploadPrescriptionFile(
        orderDraftId: String,
        attachment: PrescriptionAttachment,
        onProgress: (Int) -> Unit,
        onSuccess: (PrescriptionFileMetadata) -> Unit,
        onFailure: (Exception) -> Unit,
    ): UploadTask {
        val uid = ensureSignedIn()
        val storagePath =
            "prescriptions/$uid/$orderDraftId/${attachment.id}-${attachment.fileName}"
        val metadata = StorageMetadata.Builder()
            .setContentType(attachment.contentType)
            .setCustomMetadata("order_draft_id", orderDraftId)
            .setCustomMetadata("file_id", attachment.id)
            .build()
        val task = storage.reference.child(storagePath)
            .putFile(Uri.parse(attachment.uri), metadata)
        task.addOnProgressListener { snapshot ->
            if (snapshot.totalByteCount > 0) {
                onProgress(
                    (100L * snapshot.bytesTransferred / snapshot.totalByteCount)
                        .toInt().coerceIn(0, 100)
                )
            }
        }
        task.addOnSuccessListener { snapshot ->
            onSuccess(
                PrescriptionFileMetadata(
                    storagePath = storagePath,
                    fileName = attachment.fileName,
                    contentType = attachment.contentType,
                    sizeBytes = snapshot.metadata?.sizeBytes
                        ?.takeIf { it > 0 } ?: attachment.sizeBytes,
                    uploadedAt = Instant.now().toString(),
                )
            )
        }
        task.addOnFailureListener { error -> onFailure(error) }
        return task
    }

    /**
     * Best-effort delete of an uploaded prescription object (remove /
     * replace before the order is placed). Storage rules only allow
     * deleting under the customer's own uid.
     */
    suspend fun deletePrescriptionFile(storagePath: String) {
        ensureSignedIn()
        storage.reference.child(storagePath).delete().await()
    }

    /**
     * Live status for one order. Desktop Karobar writes
     * customer_order_status/<idempotency_key>; until it does, the order is
     * synthetic "placed" (not a desk stage, so it never triggers a
     * Received notification). Caller must remove the registration.
     */
    fun listenOrderStatus(
        idempotencyKey: String,
        onStatus: (OrderStatus) -> Unit,
        onError: (Exception) -> Unit,
    ): ListenerRegistration =
        db.collection(COL_STATUS).document(idempotencyKey)
            .addSnapshotListener { snap, error ->
                when {
                    error != null -> onError(error)
                    snap == null || !snap.exists() ->
                        onStatus(OrderStatus(idempotencyKey = idempotencyKey, status = "placed"))
                    else -> onStatus(parseStatus(idempotencyKey, snap.data ?: emptyMap()))
                }
            }

    /**
     * One-shot status fetch from the server (pull-to-refresh). The
     * live listener keeps the screen updated automatically; this is
     * the customer's manual "check now" and re-syncs after any gap.
     */
    suspend fun fetchOrderStatusOnce(idempotencyKey: String): OrderStatus {
        ensureSignedIn()
        val snap = db.collection(COL_STATUS).document(idempotencyKey)
            .get(Source.SERVER).await()
        return if (!snap.exists()) {
            OrderStatus(idempotencyKey = idempotencyKey, status = "placed")
        } else {
            parseStatus(idempotencyKey, snap.data ?: emptyMap())
        }
    }

    /**
     * Customer confirms receipt: writes ONLY customer_received_at
     * (server timestamp) onto their own status doc. Firestore rules
     * must allow exactly this one-field update for the owning uid
     * while the order is dispatched/delivered/collected — see
     * firestore.rules.example. The live listener then echoes the
     * stamped value back into the UI.
     */
    suspend fun markCustomerReceived(idempotencyKey: String) {
        ensureSignedIn()
        db.collection(COL_STATUS).document(idempotencyKey)
            .update("customer_received_at", FieldValue.serverTimestamp())
            .await()
    }

    // ---- parsing (defensive: desktop publisher owns the exact shape) ----

    private fun parseChunk(chunk: Map<String, Any?>): List<Product> {
        val rows = (chunk["products"] as? List<*>)
            ?: (chunk["rows"] as? List<*>)
            ?: (chunk["items"] as? List<*>)
            ?: emptyList<Any?>()
        return rows.mapNotNull { row ->
            @Suppress("UNCHECKED_CAST")
            (row as? Map<String, Any?>)?.let { parseProduct(it) }
        }
    }

    private fun parseProduct(row: Map<String, Any?>): Product? {
        val id = row["id"]?.toString()?.takeIf { it.isNotBlank() } ?: return null
        val name = row["name"]?.toString()?.takeIf { it.isNotBlank() } ?: return null
        val options = (row["sell_options"] as? List<*>).orEmpty().mapNotNull { raw ->
            @Suppress("UNCHECKED_CAST")
            val opt = raw as? Map<String, Any?> ?: return@mapNotNull null
            val kind = opt["kind"]?.toString() ?: return@mapNotNull null
            val price = (opt["price"] as? Number)?.toDouble() ?: return@mapNotNull null
            SellOption(
                kind = kind,
                label = opt["label"]?.toString()?.takeIf { it.isNotBlank() }
                    ?: if (kind == "pack") "Pack" else "Unit",
                price = price,
            )
        }
        return Product(
            id = id,
            name = name,
            formulation = row["formulation"]?.toString() ?: "",
            packLabel = row["pack_label"]?.toString() ?: "",
            brand = row["brand"]?.toString() ?: "",
            category = row["category"]?.toString() ?: "",
            sellOptions = options,
            available = row["availability"]?.toString() != "not_available",
            imageUrl = MerchandisingParser.cleanString(
                row["image_url"] ?: row["imageUrl"] ?: row["image"]
            )?.takeIf {
                it.startsWith("http://") || it.startsWith("https://")
            } ?: "",
            mrpPackPrice = DealsParser.numberOf(
                row["mrp_pack_price"] ?: row["mrpPackPrice"]
            )?.takeIf { it > 0 },
            mrpUnitPrice = DealsParser.numberOf(
                row["mrp_unit_price"] ?: row["mrpUnitPrice"]
            )?.takeIf { it > 0 },
            packUnits = DealsParser.numberOf(
                row["pack_units"] ?: row["packUnits"] ?: row["units_per_pack"]
            )?.toInt()?.takeIf { it > 0 },
            requiresPrescription = row["requires_prescription"] == true,
        )
    }

    private fun parseProfile(
        map: Map<String, Any?>,
        root: Map<String, Any?> = emptyMap(),
        manifest: Map<String, Any?> = emptyMap(),
    ): ShopProfile {
        // Published profile (desktop customerAppPublisher.shopProfile):
        // name/tagline/phone/whatsapp_phone/address/license_number/
        // hours{open_time,close_time}/open_now/ordering_enabled/
        // pickup_enabled/delivery_enabled/delivery_fee/
        // free_delivery_above/min_order/delivery_areas_note/
        // payment_methods + Phase 1 merchandising (tolerant parse).
        @Suppress("UNCHECKED_CAST")
        val hours = (map["hours"] as? Map<String, Any?>) ?: emptyMap()
        fun str(vararg keys: String): String =
            keys.firstNotNullOfOrNull { MerchandisingParser.cleanString(map[it]) } ?: ""
        return ShopProfile(
            name = str("name").ifBlank { "City Pharmacy" },
            tagline = str("tagline"),
            phone = str("phone", "phone_number"),
            whatsappPhone = str("whatsapp_phone", "whatsapp"),
            address = str("address"),
            licenseNumber = str("license_number", "licence_number"),
            openTime = MerchandisingParser.cleanString(
                hours["open_time"] ?: map["open_time"] ?: map["shop_open_time"]
            ) ?: "",
            closeTime = MerchandisingParser.cleanString(
                hours["close_time"] ?: map["close_time"] ?: map["shop_close_time"]
            ) ?: "",
            openNow = map["open_now"] as? Boolean,
            // Published settings values only — no hardcoded fee/minimum/
            // free-above defaults anywhere in the app. Absent or invalid
            // stays null ("confirmed by the pharmacy" / no minimum /
            // no free-delivery threshold); a published 0 fee is a real
            // FREE delivery, a 0 threshold/minimum means none.
            deliveryFee = DealsParser.numberOf(map["delivery_fee"])
                ?.takeIf { it >= 0 },
            freeDeliveryAbove = DealsParser.numberOf(map["free_delivery_above"])
                ?.takeIf { it > 0 },
            minimumOrder = DealsParser.numberOf(
                map["minimum_order"] ?: map["min_order"]
            )?.takeIf { it > 0 },
            deliveryAreasNote = str("delivery_areas_note", "delivery_areas"),
            pickupEnabled = map["pickup_enabled"] as? Boolean ?: true,
            deliveryEnabled = map["delivery_enabled"] as? Boolean ?: true,
            orderingEnabled = map["ordering_enabled"] as? Boolean ?: true,
            pharmacistHours = pharmacistHoursOf(map),
            googleReviewUrl = str(
                "google_review_url", "googleReviewUrl", "review_url",
            ).takeIf { it.startsWith("https://") } ?: "",
            latitude = DealsParser.numberOf(map["latitude"] ?: map["shop_latitude"])
                ?.takeIf { it in -90.0..90.0 },
            longitude = DealsParser.numberOf(map["longitude"] ?: map["shop_longitude"])
                ?.takeIf { it in -180.0..180.0 },
            merchandising = MerchandisingParser.parse(map, manifest, root),
        )
    }

    /** pharmacist_hours may be a plain string or {label|open_time,close_time}. */
    private fun pharmacistHoursOf(map: Map<String, Any?>): String {
        MerchandisingParser.cleanString(map["pharmacist_hours"])?.let { return it }
        @Suppress("UNCHECKED_CAST")
        val hours = map["pharmacist_hours"] as? Map<String, Any?> ?: return ""
        MerchandisingParser.cleanString(hours["label"] ?: hours["hours"])
            ?.let { return it }
        val open = MerchandisingParser.cleanString(hours["open_time"]) ?: ""
        val close = MerchandisingParser.cleanString(hours["close_time"]) ?: ""
        return if (open.isNotBlank() && close.isNotBlank()) "$open – $close" else ""
    }

    private fun parseStatus(key: String, map: Map<String, Any?>): OrderStatus {
        // Firestore Timestamps (customer_received_at) become ISO strings
        // for the pure parser; everything else passes through untouched.
        val normalised = if (map.values.any { it is Timestamp }) {
            map.mapValues { (_, value) ->
                if (value is Timestamp) value.toDate().toInstant().toString()
                else value
            }
        } else {
            map
        }
        return OrderStatusParser.parse(key, normalised)
    }

    companion object {
        const val COL_MANIFEST = "customer_catalogue_manifest"
        const val DOC_MANIFEST = "current" // desktop relay MANIFEST_DOC_ID
        const val COL_CHUNKS = "customer_catalogue_chunks"
        const val COL_ORDERS = "customer_orders"
        const val COL_STATUS = "customer_order_status"
        const val COL_FEEDBACK = "customer_feedback"
    }
}
