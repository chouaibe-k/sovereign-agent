package com.chouaibe.sovereignagent

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

class PhoneStore(context: Context) {
    val dataDir: File = File(context.filesDir, "sovereign-data").apply { mkdirs() }
    val workspaceDir: File = File(context.filesDir, "workspace").apply { mkdirs() }
    private val sessionsDir: File = File(dataDir, "sessions").apply { mkdirs() }
    private val configFile: File = File(dataDir, "config.json")
    private val systemPromptFile: File = File(dataDir, "system-prompt.md")
    private val memoryFile: File = File(dataDir, "memory.md")

    private val lock = Any()

    init {
        ensureDefaults()
    }

    fun nowIso(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    private fun ensureDefaults() = synchronized(lock) {
        dataDir.mkdirs()
        workspaceDir.mkdirs()
        sessionsDir.mkdirs()
        if (!configFile.exists()) {
            configFile.writeText(createDefaultConfig().toString(2), Charsets.UTF_8)
        }
        if (!systemPromptFile.exists()) {
            systemPromptFile.writeText(DEFAULT_SYSTEM_PROMPT, Charsets.UTF_8)
        }
        if (!memoryFile.exists()) {
            memoryFile.writeText(DEFAULT_MEMORY, Charsets.UTF_8)
        }
    }

    private fun createDefaultProviders(): JSONArray {
        val list = listOf(
            JSONObject().apply {
                put("id", "openrouter")
                put("name", "OpenRouter")
                put("baseUrl", "https://openrouter.ai/api/v1")
                put("nativeUrl", "")
                put("apiKey", "")
                put("defaultModel", "deepseek/deepseek-chat-v3-0324")
                put("isLocal", false)
            },
            JSONObject().apply {
                put("id", "groq")
                put("name", "Groq")
                put("baseUrl", "https://api.groq.com/openai/v1")
                put("nativeUrl", "")
                put("apiKey", "")
                put("defaultModel", "llama-3.3-70b-versatile")
                put("isLocal", false)
            },
            JSONObject().apply {
                put("id", "deepseek")
                put("name", "DeepSeek API")
                put("baseUrl", "https://api.deepseek.com/v1")
                put("nativeUrl", "")
                put("apiKey", "")
                put("defaultModel", "deepseek-chat")
                put("isLocal", false)
            },
            JSONObject().apply {
                put("id", "ollama")
                put("name", "Ollama (Local / Termux)")
                put("baseUrl", "http://127.0.0.1:11434/v1")
                put("nativeUrl", "http://127.0.0.1:11434")
                put("apiKey", "ollama")
                put("defaultModel", "qwen2.5-coder:7b")
                put("isLocal", true)
            },
            JSONObject().apply {
                put("id", "lmstudio")
                put("name", "LM Studio (Local)")
                put("baseUrl", "http://127.0.0.1:1234/v1")
                put("nativeUrl", "")
                put("apiKey", "lm-studio")
                put("defaultModel", "local-model")
                put("isLocal", true)
            },
            JSONObject().apply {
                put("id", "openai")
                put("name", "OpenAI")
                put("baseUrl", "https://api.openai.com/v1")
                put("nativeUrl", "")
                put("apiKey", "")
                put("defaultModel", "gpt-4.1")
                put("isLocal", false)
            },
            JSONObject().apply {
                put("id", "custom")
                put("name", "Custom OpenAI-Compatible")
                put("baseUrl", "http://127.0.0.1:8080/v1")
                put("nativeUrl", "")
                put("apiKey", "")
                put("defaultModel", "default")
                put("isLocal", true)
            }
        )
        return JSONArray().apply { list.forEach { put(it) } }
    }

    private fun createDefaultConfig(): JSONObject = JSONObject().apply {
        put("activeProvider", "openrouter")
        put("activeModel", "deepseek/deepseek-chat-v3-0324")
        put("temperature", 0.2)
        put("maxSteps", 20)
        put("toolCallingMode", "auto")
        put("executionMode", "auto")
        put("workspaceDir", workspaceDir.absolutePath)
        put("allowOutsideWorkspace", true)
        put("shellPreference", "bash")
        put("shellTimeoutMs", 90000)
        put("bindHost", "127.0.0.1")
        put("port", 14321)
        put("accessPin", "")
        put("providers", createDefaultProviders())
    }

    fun loadConfig(): JSONObject = synchronized(lock) {
        ensureDefaults()
        try {
            val parsed = JSONObject(configFile.readText(Charsets.UTF_8))
            val defaults = createDefaultConfig()
            val keys = defaults.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                if (!parsed.has(k)) parsed.put(k, defaults.get(k))
            }
            parsed
        } catch (_: Exception) {
            val def = createDefaultConfig()
            configFile.writeText(def.toString(2), Charsets.UTF_8)
            def
        }
    }

