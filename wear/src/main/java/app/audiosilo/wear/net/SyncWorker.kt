// Background sync (W4 decision 9), the twin of the Apple Watch's background upload and refresh
// task: WorkManager runs this worker, unique work `sync`, on any network (the send itself is the
// connectivity test), expedited when a span closes with events unsent or the app goes to the
// background with events unsent, plus a 15 minute periodic backstop (`sync-periodic`) while events
// wait, cancelled once nothing does. An expedited run carries its ask's id (`ExpediteGate`), the
// backstop's none. Each run flushes the app's own outbox, so every attempt builds its body then,
// with a fresh `sent_at` (the phone's rule); it picks its own address, running the tokenless
// `server_id` probe first, so the home address is allowed here too.
package app.audiosilo.wear.net

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import androidx.core.app.NotificationCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import app.audiosilo.wear.AppModel
import app.audiosilo.wear.AudioSiloApp
import app.audiosilo.wear.R
import app.audiosilo.wear.core.ExpediteGate
import app.audiosilo.wear.core.SyncSchedule
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.withContext

class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val model = withContext(Dispatchers.Main) { AppModel.get(applicationContext) }
    // Null for the backstop's run (no expedite, fe#411), and for an expedited run an older build
    // enqueued. Such a run lets go of an ask whose run will never start.
    val ask = inputData.getString(KEY_ASK)
    if (ask == null) releaseLostAsk(model)
    val outcome =
      try {
        withContext(Dispatchers.Main) { model.syncInBackground(ask) }
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) {
        // A run that throws fails, and so does every run appended after it (APPEND_OR_REPLACE),
        // even one appended before WorkManager records this failure: the model replaces the chain
        // rather than append to it (fe#285, fe#414).
        withContext(Dispatchers.Main) { model.syncRunFailed(ask, inputData.getInt(KEY_REPLACED, 0)) }
        throw e
      }
    return when (outcome) {
      SyncSchedule.Outcome.DONE -> Result.success()
      SyncSchedule.Outcome.RETRY -> Result.retry()
    }
  }

  /**
   * Only the waiting ask's own run opens the gate (fe#411), so an ask whose run will never start
   * (its enqueue dropped, or a run before it that failed with no word to the gate) would hold every
   * expedite back. When WorkManager holds no `sync` run still to finish, that ask is let go
   * (`ExpediteGate.lost`): at worst an enqueue still on its way gets a second run after it.
   */
  private suspend fun releaseLostAsk(model: AppModel) {
    val seen = withContext(Dispatchers.Main) { model.waitingSyncAsk() } ?: return
    val chain =
      try {
        WorkManager.getInstance(applicationContext).getWorkInfosForUniqueWork(SyncSchedule.UNIQUE_WORK).await()
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        // WorkManager's database could not be read (a full volume): the next backstop run looks again.
        return
      }
    if (chain.all { it.state.isFinished }) withContext(Dispatchers.Main) { model.syncAskLost(seen) }
  }

  /** Expedited work before Android 12 runs as a foreground service: a quiet notification for it. */
  override suspend fun getForegroundInfo(): ForegroundInfo {
    val nm = applicationContext.getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(
      NotificationChannel(CHANNEL, applicationContext.getString(R.string.sync_channel), NotificationManager.IMPORTANCE_MIN)
    )
    val n =
      NotificationCompat.Builder(applicationContext, CHANNEL)
        .setSmallIcon(android.R.drawable.stat_notify_sync)
        .setContentTitle(applicationContext.getString(R.string.syncing))
        .setOngoing(true)
        .build()
    return ForegroundInfo(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
  }

  companion object {
    private const val CHANNEL = "sync"
    private const val NOTIFICATION_ID = 0x5c

    /** An expedited run's input: its ask's id (`ExpediteGate`), and how many replacements in a row it ends. */
    private const val KEY_ASK = "ask"
    private const val KEY_REPLACED = "replaced"

    private val connected = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /**
     * Send what waits from the background now, the run of the ask `ask` (`ExpediteGate`, once per
     * run: a run still waiting to start sends everything when it does). After any run already going
     * (`APPEND_OR_REPLACE`: KEEP dropped this while a run was past its last look at the outbox,
     * fe#285), or, `how` REPLACE, as a new chain in place of one a run failed (fe#414). `replaced`:
     * how many replacements in a row this one is.
     */
    fun expedite(context: Context, ask: String, how: ExpediteGate.Enqueue, replaced: Int) {
      submit(context, SyncSchedule.UNIQUE_WORK) { wm ->
        // Enqueue can commit before scheduling fails. A retry must append a new work ID.
        val request =
          OneTimeWorkRequestBuilder<SyncWorker>()
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setConstraints(connected)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .setInputData(workDataOf(KEY_ASK to ask, KEY_REPLACED to replaced))
            .build()
        val policy =
          when (how) {
            ExpediteGate.Enqueue.APPEND -> ExistingWorkPolicy.APPEND_OR_REPLACE
            ExpediteGate.Enqueue.REPLACE -> ExistingWorkPolicy.REPLACE
          }
        wm.enqueueUniqueWork(SyncSchedule.UNIQUE_WORK, policy, request)
      }
    }

    /** The 15 minute backstop while events wait (on), or not (off). */
    fun backstop(context: Context, on: Boolean) {
      if (!on) {
        cancel(context, SyncSchedule.PERIODIC_WORK)
        return
      }
      submit(context, SyncSchedule.PERIODIC_WORK) { wm ->
        val request =
          PeriodicWorkRequestBuilder<SyncWorker>(SyncSchedule.PERIODIC_MINUTES, TimeUnit.MINUTES).setConstraints(connected).build()
        wm.enqueueUniquePeriodicWork(SyncSchedule.PERIODIC_WORK, ExistingPeriodicWorkPolicy.KEEP, request)
      }
    }

    /** Signed out: nothing of the account is sent any more. */
    fun cancelAll(context: Context) {
      cancel(context, SyncSchedule.UNIQUE_WORK)
      cancel(context, SyncSchedule.PERIODIC_WORK)
    }

    private fun cancel(context: Context, name: String) = submit(context, name, cancel = true) { it.cancelUniqueWork(name) }

    /** One of each waits at most (a full disk holds them, and every new ask covers the last). */
    private fun submit(context: Context, name: String, cancel: Boolean = false, request: (WorkManager) -> Operation) =
      AudioSiloApp.submitWork(context, name, cancel, newest = true, failed = { AppModel.get(context).askSyncAgain() }, request = request)
  }
}
