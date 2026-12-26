package com.chouaibe.sovereignagent

import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Optional real-time two-way sync bridge between the standalone Android agent
 * and the Windows PC SovereignAgent server.
 *
 * - Never blocks standalone usage when PC is offline or not configured.
 * - Whenever PC is reachable (LAN or Tailscale), instantaneously mirrors
 *   rules, memory, config/API keys, and sessions in BOTH directions.
 */
class PcSyncBridge(
    private val store: PhoneStore,
    private val localBroadcast: (String, JSONObject) -> Unit,
    private val onStatusChanged: (connected: Boolean, label: String) -> Unit
) {
    private val clientId = "android-standalone-${UUID.randomUUID().toString().take(8)}"
    private val pushPool = Executors.newSingleThreadExecutor()
    private val running = AtomicBoolean(false)

    @Volatile
    private var pcBaseUrl: String = ""

    @Volatile
    private var pcPin: String = ""

    @Volatile
    private var sseThread: Thread? = null

    @Volatile
    private var activeConn: HttpURLConnection? = null

    @Volatile
    var isConnectedToPc: Boolean = false
        private set

    fun configure(url: String, pin: String = "") {
        val clean = LanScanner.normalizeUrl(url)
        stop()
        pcBaseUrl = clean
        pcPin = pin.trim()
        if (clean.isNotEmpty()) {
            start()
        } else {
            onStatusChanged(false, "Standalone (Phone)")
        }
    }

    fun start() {
        val target = pcBaseUrl
        if (target.isBlank()) return
        if (!running.compareAndSet(false, true)) return

        sseThread = Thread {
            while (running.get()) {
                try {
                    // 1. Initial two-way snapshot reconciliation
                    reconcileWithPc(target)

                    // 2. Subscribe to live PC SSE stream
                    val conn = (URL("$target/api/sync/events?clientId=$clientId").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 6000
                        readTimeout = 45000
                        setRequestProperty("Accept", "text/event-stream")
                        if (pcPin.isNotEmpty()) setRequestProperty("X-Agent-Pin", pcPin)
                    }
                    activeConn = conn
                    if (conn.responseCode in 200..299) {
                        isConnectedToPc = true
                        onStatusChanged(true, "Synced ↔ ${target.removePrefix("http://").removePrefix("https://")}")
                        readSseLoop(conn)
                    }
                    conn.disconnect()
                } catch (_: Exception) {
                } finally {
                    activeConn = null
                    if (isConnectedToPc) {
                        isConnectedToPc = false
                        onStatusChanged(false, "Standalone (PC offline)")
                    }
                }
                if (running.get()) {
                    try {
                        Thread.sleep(4000)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
        }.apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        running.set(false)
        try {
            activeConn?.disconnect()
        } catch (_: Exception) {
        }
        sseThread?.interrupt()
        sseThread = null
        isConnectedToPc = false
    }

    private fun readSseLoop(conn: HttpURLConnection) {
        BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
            var eventName = "message"
            val dataSb = StringBuilder()
            while (running.get()) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) {
                    if (dataSb.isNotEmpty()) {
                        handleIncomingPcEvent(eventName, dataSb.toString())
                        dataSb.setLength(0)
                    }
                    eventName = "message"
                } else if (line.startsWith("event:")) {
                    eventName = line.removePrefix("event:").trim()
                } else if (line.startsWith("data:")) {
                    dataSb.append(line.removePrefix("data:").trim())
                }
            }
        }
    }

    private fun handleIncomingPcEvent(event: String, rawData: String) {
        val data = try {
            JSONObject(rawData)
        } catch (_: Exception) {
            return
        }
        when (event) {
            "config_updated" -> {
                val updated = store.saveConfig(data, preserveLocalWorkspace = true)
                localBroadcast("config_updated", updated)
            }
            "rules_updated" -> {
                val content = data.optString("content", "")
                store.saveSystemPrompt(content)
                localBroadcast("rules_updated", JSONObject().put("content", content))
            }
            "memory_updated" -> {
                val content = data.optString("content", "")
                store.saveMemory(content)
                localBroadcast("memory_updated", JSONObject().put("content", content))
            }
            "sessions_changed" -> {
                val action = data.optString("action")
                val sid = data.optString("sessionId")
                if (action == "deleted" && sid.isNotEmpty()) {
                    store.deleteSession(sid)
                    localBroadcast("sessions_changed", data)
                } else if (sid.isNotEmpty()) {
                    fetchAndStorePcSession(sid)
                }
            }
            "session_synced" -> {
                val s = data.optJSONObject("session")
                if (s != null) {
                    val saved = store.upsertSession(s)
                    localBroadcast("session_synced", JSONObject().put("sessionId", saved.optString("id")).put("session", saved))
                }
            }
            "agent_event" -> {
                // Forward live streaming events from PC to phone UI immediately
                localBroadcast("agent_event", data)
                val inner = data.optString("event")
                val sid = data.optString("sessionId")
                if ((inner == "run_complete" || inner == "run_aborted") && sid.isNotEmpty()) {
                    fetchAndStorePcSession(sid)
                }
            }
            "approval_resolved" -> {
                localBroadcast("approval_resolved", data)
            }
        }
    }

    private fun fetchAndStorePcSession(sessionId: String) {
        val target = pcBaseUrl
        if (target.isBlank()) return
        try {
            val res = httpJson("GET", "$target/api/sessions/$sessionId", null) ?: return
            val saved = store.upsertSession(res)
            localBroadcast("session_synced", JSONObject().put("sessionId", sessionId).put("session", saved))
        } catch (_: Exception) {
        }
    }

    private fun reconcileWithPc(target: String) {
        val snap = httpJson("GET", "$target/api/sync/snapshot", null) ?: return

        // Merge config providers/API keys (keep phone workspace path intact)
        snap.optJSONObject("config")?.let { pcCfg ->
            val localCfg = store.loadConfig()
            val merged = mergeConfigs(localCfg, pcCfg)
            store.saveConfig(merged, preserveLocalWorkspace = true)
            localBroadcast("config_updated", store.loadConfig())
        }

        // Sync system rules if phone still has default prompt
        snap.optString("systemPrompt", "").takeIf { it.isNotBlank() }?.let { pcPrompt ->
            if (store.loadSystemPrompt().trim() == PhoneStore.DEFAULT_SYSTEM_PROMPT.trim()) {
                store.saveSystemPrompt(pcPrompt)
                localBroadcast("rules_updated", JSONObject().put("content", pcPrompt))
            }
        }

        // Sync memory if PC has richer memory
        snap.optString("memory", "").takeIf { it.length > store.loadMemory().length }?.let { pcMem ->
            store.saveMemory(pcMem)
            localBroadcast("memory_updated", JSONObject().put("content", pcMem))
        }

        // Two-way session merge by updatedAt
        val pcSessions = mutableMapOf<String, JSONObject>()
        val pcArr = snap.optJSONArray("sessions")
        if (pcArr != null) {
            for (i in 0 until pcArr.length()) {
                val s = pcArr.optJSONObject(i) ?: continue
                val id = s.optString("id", "")
                if (id.isNotEmpty()) pcSessions[id] = s
            }
        }

        val localSessions = store.loadAllSessionsFull().associateBy { it.optString("id") }

        // Pull newer PC sessions onto phone
        for ((id, pcSess) in pcSessions) {
            val local = localSessions[id]
            val pcUpdated = pcSess.optString("updatedAt", "")
            val localUpdated = local?.optString("updatedAt", "") ?: ""
            if (local == null || pcUpdated > localUpdated) {
                store.upsertSession(pcSess)
            }
        }

        // Push newer standalone phone sessions up to PC
        for ((id, localSess) in localSessions) {
            val pc = pcSessions[id]
            val localMsgs = localSess.optJSONArray("messages")?.length() ?: 0
            if (localMsgs == 0 && pc == null) continue
            val pcUpdated = pc?.optString("updatedAt", "") ?: ""
            val localUpdated = localSess.optString("updatedAt", "")
            if (pc == null || localUpdated > pcUpdated) {
                httpJson("PUT", "$target/api/sessions/$id", localSess)
            }
        }

        localBroadcast("sessions_changed", JSONObject().put("action", "reconciled"))
    }

    private fun mergeConfigs(localCfg: JSONObject, pcCfg: JSONObject): JSONObject {
        val merged = JSONObject(localCfg.toString())
        val pcProviders = pcCfg.optJSONArray("providers")
        val localProviders = merged.optJSONArray("providers")
        if (pcProviders != null && localProviders != null) {
            val pcById = mutableMapOf<String, JSONObject>()
            for (i in 0 until pcProviders.length()) {
                val p = pcProviders.optJSONObject(i) ?: continue
                pcById[p.optString("id")] = p
            }
            for (i in 0 until localProviders.length()) {
                val lp = localProviders.optJSONObject(i) ?: continue
                val pp = pcById[lp.optString("id")] ?: continue
                // Copy API key from PC if phone doesn't have one yet
                if (lp.optString("apiKey").isBlank() && pp.optString("apiKey").isNotBlank()) {
                    lp.put("apiKey", pp.optString("apiKey"))
                }
            }
        }
        return merged
    }

    /* -------- Instant Phone -> PC Push Helpers -------- */

    fun pushConfig(cfg: JSONObject) {
        val target = pcBaseUrl
        if (target.isBlank()) return
        pushPool.execute {
            val filtered = JSONObject(cfg.toString()).apply {
                remove("workspaceDir")
                remove("bindHost")
                remove("port")
                remove("shellPreference")
            }
            httpJson("PUT", "$target/api/config", filtered)
        }
    }

    fun pushSystemPrompt(content: String) {
        val target = pcBaseUrl
        if (target.isBlank()) return
        pushPool.execute {
            httpJson("PUT", "$target/api/system-prompt", JSONObject().put("content", content))
        }
    }

    fun pushMemory(content: String) {
        val target = pcBaseUrl
        if (target.isBlank()) return
        pushPool.execute {
            httpJson("PUT", "$target/api/memory", JSONObject().put("content", content))
        }
    }

    fun pushSession(session: JSONObject) {
        val target = pcBaseUrl
        val id = session.optString("id", "")
        if (target.isBlank() || id.isBlank()) return
        val copy = JSONObject(session.toString())
        pushPool.execute {
            httpJson("PUT", "$target/api/sessions/$id", copy)
        }
    }

    fun pushDeleteSession(sessionId: String) {
        val target = pcBaseUrl
        if (target.isBlank()) return
        pushPool.execute {
            httpJson("DELETE", "$target/api/sessions/$sessionId", null)
        }
    }

    private fun httpJson(method: String, urlStr: String, body: JSONObject?): JSONObject? {
        return try {
            val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = 5000
                readTimeout = 8000
                setRequestProperty("X-Sync-Client-Id", clientId)
                if (pcPin.isNotEmpty()) setRequestProperty("X-Agent-Pin", pcPin)
                if (body != null) {
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                }
            }
            try {
                if (body != null) {
                    conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                }
                if (conn.responseCode !in 200..299) return null
                val raw = conn.inputStream.bufferedReader().use { it.readText() }
                if (raw.isBlank()) JSONObject() else JSONObject(raw)
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }
}