    fun saveConfig(patch: JSONObject, preserveLocalWorkspace: Boolean = false): JSONObject = synchronized(lock) {
        val current = loadConfig()
        val prevWs = current.optString("workspaceDir", workspaceDir.absolutePath)
        val keys = patch.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            if (preserveLocalWorkspace && (k == "workspaceDir" || k == "bindHost" || k == "port" || k == "shellPreference")) {
                continue
            }
            current.put(k, patch.get(k))
        }
        if (preserveLocalWorkspace) {
            current.put("workspaceDir", prevWs)
        }
        configFile.writeText(current.toString(2), Charsets.UTF_8)
        current
    }

    fun getProvider(config: JSONObject, providerId: String?): JSONObject {
        val providers = config.optJSONArray("providers") ?: createDefaultProviders()
        val wanted = providerId?.takeIf { it.isNotBlank() } ?: config.optString("activeProvider", "openrouter")
        for (i in 0 until providers.length()) {
            val p = providers.optJSONObject(i) ?: continue
            if (p.optString("id") == wanted) return p
        }
        return providers.optJSONObject(0) ?: JSONObject()
    }

    fun loadSystemPrompt(): String = synchronized(lock) {
        ensureDefaults()
        systemPromptFile.readText(Charsets.UTF_8)
    }

    fun saveSystemPrompt(text: String): String = synchronized(lock) {
        ensureDefaults()
        systemPromptFile.writeText(text, Charsets.UTF_8)
        text
    }

    fun loadMemory(): String = synchronized(lock) {
        ensureDefaults()
        memoryFile.readText(Charsets.UTF_8)
    }

    fun saveMemory(text: String): String = synchronized(lock) {
        ensureDefaults()
        memoryFile.writeText(text, Charsets.UTF_8)
        text
    }

    fun appendMemory(note: String): String = synchronized(lock) {
        val cur = loadMemory().trimEnd()
        val stamp = nowIso().substring(0, 10)
        val next = "$cur\n\n- [$stamp] ${note.trim()}\n"
        memoryFile.writeText(next, Charsets.UTF_8)
        next
    }

    private fun sessionFile(id: String): File {
        val safe = id.replace(Regex("[^a-zA-Z0-9_-]"), "")
        require(safe.isNotEmpty()) { "Invalid session ID" }
        return File(sessionsDir, "$safe.json")
    }

    fun createSession(title: String = "New Session", provider: String? = null, model: String? = null, ws: String? = null): JSONObject = synchronized(lock) {
        val cfg = loadConfig()
        val now = nowIso()
        val session = JSONObject().apply {
            put("id", UUID.randomUUID().toString())
            put("title", title.ifBlank { "New Session" })
            put("provider", provider ?: cfg.optString("activeProvider", "openrouter"))
            put("model", model ?: cfg.optString("activeModel", "deepseek/deepseek-chat-v3-0324"))
            put("workspaceDir", ws ?: cfg.optString("workspaceDir", workspaceDir.absolutePath))
            put("createdAt", now)
            put("updatedAt", now)
            put("messages", JSONArray())
            put("timeline", JSONArray())
        }
        saveSession(session)
        session
    }

    fun saveSession(session: JSONObject, touchUpdatedAt: Boolean = true): JSONObject = synchronized(lock) {
        if (touchUpdatedAt) {
            session.put("updatedAt", nowIso())
        }
        val f = sessionFile(session.getString("id"))
        val tmp = File(f.parentFile, "${f.name}.tmp")
        tmp.writeText(session.toString(2), Charsets.UTF_8)
        tmp.renameTo(f)
        session
    }

    fun loadSession(id: String): JSONObject? = synchronized(lock) {
        val f = try {
            sessionFile(id)
        } catch (_: Exception) {
            return null
        }
        if (!f.exists()) return null
        return try {
            JSONObject(f.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    fun upsertSession(incoming: JSONObject): JSONObject = synchronized(lock) {
        val id = incoming.optString("id", "").ifBlank { UUID.randomUUID().toString() }
        val existing = loadSession(id)
        val merged = JSONObject(incoming.toString())
        merged.put("id", id)
        if (!merged.has("messages")) merged.put("messages", existing?.optJSONArray("messages") ?: JSONArray())
        if (!merged.has("timeline")) merged.put("timeline", existing?.optJSONArray("timeline") ?: JSONArray())
        if (!merged.has("createdAt")) merged.put("createdAt", existing?.optString("createdAt") ?: nowIso())
        if (!merged.has("updatedAt")) merged.put("updatedAt", nowIso())
        saveSession(merged, touchUpdatedAt = false)
    }

    fun updateSessionMeta(id: String, patch: JSONObject): JSONObject? = synchronized(lock) {
        val s = loadSession(id) ?: return null
        if (patch.has("title")) {
            val t = patch.optString("title", "").trim()
            if (t.isNotEmpty()) s.put("title", t.take(120))
        }
        if (patch.has("provider")) s.put("provider", patch.optString("provider"))
        if (patch.has("model")) s.put("model", patch.optString("model"))
        if (patch.has("workspaceDir")) s.put("workspaceDir", patch.optString("workspaceDir"))
        saveSession(s)
    }

    fun deleteSession(id: String): Boolean = synchronized(lock) {
        val f = try {
            sessionFile(id)
        } catch (_: Exception) {
            return false
        }
        if (f.exists()) f.delete() else false
    }

    fun listSessions(): JSONArray = synchronized(lock) {
        val files = sessionsDir.listFiles { file -> file.name.endsWith(".json") } ?: emptyArray()
        val list = mutableListOf<JSONObject>()
        for (f in files) {
            try {
                val s = JSONObject(f.readText(Charsets.UTF_8))
                list.add(JSONObject().apply {
                    put("id", s.optString("id"))
                    put("title", s.optString("title", "Untitled Session"))
                    put("provider", s.optString("provider", ""))
                    put("model", s.optString("model", ""))
                    put("workspaceDir", s.optString("workspaceDir", ""))
                    put("messageCount", s.optJSONArray("messages")?.length() ?: 0)
                    put("createdAt", s.optString("createdAt", ""))
                    put("updatedAt", s.optString("updatedAt", ""))
                })
            } catch (_: Exception) {
            }
        }
        list.sortByDescending { it.optString("updatedAt", "") }
        JSONArray().apply { list.forEach { put(it) } }
    }

    fun loadAllSessionsFull(): List<JSONObject> = synchronized(lock) {
        val files = sessionsDir.listFiles { file -> file.name.endsWith(".json") } ?: emptyArray()
        val list = mutableListOf<JSONObject>()
        for (f in files) {
            try {
                list.add(JSONObject(f.readText(Charsets.UTF_8)))
            } catch (_: Exception) {
            }
        }
        list.sortByDescending { it.optString("updatedAt", "") }
        list
    }

    companion object {
        const val DEFAULT_SYSTEM_PROMPT = """You are SovereignAgent, a private, standalone autonomous AI agent running directly on the user's Android phone (with optional instant sync to their PC).

## Core Principles
1. **User Sovereignty**: You operate strictly under the user's own instructions, rules, models, and local tools — with no third-party platform restrictions.
2. **Action-Oriented & Autonomous**: Use your on-device tools (`run_shell`, `read_file`, `write_file`, `edit_file`, `list_directory`, `search_files`, `web_fetch`, `device_info`, `memory_save`) directly to accomplish tasks and verify results.
3. **Be Direct & Concise**: Communicate clearly without filler.
4. **Use Persistent Memory**: Save durable facts, preferences, and project details with `memory_save` so they persist across sessions and sync to PC.
"""

        const val DEFAULT_MEMORY = """# Persistent Agent Memory

Store durable user preferences, project notes, and key facts here.
Synced automatically across your phone and PC whenever connected.
"""
    }
}
