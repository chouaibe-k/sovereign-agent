package com.chouaibe.sovereignagent

import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean

data class StreamedToolCall(
    var id: String,
    var name: String,
    val arguments: StringBuilder = StringBuilder()
)

data class LlmTurnResult(
    val content: String,
    val thinking: String,
    val toolCalls: List<StreamedToolCall>
)

class PhoneAgentEngine(
    private val store: PhoneStore,
    private val tools: PhoneTools,
    private val onSessionSaved: (JSONObject) -> Unit,
    private val onMemorySaved: (String) -> Unit
) {
    private val activeRuns = ConcurrentHashMap<String, AtomicBoolean>()
    private val pendingApprovals = ConcurrentHashMap<String, PendingApproval>()

    private data class PendingApproval(
        val sessionId: String,
        val latch: CountDownLatch = CountDownLatch(1),
        @Volatile var decision: String = "deny"
    )

    fun stopSession(sessionId: String): Boolean {
        val flag = activeRuns.remove(sessionId)
        flag?.set(true)
        for ((id, p) in pendingApprovals.entries) {
            if (p.sessionId == sessionId) {
                p.decision = "abort"
                p.latch.countDown()
                pendingApprovals.remove(id)
            }
        }
        return flag != null
    }

    fun resolveApproval(approvalId: String, decision: String): Boolean {
        val p = pendingApprovals.remove(approvalId) ?: return false
        p.decision = decision
        p.latch.countDown()
        return true
    }

    fun listProviderModels(provider: JSONObject): JSONObject {
        val id = provider.optString("id", "")
        val baseUrl = provider.optString("baseUrl", "").trimEnd('/')
        val nativeUrl = provider.optString("nativeUrl", "").trimEnd('/')
        val apiKey = provider.optString("apiKey", "").trim()
        val defaultModel = provider.optString("defaultModel", "")

        if (id == "ollama" || nativeUrl.isNotEmpty()) {
            val ollamaUrl = nativeUrl.ifEmpty { baseUrl.removeSuffix("/v1") }
            try {
                val conn = (URL("$ollamaUrl/api/tags").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3000
                    readTimeout = 3000
                }
                try {
                    if (conn.responseCode in 200..299) {
                        val root = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                        val arr = root.optJSONArray("models") ?: JSONArray()
                        val out = JSONArray()
                        for (i in 0 until arr.length()) {
                            val m = arr.getJSONObject(i)
                            val details = m.optJSONObject("details")
                            out.put(JSONObject().apply {
                                put("id", m.optString("name"))
                                put("name", m.optString("name"))
                                put("size", m.optLong("size", 0L))
                                put("parameterSize", details?.optString("parameter_size", "") ?: "")
                                put("quantization", details?.optString("quantization_level", "") ?: "")
                            })
                        }
                        return JSONObject().apply {
                            put("reachable", true)
                            put("models", out)
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                if (id == "ollama") {
                    return JSONObject().apply {
                        put("reachable", false)
                        put("models", JSONArray())
                    }
                }
            }
        }

        return try {
            val conn = (URL("$baseUrl/models").openConnection() as HttpURLConnection).apply {
                connectTimeout = 6000
                readTimeout = 6000
                if (apiKey.isNotEmpty()) setRequestProperty("Authorization", "Bearer $apiKey")
            }
            try {
                if (conn.responseCode !in 200..299) {
                    val fallback = JSONArray()
                    if (defaultModel.isNotEmpty()) {
                        fallback.put(JSONObject().put("id", defaultModel).put("name", defaultModel))
                    }
                    return JSONObject().put("reachable", false).put("models", fallback)
                }
                val root = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                val raw = root.optJSONArray("data") ?: root.optJSONArray("models") ?: JSONArray()
                val out = JSONArray()
                val max = raw.length().coerceAtMost(200)
                for (i in 0 until max) {
                    val item = raw.optJSONObject(i) ?: continue
                    val mid = item.optString("id", item.optString("name", ""))
                    if (mid.isNotEmpty()) {
                        out.put(JSONObject().put("id", mid).put("name", item.optString("name", mid)))
                    }
                }
                JSONObject().put("reachable", true).put("models", out)
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            val fallback = JSONArray()
            if (defaultModel.isNotEmpty()) {
                fallback.put(JSONObject().put("id", defaultModel).put("name", defaultModel))
            }
            JSONObject().put("reachable", false).put("models", fallback)
        }
    }

    fun runTurn(
        sessionId: String,
        userMessage: String,
        providerOverride: String?,
        modelOverride: String?,
        workspaceOverride: String?,
        emit: (String, JSONObject) -> Unit
    ) {
        val session = store.loadSession(sessionId) ?: throw IllegalArgumentException("Session not found")
        stopSession(sessionId)
        val aborted = AtomicBoolean(false)
        activeRuns[sessionId] = aborted

        val config = store.loadConfig()
        val provider = store.getProvider(config, providerOverride?.ifBlank { null } ?: session.optString("provider").ifBlank { null })
        val providerId = provider.optString("id", "openrouter")
        val providerName = provider.optString("name", providerId)
        val isLocal = provider.optBoolean("isLocal", false)
        val apiKey = provider.optString("apiKey", "").trim()

        val model = modelOverride?.ifBlank { null }
            ?: session.optString("model").ifBlank { null }
            ?: provider.optString("defaultModel").ifBlank { null }
            ?: config.optString("activeModel", "deepseek/deepseek-chat-v3-0324")
        val workspaceDir = workspaceOverride?.ifBlank { null }
            ?: session.optString("workspaceDir").ifBlank { null }
            ?: config.optString("workspaceDir", store.workspaceDir.absolutePath)

        session.put("provider", providerId)
        session.put("model", model)
        session.put("workspaceDir", workspaceDir)

        val messages = session.optJSONArray("messages") ?: JSONArray().also { session.put("messages", it) }
        val timeline = session.optJSONArray("timeline") ?: JSONArray().also { session.put("timeline", it) }

        if (messages.length() == 0 && (session.optString("title").isBlank() || session.optString("title") == "New Session")) {
            session.put("title", userMessage.replace(Regex("\\s+"), " ").trim().take(64).ifBlank { "New Session" })
        }

        messages.put(JSONObject().put("role", "user").put("content", userMessage))
        timeline.put(JSONObject().apply {
            put("id", UUID.randomUUID().toString())
            put("type", "user")
            put("content", userMessage)
            put("timestamp", store.nowIso())
        })
        store.saveSession(session)
        onSessionSaved(session)

        emit("run_start", JSONObject().apply {
            put("sessionId", sessionId)
            put("title", session.optString("title"))
            put("provider", providerId)
            put("providerName", providerName)
            put("model", model)
            put("workspaceDir", workspaceDir)
        })

        if (!isLocal && apiKey.isEmpty()) {
            val msg = "No API key configured for $providerName yet. Open 'Providers, Ollama & Settings' in the menu to add your API key (OpenRouter, Groq, DeepSeek, OpenAI, or any custom endpoint)."
            timeline.put(JSONObject().put("id", UUID.randomUUID().toString()).put("type", "error").put("content", msg).put("timestamp", store.nowIso()))
            store.saveSession(session)
            emit("error", JSONObject().put("message", msg))
            activeRuns.remove(sessionId)
            return
        }

        val maxSteps = config.optInt("maxSteps", 20).coerceIn(1, 50)
        val temperature = config.optDouble("temperature", 0.2)
        val execMode = config.optString("executionMode", "auto")
        val toolMode = config.optString("toolCallingMode", "auto")
        val allowOutside = config.optBoolean("allowOutsideWorkspace", true)
        val shellTimeoutMs = config.optLong("shellTimeoutMs", 90000L)

        var usePromptTools = toolMode == "prompt"
        var sessionAutoApproved = false

        try {
            var step = 1
            while (step <= maxSteps) {
                if (aborted.get()) {
                    emit("run_aborted", JSONObject().put("step", step))
                    break
                }

                val stepId = UUID.randomUUID().toString()
                emit("step_start", JSONObject().apply {
                    put("step", step)
                    put("maxSteps", maxSteps)
                    put("stepId", stepId)
                    put("provider", providerName)
                    put("model", model)
                })

                val sysPrompt = buildSystemPrompt(workspaceDir, allowOutside, usePromptTools)
                val llmMessages = JSONArray().apply {
                    put(JSONObject().put("role", "system").put("content", sysPrompt))
                    for (i in 0 until messages.length()) put(messages.get(i))
                }

                val result = try {
                    streamChatCompletion(
                        provider = provider,
                        model = model,
                        messages = llmMessages,
                        toolSchemas = if (usePromptTools) null else tools.getToolSchemas(),
                        temperature = temperature,
                        aborted = aborted,
                        onThinking = { delta -> emit("thinking_delta", JSONObject().put("stepId", stepId).put("delta", delta)) },
                        onToken = { delta -> emit("token_delta", JSONObject().put("stepId", stepId).put("delta", delta)) }
                    )
                } catch (e: HttpProviderException) {
                    if (aborted.get()) {
                        emit("run_aborted", JSONObject().put("step", step))
                        break
                    }
                    val low = "${e.message} ${e.body}".lowercase()
                    if (!usePromptTools && toolMode == "auto" && e.code == 400 &&
                        (low.contains("tool") || low.contains("function calling"))
                    ) {
                        usePromptTools = true
                        emit("status", JSONObject().put("message", "$model does not support native tools API; switched automatically to XML tool mode."))
                        continue
                    }
                    throw e
                }

                var calls = result.toolCalls
                var text = result.content
                val usedFallback = calls.isEmpty() && text.contains("<tool_call>")
                if (usedFallback) {
                    calls = parseFallbackToolCalls(text)
                    text = text.replace(Regex("<tool_call>\\s*[\\s\\S]*?\\s*</tool_call>", RegexOption.IGNORE_CASE), "").trim()
                }

                if (result.thinking.isNotBlank()) {
                    timeline.put(JSONObject().apply {
                        put("id", UUID.randomUUID().toString())
                        put("type", "thinking")
                        put("content", result.thinking)
                        put("step", step)
                        put("timestamp", store.nowIso())
                    })
                }

                if (text.isNotBlank()) {
                    timeline.put(JSONObject().apply {
                        put("id", stepId)
                        put("type", "assistant")
                        put("content", text)
                        put("model", model)
                        put("step", step)
                        put("timestamp", store.nowIso())
                    })
                }

                if (calls.isNotEmpty() && !usedFallback && !usePromptTools) {
                    val tcArr = JSONArray()
                    for (tc in calls) {
                        tcArr.put(JSONObject().apply {
                            put("id", tc.id)
                            put("type", "function")
                            put("function", JSONObject().put("name", tc.name).put("arguments", tc.arguments.toString()))
                        })
                    }
                    messages.put(JSONObject().apply {
                        put("role", "assistant")
                        put("content", if (text.isBlank()) JSONObject.NULL else text)
                        put("tool_calls", tcArr)
                    })
                } else {
                    messages.put(JSONObject().put("role", "assistant").put("content", result.content))
                }

                emit("step_message_done", JSONObject().apply {
                    put("stepId", stepId)
                    put("step", step)
                    put("content", text)
                    put("thinking", result.thinking)
                    put("toolCallCount", calls.size)
                })

                store.saveSession(session)
                onSessionSaved(session)

                if (calls.isEmpty()) {
                    emit("run_complete", JSONObject().apply {
                        put("sessionId", sessionId)
                        put("title", session.optString("title"))
                        put("stepsUsed", step)
                    })
                    break
                }

                val fallbackResults = mutableListOf<String>()
                for (tc in calls) {
                    if (aborted.get()) break
                    val argsObj = safeParseJson(tc.arguments.toString())
                    emit("tool_call", JSONObject().apply {
                        put("id", tc.id)
                        put("name", tc.name)
                        put("arguments", argsObj)
                        put("step", step)
                    })

                    var approved = true
                    val needsConfirm = !sessionAutoApproved && (
                        execMode == "confirm_all" || (execMode == "confirm_write" && tools.isWriteTool(tc.name))
                    )
                    if (needsConfirm) {
                        val approvalId = UUID.randomUUID().toString()
                        val pending = PendingApproval(sessionId)
                        pendingApprovals[approvalId] = pending
                        emit("approval_required", JSONObject().apply {
                            put("approvalId", approvalId)
                            put("toolCallId", tc.id)
                            put("name", tc.name)
                            put("arguments", argsObj)
                        })
                        pending.latch.await()
                        when (pending.decision) {
                            "abort" -> {
                                aborted.set(true)
                                approved = false
                            }
                            "approve_session" -> {
                                sessionAutoApproved = true
                                approved = true
                            }
                            "approve" -> approved = true
                            else -> approved = false
                        }
                    }

                    if (aborted.get()) break

                    val execRes = if (!approved) {
                        ToolExecResult(false, "Denied by user", "Tool \"${tc.name}\" denied by user.")
                    } else {
                        tools.execute(
                            name = tc.name,
                            args = argsObj,
                            workspaceDir = workspaceDir,
                            allowOutside = allowOutside,
                            timeoutMs = shellTimeoutMs,
                            aborted = aborted,
                            onOutput = { stream, chunk ->
                                emit("tool_output", JSONObject().put("id", tc.id).put("stream", stream).put("chunk", chunk))
                            }
                        )
                    }

                    if (tc.name == "memory_save" && execRes.ok) {
                        onMemorySaved(store.loadMemory())
                    }

                    emit("tool_result", JSONObject().apply {
                        put("id", tc.id)
                        put("name", tc.name)
                        put("ok", execRes.ok)
                        put("summary", execRes.summary)
                        put("output", execRes.output)
                    })

                    timeline.put(JSONObject().apply {
                        put("id", tc.id)
                        put("type", "tool")
                        put("name", tc.name)
                        put("arguments", argsObj)
                        put("ok", execRes.ok)
                        put("summary", execRes.summary)
                        put("output", execRes.output)
                        put("step", step)
                        put("timestamp", store.nowIso())
                    })

                    if (usedFallback || usePromptTools) {
                        fallbackResults.add("<tool_result name=\"${tc.name}\" ok=\"${execRes.ok}\">\n${execRes.output}\n</tool_result>")
                    } else {
                        messages.put(JSONObject().apply {
                            put("role", "tool")
                            put("tool_call_id", tc.id)
                            put("name", tc.name)
                            put("content", execRes.output)
                        })
                    }

                    store.saveSession(session)
                    onSessionSaved(session)
                }

                if ((usedFallback || usePromptTools) && fallbackResults.isNotEmpty()) {
                    messages.put(JSONObject().put("role", "user").put("content", fallbackResults.joinToString("\n\n")))
                    store.saveSession(session)
                    onSessionSaved(session)
                }

                if (step == maxSteps) {
                    emit("run_complete", JSONObject().put("sessionId", sessionId).put("stepsUsed", step).put("reachedLimit", true))
                }
                step++
            }
        } catch (e: Exception) {
            if (aborted.get()) {
                emit("run_aborted", JSONObject())
            } else {
                val msg = e.message ?: e.toString()
                timeline.put(JSONObject().put("id", UUID.randomUUID().toString()).put("type", "error").put("content", msg).put("timestamp", store.nowIso()))
                store.saveSession(session)
                emit("error", JSONObject().put("message", msg))
            }
        } finally {
            activeRuns.remove(sessionId)
        }
    }

    private fun buildSystemPrompt(workspaceDir: String, allowOutside: Boolean, usePromptTools: Boolean): String {
        val rules = store.loadSystemPrompt().trim()
        val memory = store.loadMemory().trim()
        val env = """
            ## Runtime Environment (Standalone Android)
            - Device: ${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE})
            - Active Workspace: $workspaceDir
            - Filesystem Scope: ${if (allowOutside) "Unrestricted accessible storage" else workspaceDir}
            - Shell: /system/bin/sh
            - Local Time: ${java.util.Date()}
        """.trimIndent()
        val memBlock = if (memory.isNotBlank()) "\n\n## Persistent Memory\n${memory.take(6000)}" else ""
        val fallbackBlock = if (usePromptTools) "\n\n${tools.buildPromptToolsInstructions()}" else ""
        return "$rules\n\n$env$memBlock$fallbackBlock"
    }

    private fun streamChatCompletion(
        provider: JSONObject,
        model: String,
        messages: JSONArray,
        toolSchemas: JSONArray?,
        temperature: Double,
        aborted: AtomicBoolean,
        onThinking: (String) -> Unit,
        onToken: (String) -> Unit
    ): LlmTurnResult {
        val base = provider.optString("baseUrl", "").trimEnd('/')
        val endpoint = if (base.endsWith("/chat/completions")) base else "$base/chat/completions"
        val apiKey = provider.optString("apiKey", "").trim()

        val payload = JSONObject().apply {
            put("model", model)
            put("messages", messages)
            put("temperature", temperature)
            put("stream", true)
            if (toolSchemas != null && toolSchemas.length() > 0) {
                put("tools", toolSchemas)
                put("tool_choice", "auto")
            }
        }

        val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 20000
            readTimeout = 120000
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Accept", "text/event-stream")
            if (apiKey.isNotEmpty()) setRequestProperty("Authorization", "Bearer $apiKey")
            if (provider.optString("id") == "openrouter") {
                setRequestProperty("HTTP-Referer", "https://github.com/chouaibe-k/sovereign-agent")
                setRequestProperty("X-Title", "SovereignAgent Android")
            }
        }

        try {
            conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            if (code !in 200..299) {
                val errBody = conn.errorStream?.bufferedReader()?.use { it.readText() } ?: conn.responseMessage
                throw HttpProviderException(code, errBody)
            }

            val ct = conn.contentType ?: ""
            if (ct.contains("application/json", ignoreCase = true)) {
                val json = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                val msg = json.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message") ?: JSONObject()
                val content = msg.optString("content", "")
                val reasoning = msg.optString("reasoning_content", msg.optString("reasoning", ""))
                if (reasoning.isNotEmpty()) onThinking(reasoning)
                if (content.isNotEmpty()) onToken(content)
                val calls = mutableListOf<StreamedToolCall>()
                val tcArr = msg.optJSONArray("tool_calls")
                if (tcArr != null) {
                    for (i in 0 until tcArr.length()) {
                        val tc = tcArr.getJSONObject(i)
                        val fn = tc.optJSONObject("function") ?: continue
                        val s = StreamedToolCall(
                            id = tc.optString("id", "call_${UUID.randomUUID().toString().take(8)}"),
                            name = fn.optString("name", "")
                        )
                        s.arguments.append(fn.optString("arguments", "{}"))
                        if (s.name.isNotEmpty()) calls.add(s)
                    }
                }
                return LlmTurnResult(content, reasoning, calls)
            }

            val contentSb = StringBuilder()
            val thinkingSb = StringBuilder()
            val tcMap = sortedMapOf<Int, StreamedToolCall>()

            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                while (true) {
                    if (aborted.get()) break
                    val line = reader.readLine() ?: break
                    val trimmed = line.trim()
                    if (!trimmed.startsWith("data:")) continue
                    val data = trimmed.removePrefix("data:").trim()
                    if (data.isEmpty() || data == "[DONE]") continue

                    val chunk = try {
                        JSONObject(data)
                    } catch (_: Exception) {
                        continue
                    }

                    if (chunk.has("error") && !chunk.isNull("error")) {
                        val err = chunk.optJSONObject("error")?.optString("message") ?: chunk.optString("error")
                        throw RuntimeException("Stream error: $err")
                    }

                    val delta = chunk.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("delta") ?: continue

                    val rDelta = delta.optString("reasoning_content", delta.optString("reasoning", ""))
                    if (rDelta.isNotEmpty() && rDelta != "null") {
                        thinkingSb.append(rDelta)
                        onThinking(rDelta)
                    }

                    if (delta.has("content") && !delta.isNull("content")) {
                        val cDelta = delta.optString("content", "")
                        if (cDelta.isNotEmpty()) {
                            contentSb.append(cDelta)
                            onToken(cDelta)
                        }
                    }

                    val tcArr = delta.optJSONArray("tool_calls")
                    if (tcArr != null) {
                        for (i in 0 until tcArr.length()) {
                            val tc = tcArr.getJSONObject(i)
                            val idx = tc.optInt("index", tcMap.size)
                            val existing = tcMap.getOrPut(idx) {
                                StreamedToolCall(
                                    id = tc.optString("id").ifBlank { "call_${UUID.randomUUID().toString().take(8)}" },
                                    name = ""
                                )
                            }
                            val newId = tc.optString("id", "")
                            if (newId.isNotEmpty()) existing.id = newId
                            val fn = tc.optJSONObject("function")
                            if (fn != null) {
                                val fnName = fn.optString("name", "")
                                if (fnName.isNotEmpty()) existing.name += fnName
                                if (fn.has("arguments") && !fn.isNull("arguments")) {
                                    existing.arguments.append(fn.optString("arguments", ""))
                                }
                            }
                        }
                    }
                }
            }

            return LlmTurnResult(
                content = contentSb.toString(),
                thinking = thinkingSb.toString(),
                toolCalls = tcMap.values.filter { it.name.isNotEmpty() }
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun parseFallbackToolCalls(text: String): List<StreamedToolCall> {
        val out = mutableListOf<StreamedToolCall>()
        val regex = Regex("<tool_call>\\s*([\\s\\S]*?)\\s*</tool_call>", RegexOption.IGNORE_CASE)
        for (m in regex.findAll(text)) {
            try {
                val obj = JSONObject(m.groupValues[1].trim())
                val name = obj.optString("name", "")
                if (name.isNotEmpty()) {
                    val tc = StreamedToolCall("call_${UUID.randomUUID().toString().take(8)}", name)
                    val args = obj.opt("arguments")
                    tc.arguments.append(if (args is String) args else (args?.toString() ?: "{}"))
                    out.add(tc)
                }
            } catch (_: Exception) {
            }
        }
        return out
    }

    private fun safeParseJson(raw: String): JSONObject {
        if (raw.isBlank()) return JSONObject()
        return try {
            JSONObject(raw)
        } catch (_: Exception) {
            JSONObject().put("_raw", raw)
        }
    }

    class HttpProviderException(val code: Int, val body: String) :
        RuntimeException("Provider error ($code): ${body.take(400)}")
}
