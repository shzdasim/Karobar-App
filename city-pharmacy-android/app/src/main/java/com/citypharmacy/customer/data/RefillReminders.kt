package com.citypharmacy.customer.data

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.citypharmacy.customer.MainActivity
import com.citypharmacy.customer.model.RefillReminder
import com.citypharmacy.customer.model.RefillReminders

/**
 * Phase 5 refill reminders: a local inexact alarm (no exact-alarm
 * permission, no server, no FCM) that posts one notification when the
 * chosen days pass. The in-app reminder list in My Orders is the
 * source of truth — if notifications are denied the reminder still
 * shows there as due. Alarms are re-armed after reboot from the same
 * SharedPreferences the ViewModel writes.
 */
object RefillScheduler {
    const val PREFS = "city_pharmacy"
    const val KEY_REMINDERS = "refill_reminders_v1"
    private const val CHANNEL_ID = "refill_reminders"

    fun schedule(context: Context, reminder: RefillReminder) {
        if (reminder.dueAtMillis <= System.currentTimeMillis()) return
        val alarms = context.getSystemService(AlarmManager::class.java) ?: return
        runCatching {
            alarms.setAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                reminder.dueAtMillis,
                pendingIntent(context, reminder),
            )
        }
    }

    fun cancel(context: Context, reminder: RefillReminder) {
        val alarms = context.getSystemService(AlarmManager::class.java) ?: return
        runCatching { alarms.cancel(pendingIntent(context, reminder)) }
    }

    fun scheduleAll(context: Context, reminders: List<RefillReminder>) =
        reminders.forEach { schedule(context, it) }

    private fun pendingIntent(context: Context, reminder: RefillReminder): PendingIntent {
        val intent = Intent(context, RefillReceiver::class.java).apply {
            action = "com.citypharmacy.customer.REFILL_DUE"
            putExtra(RefillReceiver.EXTRA_ORDER_KEY, reminder.orderKey)
            putExtra(RefillReceiver.EXTRA_SUMMARY, reminder.summary)
        }
        return PendingIntent.getBroadcast(
            context,
            reminder.orderKey.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    // POST_NOTIFICATIONS is asked when the reminder is set; if the
    // customer declined, notify() is a no-op and My Orders still
    // shows the reminder as due.
    @SuppressLint("MissingPermission")
    fun notifyDue(context: Context, summary: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
            ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Refill reminders",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply { description = "Reminders to reorder your medicines" }
            )
        }
        val openApp = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("Time to refill?")
            .setContentText(
                "Your refill reminder for $summary is due. " +
                    "Open City Pharmacy to reorder in one tap."
            )
            .setStyle(
                NotificationCompat.BigTextStyle().bigText(
                    "Your refill reminder for $summary is due. " +
                        "Open City Pharmacy to reorder in one tap."
                )
            )
            .setContentIntent(openApp)
            .setAutoCancel(true)
            .build()
        runCatching {
            manager.notify(summary.hashCode(), notification)
        }
    }
}

class RefillReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED -> {
                // Alarms do not survive reboot; re-arm future ones.
                val raw = context
                    .getSharedPreferences(RefillScheduler.PREFS, Context.MODE_PRIVATE)
                    .getString(RefillScheduler.KEY_REMINDERS, null)
                RefillScheduler.scheduleAll(context, RefillReminders.decode(raw))
            }
            else -> RefillScheduler.notifyDue(
                context,
                intent.getStringExtra(EXTRA_SUMMARY) ?: "your medicines",
            )
        }
    }

    companion object {
        const val EXTRA_ORDER_KEY = "order_key"
        const val EXTRA_SUMMARY = "summary"
    }
}
