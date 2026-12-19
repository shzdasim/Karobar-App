package com.citypharmacy.customer.data

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.citypharmacy.customer.MainActivity
import com.citypharmacy.customer.model.OrderNotificationDecision
import com.citypharmacy.customer.model.OrderStatus

/**
 * Listener-driven local notifications for order stage changes
 * (Received/Accepted/Packed/Dispatched/Delivered/Collected).
 *
 * There is no FCM in this app, so this can only fire while the app
 * process and its Firestore status listeners are alive, or on the next
 * app open when a listener observes a stage newer than the one
 * persisted on this phone (see OrderNotifications.decide). If the
 * customer denied POST_NOTIFICATIONS, notify() is a no-op and the
 * in-app tracking banner/timeline still shows the change.
 */
object OrderNotifier {
    private const val CHANNEL_ID = "order_updates"

    @SuppressLint("MissingPermission")
    fun notifyStatusChange(
        context: Context,
        status: OrderStatus,
        decision: OrderNotificationDecision,
    ) {
        if (!decision.shouldNotify) return
        val manager = context.getSystemService(NotificationManager::class.java)
            ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Order updates",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = "Received, packed, dispatched and delivered updates"
                }
            )
        }
        val openApp = PendingIntent.getActivity(
            context,
            status.idempotencyKey.hashCode(),
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(decision.title.ifBlank { "Order update" })
            .setContentText(decision.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(decision.body))
            .setContentIntent(openApp)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        // One notification slot per order: a newer stage replaces the
        // older one instead of stacking stale stages in the shade.
        runCatching {
            manager.notify(status.idempotencyKey.hashCode(), notification)
        }
    }
}
