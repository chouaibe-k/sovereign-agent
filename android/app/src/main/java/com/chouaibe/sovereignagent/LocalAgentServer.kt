package com.chouaibe.sovereignagent

import android.content.Context
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Embedded zero-dependency HTTP/1.1 + SSE server running directly on 127.0.0.1
 * inside the Android app so SovereignAgent runs 100% standalone with ZERO PC needed.
 */
class LocalAgentServer(
    private val context: Context,
    val store: PhoneStore,
    val syncBridgeProvider: () -> PcSyncBridge?
) {
    private val tools = PhoneTools(context, store)
    val engine = PhoneAgentEngine(
        store = store,
        tools = tools,
        onSessionSaved = { s -> syncBridgeProvider()?.pushSession(s) },
        onMemorySaved = { m ->
            broadcast("memory_updated", JSONObject().put("content", m))
            syncBridgeProvider()?.pushMemory(m)
        }
    )

    private val running = AtomicBoolean(false)
    private val pool = Executors.newCachedThreadPool()
    private val sseClients = ConcurrentHashMap<String, SseClient>()
    private var serverSocket: ServerSocket? = null

    @Volatile
    var port: Int = 14321
        private set

    private data class SseClient(
        val id: String,
        val socket: Socket,
        val out: OutputStream
    ) {
        val lock = Any()
        fun send(event: String, data: JSONObject): Boolean = synchronized(lock) {
            try {
                val frame = "event: $event\ndata: ${data}\n\n".toByteArray(Charsets.UTF_8)
                out.write(frame)
                out.flush()
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    fun start(): Int {
        if (!running.compareAndSet(false, true)) return port
        val loopback = InetAddress.getByName("127.0.0.1")
        serverSocket = try {
            ServerSocket(14321, 50, loopback)
        } catch (_: Exception) {
            ServerSocket(0, 50, loopback)
        }
        port = serverSocket!!.localPort

        pool.execute {
            while (running.get()) {
                try {
                    val sock = serverSocket?.accept() ?: break
                    pool.execute { handleConnection(sock) }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }
        return port
    }

    fun stop() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        for (c in sseClients.values) {
            try {
                c.socket.close()
            } catch (_: Exception) {
            }
        }
        sseClients.clear()
    }

    fun broadcast(event: String, data: JSONObject) {
        for ((id, c) in sseClients.entries) {
            if (!c.send(event, data)) {
                sseClients.remove(id)
                try {
                    c.socket.close()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleConnection(socket: Socket) {
        var keepOpen = false
        try {
            socket.soTimeout = 30000
            val input = BufferedInputStream(socket.getInputStream())
            val out = socket.getOutputStream()

            val requestLine = readLineCrLf(input) ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase()
            val fullTarget = parts[1]
            val path = fullTarget.substringBefore("?")
            val query = fullTarget.substringAfter("?", "")

            val headers = mutableMapOf<String, String>()
            while (true) {
                val line = readLineCrLf(input) ?: break
                if (line.isEmpty()) break
                val idx = line.indexOf(':')
                if (idx > 0) {
                    headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                }
            }

            val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
            val bodyBytes = if (contentLength > 0 && contentLength <= 8 * 1024 * 1024) {
                readExactBytes(input, contentLength)
            } else {
                ByteArray(0)
            }
            val bodyText = bodyBytes.toString(Charsets.UTF_8)

            // Static bundled web dashboard from assets/public/
            if (!path.startsWith("/api/")) {
                serveAsset(out, path)
                return
            }

            keepOpen = handleApi(socket, out, method, path, query, bodyText)
        } catch (_: Exception) {
        } finally {
            if (!keepOpen) {
                try {
                    socket.close()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleApi(
        socket: Socket,
        out: OutputStream,
        method: String,
        path: String,
        query: String,
        bodyText: String
    ): Boolean {
        val body = if (bodyText.isNotBlank()) {
            try {
                JSONObject(bodyText)
            } catch (_: Exception) {
                JSONObject()
            }
        } else {
            JSONObject()
        }

        // Auth (always unlocked on loopback)
        if (path == "/api/auth/status" && method == "GET") {
            sendJson(out, 200, JSONObject().put("pinRequired", false).put("authenticated", true))
            return false
        }

        if (path == "/api/health" && method == "GET") {
            val cfg = store.loadConfig()
            val ollama = engine.listProviderModels(store.getProvider(cfg, "ollama"))
            val pcSynced = syncBridgeProvider()?.isConnectedToPc == true
            sendJson(out, 200, JSONObject().apply {
                put("ok", true)
                put("app", "SovereignAgent")
                put("standalone", true)
                put("version", BuildConfig.VERSION_NAME)
                put("platform", "android")
                put("hostname", Build.MODEL)
                put("port", port)
                put("lanIps", JSONArray())
                put("pcSynced", pcSynced)
                put("ollamaReachable", ollama.optBoolean("reachable", false))
                put("ollamaModelCount", ollama.optJSONArray("models")?.length() ?: 0)
            })
            return false
        }

        if (path == "/api/update-check" && method == "GET") {
            sendJson(out, 200, JSONObject().apply {
                put("currentVersion", BuildConfig.VERSION_NAME)
                put("currentCode", BuildConfig.VERSION_CODE)
                put("latestVersion", BuildConfig.VERSION_NAME)
                put("updateAvailable", false)
            })
            return false
        }

        if (path == "/api/sync/events" && method == "GET") {
            val clientId = parseQueryParam(query, "clientId").ifBlank { UUID.randomUUID().toString() }
            socket.soTimeout = 0
            startSseHeaders(out)
            val client = SseClient(clientId, socket, out)
            sseClients[clientId] = client
            val count = sseClients.size + if (syncBridgeProvider()?.isConnectedToPc == true) 1 else 0
            client.send("sync_hello", JSONObject().put("clientId", clientId).put("count", count))
            return true // keep socket open for SSE
        }

        if (path == "/api/config" && method == "GET") {
            sendJson(out, 200, store.loadConfig())
            return false
        }

        if (path == "/api/config" && method == "PUT") {
            val updated = store.saveConfig(body)
            broadcast("config_updated", updated)
            syncBridgeProvider()?.pushConfig(updated)
            sendJson(out, 200, updated)
            return false
        }

        if (path == "/api/system-prompt" && method == "GET") {
            sendJson(out, 200, JSONObject().put("content", store.loadSystemPrompt()))
            return false
        }

        if (path == "/api/system-prompt" && method == "PUT") {
            val content = store.saveSystemPrompt(body.optString("content", ""))
            broadcast("rules_updated", JSONObject().put("content", content))
            syncBridgeProvider()?.pushSystemPrompt(content)
            sendJson(out, 200, JSONObject().put("ok", true).put("content", content))
            return false
        }

        if (path == "/api/memory" && method == "GET") {
            sendJson(out, 200, JSONObject().put("content", store.loadMemory()))
            return false
        }

        if (path == "/api/memory" && method == "PUT") {
            val content = store.saveMemory(body.optString("content", ""))
            broadcast("memory_updated", JSONObject().put("content", content))
            syncBridgeProvider()?.pushMemory(content)
            sendJson(out, 200, JSONObject().put("ok", true).put("content", content))
            return false
        }

        val modelsMatch = Regex("^/api/providers/([^/]+)/models$").matchEntire(path)
        if (modelsMatch != null && method == "GET") {
            val pid = URLDecoder.decode(modelsMatch.groupValues[1], "UTF-8")
            val prov = store.getProvider(store.loadConfig(), pid)
            sendJson(out, 200, engine.listProviderModels(prov))
            return false
        }

        if (path == "/api/sessions" && method == "GET") {
            sendJson(out, 200, JSONObject().put("sessions", store.listSessions()))
            return false
        }

        if (path == "/api/sessions" && method == "POST") {
            val s = store.createSession(
                title = body.optString("title", "New Session"),
                provider = body.optString("provider").ifBlank { null },
                model = body.optString("model").ifBlank { null },
                ws = body.optString("workspaceDir").ifBlank { null }
            )
            broadcast("sessions_changed", JSONObject().put("action", "created").put("sessionId", s.optString("id")))
            syncBridgeProvider()?.pushSession(s)
            sendJson(out, 201, s)
            return false
        }

        val sessionMatch = Regex("^/api/sessions/([^/]+)$").matchEntire(path)
        if (sessionMatch != null) {
            val sid = URLDecoder.decode(sessionMatch.groupValues[1], "UTF-8")
            when (method) {
                "GET" -> {
                    val s = store.loadSession(sid)
                    if (s == null) sendJson(out, 404, JSONObject().put("error", "Session not found"))
                    else sendJson(out, 200, s)
                    return false
                }
                "PATCH" -> {
                    val updated = store.updateSessionMeta(sid, body)
                    if (updated == null) {
                        sendJson(out, 404, JSONObject().put("error", "Session not found"))
                    } else {
                        broadcast("sessions_changed", JSONObject().put("action", "updated").put("sessionId", sid).put("session", updated))
                        syncBridgeProvider()?.pushSession(updated)
                        sendJson(out, 200, updated)
                    }
                    return false
                }
                "DELETE" -> {
                    engine.stopSession(sid)
                    val ok = store.deleteSession(sid)
                    if (ok) {
                        broadcast("sessions_changed", JSONObject().put("action", "deleted").put("sessionId", sid))
                        syncBridgeProvider()?.pushDeleteSession(sid)
                    }
                    sendJson(out, if (ok) 200 else 404, JSONObject().put("ok", ok))
                    return false
                }
            }
        }

        val chatMatch = Regex("^/api/sessions/([^/]+)/chat$").matchEntire(path)
        if (chatMatch != null && method == "POST") {
            val sid = URLDecoder.decode(chatMatch.groupValues[1], "UTF-8")
            val message = body.optString("message", "").trim()
            if (message.isEmpty()) {
                sendJson(out, 400, JSONObject().put("error", "message is required"))
                return false
            }
            socket.soTimeout = 0
            startSseHeaders(out)
            val emitLock = Any()
            val emit: (String, JSONObject) -> Unit = { ev, data ->
                synchronized(emitLock) {
                    try {
                        out.write("event: $ev\ndata: $data\n\n".toByteArray(Charsets.UTF_8))
                        out.flush()
                    } catch (_: Exception) {
                        engine.stopSession(sid)
                    }
                }
            }
            try {
                engine.runTurn(
                    sessionId = sid,
                    userMessage = message,
                    providerOverride = body.optString("provider", ""),
                    modelOverride = body.optString("model", ""),
                    workspaceOverride = body.optString("workspaceDir", ""),
                    emit = emit
                )
            } catch (e: Exception) {
                emit("error", JSONObject().put("message", e.message ?: "Agent error"))
            }
            return false
        }

        val stopMatch = Regex("^/api/sessions/([^/]+)/stop$").matchEntire(path)
        if (stopMatch != null && method == "POST") {
            val sid = URLDecoder.decode(stopMatch.groupValues[1], "UTF-8")
            val stopped = engine.stopSession(sid)
            sendJson(out, 200, JSONObject().put("ok", true).put("stopped", stopped))
            return false
        }

        val approvalMatch = Regex("^/api/approvals/([^/]+)$").matchEntire(path)
        if (approvalMatch != null && method == "POST") {
            val aid = URLDecoder.decode(approvalMatch.groupValues[1], "UTF-8")
            val ok = engine.resolveApproval(aid, body.optString("decision", "deny"))
            if (ok) broadcast("approval_resolved", JSONObject().put("approvalId", aid))
            sendJson(out, if (ok) 200 else 404, JSONObject().put("ok", ok))
            return false
        }

        sendJson(out, 404, JSONObject().put("error", "Not found: $path"))
        return false
    }

    private fun serveAsset(out: OutputStream, rawPath: String) {
        val clean = if (rawPath == "/" || rawPath.isEmpty()) "index.html" else rawPath.trimStart('/')
        if (clean.contains("..")) {
            sendText(out, 403, "text/plain", "Forbidden")
            return
        }
        val bytes = try {
            context.assets.open("public/$clean").use { it.readBytes() }
        } catch (_: Exception) {
            sendText(out, 404, "text/plain", "Not found")
            return
        }
        val mime = when {
            clean.endsWith(".html") -> "text/html; charset=utf-8"
            clean.endsWith(".css") -> "text/css; charset=utf-8"
            clean.endsWith(".js") -> "application/javascript; charset=utf-8"
            clean.endsWith(".json") || clean.endsWith(".webmanifest") -> "application/json; charset=utf-8"
            clean.endsWith(".png") -> "image/png"
            clean.endsWith(".svg") -> "image/svg+xml"
            else -> "application/octet-stream"
        }
        val header = "HTTP/1.1 200 OK\r\nContent-Type: $mime\r\nContent-Length: ${bytes.size}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
        out.write(header.toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun startSseHeaders(out: OutputStream) {
        val header = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/event-stream; charset=utf-8\r\n" +
            "Cache-Control: no-cache\r\n" +
            "Connection: close\r\n\r\n"
        out.write(header.toByteArray(Charsets.UTF_8))
        out.flush()
    }

    private fun sendJson(out: OutputStream, status: Int, obj: JSONObject) {
        sendText(out, status, "application/json; charset=utf-8", obj.toString())
    }

    private fun sendText(out: OutputStream, status: Int, mime: String, text: String) {
        val bytes = text.toByteArray(Charsets.UTF_8)
        val statusText = when (status) {
            200 -> "OK"
            201 -> "Created"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            else -> "Error"
        }
        val header = "HTTP/1.1 $status $statusText\r\n" +
            "Content-Type: $mime\r\n" +
            "Content-Length: ${bytes.size}\r\n" +
            "Cache-Control: no-store\r\n" +
            "Connection: close\r\n\r\n"
        out.write(header.toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun readLineCrLf(input: BufferedInputStream): String? {
        val baos = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (baos.size() == 0) null else baos.toString("UTF-8")
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString("UTF-8")
    }

    private fun readExactBytes(input: BufferedInputStream, length: Int): ByteArray {
        val buf = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val n = input.read(buf, offset, length - offset)
            if (n <= 0) break
            offset += n
        }
        return if (offset == length) buf else buf.copyOf(offset)
    }

    private fun parseQueryParam(query: String, key: String): String {
        for (part in query.split("&")) {
            val idx = part.indexOf('=')
            if (idx > 0 && part.substring(0, idx) == key) {
                return URLDecoder.decode(part.substring(idx + 1), "UTF-8")
            }
        }
        return ""
    }
}
