package com.chouaibe.sovereignagent

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class ReleaseInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val releaseNotes: String
)

sealed class UpdateState {
    data object Idle : UpdateState()
    data object Checking : UpdateState()
    data class Downloading(val versionName: String, val percent: Int) : UpdateState()
    data class ReadyToInstall(val info: ReleaseInfo, val apkFile: File) : UpdateState()
    data class UpToDate(val versionName: String) : UpdateState()
    data class Error(val message: String) : UpdateState()
}

object UpdateManager {
    private const val GITHUB_API_URL =
        "https://api.github.com/repos/chouaibe-k/sovereign-agent/contents/version.json?ref=main"
    private const val GITHUB_RAW_URL =
        "https://raw.githubusercontent.com/chouaibe-k/sovereign-agent/main/version.json"
    private const val CK_PLAY_JSON_URL =
        "https://chouaibe-k.github.io/ck-play/data/apps.json"

    private val inFlight = AtomicBoolean(false)
    private val executor = Executors.newCachedThreadPool()

    @Volatile
    var latestReadyFile: File? = null
        private set

    @Volatile
    var latestReadyInfo: ReleaseInfo? = null
        private set

    fun checkAndDownload(
        context: Context,
        autoInstall: Boolean,
        onState: (UpdateState) -> Unit
    ) {
        if (!inFlight.compareAndSet(false, true)) return

        executor.execute {
            try {
                onState(UpdateState.Checking)
                val best = fetchHighestRelease()

                if (best == null) {
                    onState(UpdateState.UpToDate(BuildConfig.VERSION_NAME))
                    return@execute
                }

                if (best.versionCode <= BuildConfig.VERSION_CODE) {
                    onState(UpdateState.UpToDate(BuildConfig.VERSION_NAME))
                    return@execute
                }

                val targetFile = getApkCacheFile(context, best.versionName)
                if (targetFile.exists() && targetFile.length() > 100_000L) {
                    latestReadyFile = targetFile
                    latestReadyInfo = best
                    onState(UpdateState.ReadyToInstall(best, targetFile))
                    if (autoInstall) {
                        triggerInstaller(context, targetFile)
                    }
                    return@execute
                }

                val mirrors = buildList {
                    if (best.apkUrl.isNotBlank()) add(best.apkUrl)
                    add("https://github.com/chouaibe-k/sovereign-agent/raw/main/releases/SovereignAgent-v${best.versionName}.apk")
                    add("https://chouaibe-k.github.io/ck-play/apks/SovereignAgent-v${best.versionName}.apk")
                }.distinct()

                val downloaded = downloadFromMirrors(context, mirrors, targetFile) { pct ->
                    onState(UpdateState.Downloading(best.versionName, pct))
                }

                if (downloaded != null) {
                    latestReadyFile = downloaded
                    latestReadyInfo = best
                    onState(UpdateState.ReadyToInstall(best, downloaded))
                    if (autoInstall) {
                        triggerInstaller(context, downloaded)
                    }
                } else {
                    onState(UpdateState.Error("Download failed"))
                }
            } catch (e: Exception) {
                onState(UpdateState.Error(e.message ?: "Update error"))
            } finally {
                inFlight.set(false)
            }
        }
    }

    fun getApkCacheFile(context: Context, versionName: String): File {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        return File(dir, "SovereignAgent-v$versionName.apk")
    }

    fun triggerInstaller(context: Context, apkFile: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(permIntent)
            return
        }

        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(installIntent)
    }

    private fun fetchHighestRelease(): ReleaseInfo? {
        val pool = Executors.newFixedThreadPool(3)
        return try {
            val tasks = listOf(
                Callable { fetchVersionJson(GITHUB_API_URL, isGitHubApi = true) },
                Callable { fetchVersionJson(GITHUB_RAW_URL, isGitHubApi = false) },
                Callable { fetchFromCkPlay(CK_PLAY_JSON_URL) }
            )
            val futures = pool.invokeAll(tasks)
            val results = futures.mapNotNull {
                try {
                    it.get()
                } catch (_: Exception) {
                    null
                }
            }
            results.maxByOrNull { it.versionCode }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun fetchVersionJson(urlStr: String, isGitHubApi: Boolean): ReleaseInfo? {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = 6000
            readTimeout = 6000
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "SovereignAgent-Android")
            if (isGitHubApi) {
                setRequestProperty("Accept", "application/vnd.github.raw+json")
            }
        }
        return try {
            if (conn.responseCode !in 200..299) return null
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val json = JSONObject(body)
            val code = json.optInt("versionCode", -1)
            val name = json.optString("versionName", "")
            if (code <= 0 || name.isBlank()) return null
            ReleaseInfo(
                versionCode = code,
                versionName = name,
                apkUrl = json.optString("apkUrl", ""),
                releaseNotes = json.optString("releaseNotes", "")
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchFromCkPlay(urlStr: String): ReleaseInfo? {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = 6000
            readTimeout = 6000
            setRequestProperty("Cache-Control", "no-cache")
            setRequestProperty("User-Agent", "SovereignAgent-Android")
        }
        return try {
            if (conn.responseCode !in 200..299) return null
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val root = JSONObject(body)
            val apps = root.optJSONArray("apps") ?: return null
            for (i in 0 until apps.length()) {
                val item = apps.optJSONObject(i) ?: continue
                if (item.optString("id") == "sovereign-agent") {
                    val code = item.optInt("versionCode", -1)
                    val ver = item.optString("version", "")
                    if (code <= 0 || ver.isBlank()) return null
                    val dl = item.optString("downloadUrl", "")
                    val resolvedUrl = when {
                        dl.startsWith("http://") || dl.startsWith("https://") -> dl
                        dl.isNotBlank() -> "https://chouaibe-k.github.io/ck-play/$dl"
                        else -> ""
                    }
                    return ReleaseInfo(
                        versionCode = code,
                        versionName = ver,
                        apkUrl = resolvedUrl,
                        releaseNotes = item.optJSONArray("whatsNew")?.optString(0) ?: ""
                    )
                }
            }
            null
        } finally {
            conn.disconnect()
        }
    }

    private fun downloadFromMirrors(
        context: Context,
        mirrors: List<String>,
        targetFile: File,
        onProgress: (Int) -> Unit
    ): File? {
        val tmpFile = File(targetFile.parentFile, "${targetFile.name}.part")
        for (mirror in mirrors) {
            try {
                if (tmpFile.exists()) tmpFile.delete()
                val conn = (URL(mirror).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = true
                    connectTimeout = 10000
                    readTimeout = 20000
                    setRequestProperty("User-Agent", "SovereignAgent-Android")
                }
                try {
                    if (conn.responseCode !in 200..299) continue
                    val total = conn.contentLengthLong
                    conn.inputStream.use { input ->
                        FileOutputStream(tmpFile).use { output ->
                            val buf = ByteArray(16 * 1024)
                            var downloaded = 0L
                            var lastPct = -1
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                output.write(buf, 0, n)
                                downloaded += n
                                if (total > 0) {
                                    val pct = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                                    if (pct != lastPct) {
                                        lastPct = pct
                                        onProgress(pct)
                                    }
                                }
                            }
                        }
                    }
                    if (tmpFile.length() > 100_000L) {
                        if (targetFile.exists()) targetFile.delete()
                        tmpFile.renameTo(targetFile)
                        // Clean older APKs from cache
                        targetFile.parentFile?.listFiles()?.forEach { f ->
                            if (f != targetFile && f.name.endsWith(".apk")) f.delete()
                        }
                        return targetFile
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                // Try next mirror
            }
        }
        return null
    }
}
