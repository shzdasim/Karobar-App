package com.citypharmacy.customer.data

import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SellOption
import com.citypharmacy.customer.model.ShopProfile
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import kotlinx.coroutines.tasks.await
import java.util.UUID

/**
 * All Firebase access for the customer app. Anonymous auth only — the
 * customer never creates an account; the anonymous uid scopes their
 * orders in Firestore rules.
 */
class CityPharmacyRepository(
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance(),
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
        val profileMap = (root["profile"] as? Map<String, Any?>) ?: emptyMap()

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
            profile = parseProfile(profileMap),
            products = products,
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
        idempotencyKey: String = UUID.randomUUID().toString(),
    ): String {
        val uid = ensureSignedIn()
        val payload = mapOf(
            "idempotency_key" to idempotencyKey,
            "customer" to mapOf(
                "name" to customer.name.trim(),
                "phone" to customer.phone.trim(),
                "address" to customer.address.trim(),
                "area" to customer.area.trim(),
            ),
            "fulfilment" to fulfilment.wire,
            "payment_method" to fulfilment.paymentMethod,
            "lines" to lines.map { line ->
                mapOf(
                    "product_id" to line.product.id,
                    "sell_kind" to line.option.kind,
                    "qty" to line.qty,
                )
            },
            "prescription_refs" to prescriptionRefs.map { it.trim() }.filter { it.isNotEmpty() },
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
     * Live status for one order. Desktop Karobar writes
     * customer_order_status/<idempotency_key>; until it does, the order is
     * simply "pending". Caller must remove the returned registration.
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
                        onStatus(OrderStatus(idempotencyKey = idempotencyKey, status = "pending"))
                    else -> onStatus(parseStatus(idempotencyKey, snap.data ?: emptyMap()))
                }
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
            imageUrl = row["image_url"]?.toString() ?: "",
            requiresPrescription = row["requires_prescription"] == true,
        )
    }

    private fun parseProfile(map: Map<String, Any?>): ShopProfile = ShopProfile(
        name = map["name"]?.toString()?.takeIf { it.isNotBlank() } ?: "City Pharmacy",
        phone = map["phone"]?.toString() ?: "",
        address = map["address"]?.toString() ?: "",
        deliveryFee = (map["delivery_fee"] as? Number)?.toDouble(),
        freeDeliveryAbove = (map["free_delivery_above"] as? Number)?.toDouble(),
        minimumOrder = (map["minimum_order"] as? Number)?.toDouble(),
    )

    private fun parseStatus(key: String, map: Map<String, Any?>): OrderStatus = OrderStatus(
        idempotencyKey = key,
        status = map["status"]?.toString() ?: "pending",
        reference = map["reference"]?.toString() ?: "",
        message = map["message"]?.toString() ?: map["note"]?.toString() ?: "",
        confirmedTotal = (map["confirmed_total"] as? Number)?.toDouble(),
        deliveryFee = (map["delivery_fee"] as? Number)?.toDouble(),
    )

    companion object {
        const val COL_MANIFEST = "customer_catalogue_manifest"
        const val DOC_MANIFEST = "current" // desktop relay MANIFEST_DOC_ID
        const val COL_CHUNKS = "customer_catalogue_chunks"
        const val COL_ORDERS = "customer_orders"
        const val COL_STATUS = "customer_order_status"
    }
}
