package com.citypharmacy.customer.data

import android.content.Context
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
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Source
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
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
    // Application context, for reading/compressing prescription files.
    // No Firebase Storage anywhere: prescription bytes go through the
    // Firestore chunked relay (Storage needs a Blaze plan/bucket).
    private val context: Context? = null,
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
    suspend fun loadCatalogue(fromServer: Boolean = false): Catalogue {
        ensureSignedIn()
        // Pull-to-refresh passes fromServer = true: Firestore's
        // default get() may answer from its on-device cache, which
        // would make a pull show the same stale catalogue (the exact
        // "must close and restart" complaint). Source.SERVER forces
        // a live read of the manifest and every chunk; the fresh
        // documents also update the cache for the next cold start.
        val source = if (fromServer) Source.SERVER else Source.DEFAULT
        val manifestSnap = db.collection(COL_MANIFEST).document(DOC_MANIFEST)
            .get(source).await()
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
                db.collection(COL_CHUNKS).document(id).get(source).await().data
            }
        } else {
            db.collection(COL_CHUNKS).get(source).await().documents
                .mapNotNull { it.data }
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
        prescriptionDoctorName: String = "",
        prescriptionPatientName: String = "",
        prescriptionFiles: List<PrescriptionFileMetadata> = emptyList(),
        idempotencyKey: String = UUID.randomUUID().toString(),
        orderNote: String = "",
        couponCode: String = "",
    ): String {
        val uid = ensureSignedIn()
        // Defence in depth (UI + firestore.rules already enforce this):
        // the order may only reference this customer's own relay uploads
        // for THIS draft, at most 5, allowed types, 3 MB each after
        // compression. No download URL is ever written — desktop
        // reassembles the chunks and verifies sha256 via Admin SDK.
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
            require(file.sizeBytes in 1..PrescriptionFileRules.MAX_RELAY_BYTES) {
                "Prescription file \"${file.fileName}\" must be 3 MB or smaller after compression."
            }
            require(file.relay == "firestore" && file.uploadId.isNotBlank() &&
                file.sha256.matches(Regex("^[0-9a-f]{64}$")) &&
                file.chunkCount == PrescriptionFileRules.chunkCount(file.sizeBytes)) {
                "Prescription file \"${file.fileName}\" upload is incomplete. Please attach it again."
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
            // Doctor + patient names (Malik 2026-12-21) replace the
            // single prescription-reference field. Typed names never
            // lift the narcotic hold — pharmacist view + accept does.
            // prescription_refs stays as an empty legacy key so older
            // desktop builds parse the payload unchanged.
            "prescription_doctor_name" to prescriptionDoctorName.trim(),
            "prescription_patient_name" to prescriptionPatientName.trim(),
            "prescription_refs" to emptyList<String>(),
            "prescription_files" to prescriptionFiles.map { file ->
                mapOf(
                    "storage_path" to file.storagePath,
                    "file_name" to file.fileName,
                    "content_type" to file.contentType,
                    "size_bytes" to file.sizeBytes,
                    "uploaded_at" to file.uploadedAt,
                    "relay" to file.relay,
                    "upload_id" to file.uploadId,
                    "sha256" to file.sha256,
                    "chunk_count" to file.chunkCount,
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

    /** Re-upload after rejection: metadata doc the shop watcher drains
     * into the SAME order (bytes already in the chunk relay). */
    suspend fun submitPrescriptionReupload(
        idempotencyKey: String,
        prescriptionFiles: List<PrescriptionFileMetadata>,
    ): String {
        val uid = ensureSignedIn()
        val id = UUID.randomUUID().toString()
        val doc = mapOf(
            "relay_status" to "pending",
            "uid" to uid,
            "idempotency_key" to idempotencyKey,
            "prescription_files" to prescriptionFiles.map { file ->
                mapOf(
                    "storage_path" to file.storagePath,
                    "file_name" to file.fileName,
                    "content_type" to file.contentType,
                    "size_bytes" to file.sizeBytes,
                    "uploaded_at" to file.uploadedAt,
                    "relay" to file.relay,
                    "upload_id" to file.uploadId,
                    "sha256" to file.sha256,
                    "chunk_count" to file.chunkCount,
                )
            },
            "created_at" to Instant.now().toString(),
        )
        db.collection(COL_PRESCRIPTION_REUPLOADS).document(id).set(doc).await()
        return id
    }

    /**
     * Uploads one prescription file through the Firestore chunked
     * relay (no Firebase Storage / Blaze plan needed):
     *
     *   customer_prescription_uploads/{uploadId}            manifest
     *   customer_prescription_uploads/{uploadId}/chunks/{i} base64
     *
     * uploadId is the attachment id, so retrying the same attachment
     * overwrites the same docs. The photo is compressed on-device
     * first (see [preparePrescriptionBytes]); PDFs go as-is up to
     * 3 MB. Progress is reported as 0..100; success yields the
     * metadata that goes into the order document (logical
     * storage_path prescriptions/{uid}/{orderDraftId}/{uploadId}-…,
     * plus relay/upload_id/sha256/chunk_count). No download URL is
     * requested or returned. Failures arrive at [onFailure] as
     * [PrescriptionUploadException] with a specific customer message
     * (too large / unreadable / rules not set up / no connection /
     * quota) — never a generic "check your internet" for a
     * configuration problem. Cancelling the calling coroutine (or
     * the returned handle) stops between chunks and best-effort
     * deletes the partial upload.
     */
    suspend fun uploadPrescriptionFile(
        orderDraftId: String,
        attachment: PrescriptionAttachment,
        onProgress: (Int) -> Unit,
        onSuccess: (PrescriptionFileMetadata) -> Unit,
        onFailure: (Exception) -> Unit,
    ): PrescriptionUploadHandle {
        val handle = PrescriptionUploadHandle()
        try {
            val uid = ensureSignedIn()
            val appContext = context ?: throw PrescriptionUploadException(
                "Prescription upload is not available in this build. " +
                    "Please update the app, or send the prescription on WhatsApp."
            )
            onProgress(2)
            val prepared = withContext(Dispatchers.IO) {
                preparePrescriptionBytes(
                    appContext, Uri.parse(attachment.uri),
                    attachment.fileName, attachment.contentType,
                )
            }
            val bytes = prepared.bytes
            val chunks = PrescriptionFileRules.base64Chunks(bytes)
            val sha256 = PrescriptionFileRules.sha256Hex(bytes)
            val uploadId = attachment.id
            val now = Instant.now()
            val manifest = mapOf(
                "uid" to uid,
                "order_draft_id" to orderDraftId,
                "file_name" to prepared.fileName,
                "content_type" to prepared.contentType,
                "size_bytes" to bytes.size.toLong(),
                "sha256" to sha256,
                "chunk_count" to chunks.size.toLong(),
                "chunk_raw_bytes" to PrescriptionFileRules.CHUNK_RAW_BYTES.toLong(),
                "status" to "uploading",
                "created_at" to now.toString(),
                "completed_at" to null,
                // Optional Firestore TTL policy target; the desktop
                // also sweeps stale uploads itself after 7 days.
                "expires_at" to Timestamp(java.util.Date.from(now.plusSeconds(7L * 24 * 3600))),
            )
            val manifestRef = db.collection(COL_PRESCRIPTION_UPLOADS)
                .document(uploadId)
            manifestRef.set(manifest).await()
            onProgress(10)
            chunks.forEachIndexed { index, data ->
                if (handle.cancelled) throw CancellationException("Upload cancelled")
                manifestRef.collection("chunks").document(index.toString())
                    .set(
                        mapOf(
                            "uid" to uid,
                            "index" to index.toLong(),
                            "data" to data,
                            "created_at" to Instant.now().toString(),
                        )
                    ).await()
                onProgress(10 + (80 * (index + 1) / chunks.size))
            }
            if (handle.cancelled) throw CancellationException("Upload cancelled")
            manifestRef.update(
                mapOf(
                    "status" to "complete",
                    "completed_at" to Instant.now().toString(),
                )
            ).await()
            onProgress(100)
            onSuccess(
                PrescriptionFileMetadata(
                    storagePath = "prescriptions/$uid/$orderDraftId/" +
                        "$uploadId-${prepared.fileName}",
                    fileName = prepared.fileName,
                    contentType = prepared.contentType,
                    sizeBytes = bytes.size.toLong(),
                    uploadedAt = Instant.now().toString(),
                    relay = "firestore",
                    uploadId = uploadId,
                    sha256 = sha256,
                    chunkCount = chunks.size,
                )
            )
        } catch (e: CancellationException) {
            // Partial upload: remove the cloud copy best-effort, then
            // let cancellation propagate (UI already shows CANCELLED).
            withContext(NonCancellable) {
                runCatching { deletePrescriptionUpload(attachment.id) }
            }
            throw e
        } catch (e: PrescriptionUploadException) {
            onFailure(e)
        } catch (e: Exception) {
            onFailure(prescriptionUploadError(e))
        }
        return handle
    }

    /** Maps a Firestore failure to a specific, honest customer message. */
    private fun prescriptionUploadError(e: Exception): PrescriptionUploadException {
        val code = (e as? FirebaseFirestoreException)?.code
        val message = when (code) {
            FirebaseFirestoreException.Code.PERMISSION_DENIED ->
                "The pharmacy's prescription upload is not switched on yet " +
                    "(upload permission refused). Please tell the pharmacy, " +
                    "or send the prescription photo on WhatsApp instead."
            FirebaseFirestoreException.Code.UNAUTHENTICATED ->
                "Your login session expired, so the prescription could not " +
                    "upload. Please log in again and tap Retry."
            FirebaseFirestoreException.Code.UNAVAILABLE,
            FirebaseFirestoreException.Code.DEADLINE_EXCEEDED ->
                "No connection to the pharmacy server. Check your internet " +
                    "and tap Retry — the photo stays attached."
            FirebaseFirestoreException.Code.RESOURCE_EXHAUSTED ->
                "The pharmacy's upload service is over its daily limit. " +
                    "Please try again later, or send the prescription on WhatsApp."
            FirebaseFirestoreException.Code.INVALID_ARGUMENT ->
                "The prescription file was refused as invalid. Please attach " +
                    "a clear JPG/PNG/WebP photo or a PDF under 3 MB."
            else ->
                "Prescription upload failed" +
                    (code?.let { " ($it)" } ?: "") +
                    ". Tap Retry, or send the prescription on WhatsApp."
        }
        return PrescriptionUploadException(message, e)
    }

    /**
     * Best-effort delete of a relay upload (remove / replace / cancel
     * before the order is placed): manifest + every chunk doc.
     * firestore.rules only allow deleting the customer's own upload.
     */
    suspend fun deletePrescriptionUpload(uploadId: String) {
        ensureSignedIn()
        val manifestRef = db.collection(COL_PRESCRIPTION_UPLOADS)
            .document(uploadId)
        val batch = db.batch()
        for (index in 0 until PrescriptionFileRules.MAX_CHUNKS) {
            batch.delete(manifestRef.collection("chunks").document(index.toString()))
        }
        batch.delete(manifestRef)
        batch.commit().await()
    }

    /**
     * Legacy entry point (the UI passes the metadata storage_path):
     * the uploadId is the first segment of the file name in
     * prescriptions/{uid}/{draft}/{uploadId}-{file_name}. Deletes the
     * relay docs; a legacy Storage object (older app build) has no
     * relay docs, so this is a harmless no-op for it.
     */
    suspend fun deletePrescriptionFile(storagePath: String) {
        val fileSegment = storagePath.substringAfterLast('/')
        // uploadId is a UUID (contains hyphens): take the 36-char
        // UUID prefix, not the text before the first '-'.
        val uploadId = Regex("^([0-9a-fA-F-]{36})-")
            .find(fileSegment)?.groupValues?.get(1) ?: return
        deletePrescriptionUpload(uploadId)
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
        const val COL_PRESCRIPTION_UPLOADS = "customer_prescription_uploads"
        const val COL_PRESCRIPTION_REUPLOADS = "customer_prescription_reuploads"
    }
}
