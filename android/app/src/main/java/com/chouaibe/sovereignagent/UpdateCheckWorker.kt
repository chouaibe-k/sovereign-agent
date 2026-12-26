package com.chouaibe.sovereignagent

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class UpdateCheckWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : Worker(appContext, workerParams) {

    override fun doWork(): Result {
        val latch = CountDownLatch(1)
        UpdateManager.checkAndDownload(applicationContext, autoInstall = false) { state ->
            if (state is UpdateState.ReadyToInstall ||
                state is UpdateState.UpToDate ||
                state is UpdateState.Error
            ) {
                latch.countDown()
            }
        }
        latch.await(90, TimeUnit.SECONDS)
        return Result.success()
    }
}
