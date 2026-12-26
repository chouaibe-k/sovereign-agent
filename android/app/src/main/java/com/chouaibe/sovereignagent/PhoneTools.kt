package com.chouaibe.sovereignagent

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class ToolExecResult(
    val ok: Boolean,
    val summary: String,
    val output: String
)

class PhoneTools(
    private val context: Context,
    private val store: PhoneStore
) {
    private val writeTools = setOf("run_shell", "write_file", "edit_file", "memory_save")
    private val ignoredDirs = setOf("node_modules", ".git", "build", "dist", ".cache", "__pycache__")

    fun isWriteTool(name: String): Boolean = writeTools.contains(name)

    fun getToolSchemas(): JSONArray = JSONArray().apply {
        put(toolSchema("run_shell", "Run a shell command directly on this Android device (/system/bin/sh).",
            mapOf(
                "command" to ("string" to "Shell command to execute."),
                "cwd" to ("string" to "Optional working directory."),
                "timeout_ms" to ("number" to "Optional timeout in ms (default 60000).")
            ), listOf("command")))
        put(toolSchema("read_file", "Read a text file with 1-indexed line numbers.",
            mapOf(
                "path" to ("string" to "Absolute path or path relative to workspace."),
                "start_line" to ("integer" to "Optional 1-indexed start line."),
                "end_line" to ("integer" to "Optional 1-indexed end line.")
            ), listOf("path")))
        put(toolSchema("write_file", "Create or overwrite a file on this device.",
            mapOf(
                "path" to ("string" to "File path (relative to workspace or absolute)."),
                "content" to ("string" to "Complete file contents.")
            ), listOf("path", "content")))
        put(toolSchema("edit_file", "Replace exact text inside an existing file.",
            mapOf(
                "path" to ("string" to "File path."),
                "old_text" to ("string" to "Exact substring to replace."),
                "new_text" to ("string" to "Replacement text."),
                "replace_all" to ("boolean" to "Replace all occurrences if true.")
            ), listOf("path", "old_text", "new_text")))
        put(toolSchema("list_directory", "List files and folders in a directory.",
            mapOf(
                "path" to ("string" to "Directory path (defaults to workspace)."),
                "recursive" to ("boolean" to "List recursively if true."),
                "max_depth" to ("integer" to "Max recursion depth (default 3).")
            ), emptyList()))
        put(toolSchema("search_files", "Search text or regex across files in a directory.",
            mapOf(
                "query" to ("string" to "Search query or regex."),
                "path" to ("string" to "Directory to search (defaults to workspace)."),
                "is_regex" to ("boolean" to "Treat query as regex."),
                "case_sensitive" to ("boolean" to "Case sensitive match.")
            ), listOf("query")))
        put(toolSchema("web_fetch", "Fetch any HTTP/HTTPS URL directly from this phone.",
            mapOf(
                "url" to ("string" to "URL starting with http:// or https://."),
                "raw" to ("boolean" to "Return raw body without HTML stripping.")
            ), listOf("url")))
        put(toolSchema("device_info", "Inspect this Android phone's hardware, OS version, battery, and free storage.",
            emptyMap(), emptyList()))
        put(toolSchema("memory_read", "Read persistent local memory (synced with PC).",
            emptyMap(), emptyList()))
        put(toolSchema("memory_save", "Save a durable note to persistent local memory (synced with PC).",
            mapOf(
                "note" to ("string" to "Fact or preference to remember."),
                "mode" to ("string" to "append (default) or replace.")
            ), listOf("note")))
    }

    fun buildPromptToolsInstructions(): String {
        val sb = StringBuilder()
        sb.append("\n## Tool Calling Protocol (Fallback Mode)\n")
        sb.append("To invoke a tool, output:\n<tool_call>\n{\"name\": \"tool_name\", \"arguments\": {\"arg\": \"value\"}}\n</tool_call>\n\nAvailable tools:\n")
        val arr = getToolSchemas()
        for (i in 0 until arr.length()) {
            val fn = arr.getJSONObject(i).getJSONObject("function")
            sb.append("- ").append(fn.getString("name")).append(": ").append(fn.getString("description")).append("\n")
        }
        return sb.toString()
    }

    private fun toolSchema(
        name: String,
        desc: String,
        props: Map<String, Pair<String, String>>,
        required: List<String>
    ): JSONObject {
        val propsObj = JSONObject()
        for ((k, v) in props) {
            propsObj.put(k, JSONObject().apply {
                put("type", v.first)
                put("description", v.second)
            })
        }
        return JSONObject().apply {
            put("type", "function")
            put("function", JSONObject().apply {
                put("name", name)
                put("description", desc)
                put("parameters", JSONObject().apply {
                    put("type", "object")
                    put("properties", propsObj)
                    if (required.isNotEmpty()) {
                        put("required", JSONArray(required))
                    }
                })
            })
        }
    }

    private fun resolveFile(rawPath: String?, workspaceDir: String, allowOutside: Boolean): File {
        val base = File(workspaceDir.ifBlank { store.workspaceDir.absolutePath }).canonicalFile
        val target = if (rawPath.isNullOrBlank()) {
            base
        } else {
            val f = File(rawPath)
            if (f.isAbsolute) f.canonicalFile else File(base, rawPath).canonicalFile
        }
        if (!allowOutside && !target.path.startsWith(base.path)) {
            throw SecurityException("Path outside workspace: ${target.path}")
        }
        return target
    }

    fun execute(
        name: String,
        args: JSONObject,
        workspaceDir: String,
        allowOutside: Boolean,
        timeoutMs: Long,
        aborted: AtomicBoolean,
        onOutput: (String, String) -> Unit
    ): ToolExecResult {
        return try {
            when (name) {
                "run_shell" -> execShell(args, workspaceDir, allowOutside, timeoutMs, aborted, onOutput)
                "read_file" -> execReadFile(args, workspaceDir, allowOutside)
                "write_file" -> execWriteFile(args, workspaceDir, allowOutside)
                "edit_file" -> execEditFile(args, workspaceDir, allowOutside)
                "list_directory" -> execListDir(args, workspaceDir, allowOutside)
                "search_files" -> execSearch(args, workspaceDir, allowOutside)
                "web_fetch" -> execWebFetch(args)
                "device_info" -> execDeviceInfo(workspaceDir)
                "memory_read" -> {
                    val m = store.loadMemory()
                    ToolExecResult(true, "Read memory (${m.length} chars)", m)
                }
                "memory_save" -> {
                    val note = args.optString("note", "").trim()
                    if (note.isEmpty()) throw IllegalArgumentException("note is required")
                    if (args.optString("mode") == "replace") {
                        store.saveMemory(note)
                        ToolExecResult(true, "Replaced persistent memory", "Memory replaced.")
                    } else {
                        store.appendMemory(note)
                        ToolExecResult(true, "Saved note to memory", "Saved: $note")
                    }
                }
                else -> ToolExecResult(false, "Unknown tool: $name", "Unknown tool: $name")
            }
        } catch (e: Exception) {
            ToolExecResult(false, "Error: ${e.message}", "Tool error ($name): ${e.message}")
        }
    }

    private fun execShell(
        args: JSONObject,
        workspaceDir: String,
        allowOutside: Boolean,
        defaultTimeoutMs: Long,
        aborted: AtomicBoolean,
        onOutput: (String, String) -> Unit
    ): ToolExecResult {
        val cmd = args.optString("command", "").trim()
        if (cmd.isEmpty()) throw IllegalArgumentException("command is required")
        val cwd = resolveFile(args.optString("cwd", ""), workspaceDir, allowOutside)
        if (!cwd.exists()) cwd.mkdirs()

        val timeout = args.optLong("timeout_ms", defaultTimeoutMs).coerceIn(2000L, 300000L)
        val pb = ProcessBuilder("/system/bin/sh", "-c", cmd).directory(cwd)
        val proc = pb.start()

        val stdoutSb = StringBuilder()
        val stderrSb = StringBuilder()

        val tOut = Thread {
            try {
                val buf = CharArray(1024)
                val reader = proc.inputStream.bufferedReader()
                while (true) {
                    val n = reader.read(buf)
                    if (n <= 0) break
                    val chunk = String(buf, 0, n)
                    onOutput("stdout", chunk)
                    if (stdoutSb.length < 32768) stdoutSb.append(chunk)
                }
            } catch (_: Exception) {
            }
        }.apply { start() }

        val tErr = Thread {
            try {
                val buf = CharArray(1024)
                val reader = proc.errorStream.bufferedReader()
                while (true) {
                    val n = reader.read(buf)
                    if (n <= 0) break
                    val chunk = String(buf, 0, n)
                    onOutput("stderr", chunk)
                    if (stderrSb.length < 32768) stderrSb.append(chunk)
                }
            } catch (_: Exception) {
            }
        }.apply { start() }

        val deadline = System.currentTimeMillis() + timeout
        var timedOut = false
        while (proc.isAlive) {
            if (aborted.get()) {
                proc.destroyForcibly()
                break
            }
            if (System.currentTimeMillis() > deadline) {
                timedOut = true
                proc.destroyForcibly()
                break
            }
            try {
                proc.waitFor(100, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                proc.destroyForcibly()
                break
            }
        }
        tOut.join(1000)
        tErr.join(1000)

        val code = if (proc.isAlive) -1 else proc.exitValue()
        val out = buildString {
            append("cwd: ${cwd.absolutePath}\n")
            append("exit_code: $code\n")
            if (timedOut) append("status: TIMED OUT\n")
            if (aborted.get()) append("status: ABORTED\n")
            if (stdoutSb.isNotBlank()) append("--- stdout ---\n").append(stdoutSb.toString().trimEnd()).append("\n")
            if (stderrSb.isNotBlank()) append("--- stderr ---\n").append(stderrSb.toString().trimEnd()).append("\n")
            if (stdoutSb.isBlank() && stderrSb.isBlank()) append("(no output)\n")
        }.trimEnd()

        return ToolExecResult(!timedOut && !aborted.get() && code == 0, "Exit $code", out)
    }

    private fun execReadFile(args: JSONObject, ws: String, allowOutside: Boolean): ToolExecResult {
        val f = resolveFile(args.optString("path"), ws, allowOutside)
        if (!f.exists() || f.isDirectory) throw IllegalArgumentException("File not found: ${f.absolutePath}")
        val lines = f.readLines(Charsets.UTF_8)
        val start = args.optInt("start_line", 1).coerceAtLeast(1)
        val end = args.optInt("end_line", (start + 399).coerceAtMost(lines.size)).coerceAtMost(lines.size)
        val sb = StringBuilder("File: ${f.absolutePath} (lines $start-$end of ${lines.size})\n")
        for (i in start..end) {
            if (sb.length > 48000) {
                sb.append("[truncated]\n")
                break
            }
            sb.append("$i: ${lines[i - 1]}\n")
        }
        return ToolExecResult(true, "Read ${f.name}", sb.toString().trimEnd())
    }

    private fun execWriteFile(args: JSONObject, ws: String, allowOutside: Boolean): ToolExecResult {
        val f = resolveFile(args.optString("path"), ws, allowOutside)
        f.parentFile?.mkdirs()
        val content = args.optString("content", "")
        val existed = f.exists()
        f.writeText(content, Charsets.UTF_8)
        return ToolExecResult(
            true,
            "${if (existed) "Updated" else "Created"} ${f.name}",
            "${if (existed) "Overwrote" else "Created"} ${f.absolutePath} (${content.length} chars)."
        )
    }

    private fun execEditFile(args: JSONObject, ws: String, allowOutside: Boolean): ToolExecResult {
        val f = resolveFile(args.optString("path"), ws, allowOutside)
        if (!f.exists()) throw IllegalArgumentException("File not found: ${f.absolutePath}")
        val oldText = args.optString("old_text", "")
        val newText = args.optString("new_text", "")
        val replaceAll = args.optBoolean("replace_all", false)
        if (oldText.isEmpty()) throw IllegalArgumentException("old_text is required")
        val orig = f.readText(Charsets.UTF_8)
        if (!orig.contains(oldText)) throw IllegalArgumentException("old_text not found in ${f.absolutePath}")
        val updated = if (replaceAll) orig.replace(oldText, newText) else orig.replaceFirst(oldText, newText)
        f.writeText(updated, Charsets.UTF_8)
        val diff = buildString {
            append("Edited ${f.absolutePath}\n\n--- ${f.name}\n")
            oldText.lines().take(15).forEach { append("- $it\n") }
            newText.lines().take(15).forEach { append("+ $it\n") }
        }.trimEnd()
        return ToolExecResult(true, "Edited ${f.name}", diff)
    }

    private fun execListDir(args: JSONObject, ws: String, allowOutside: Boolean): ToolExecResult {
        val dir = resolveFile(args.optString("path", ""), ws, allowOutside)
        if (!dir.exists() || !dir.isDirectory) throw IllegalArgumentException("Directory not found: ${dir.absolutePath}")
        val recursive = args.optBoolean("recursive", false)
        val maxDepth = args.optInt("max_depth", 3).coerceIn(1, 5)
        val out = mutableListOf<String>()
        fun walk(d: File, depth: Int, indent: String) {
            if (out.size >= 200) return
            val entries = d.listFiles()?.sortedWith(compareBy({ !it.isDirectory }, { it.name.lowercase() })) ?: return
            for (e in entries) {
                if (out.size >= 200) return
                if (e.isDirectory) {
                    out.add("$indent${e.name}/")
                    if (recursive && depth < maxDepth && !ignoredDirs.contains(e.name)) {
                        walk(e, depth + 1, "$indent  ")
                    }
                } else {
                    out.add("$indent${e.name} (${e.length()} B)")
                }
            }
        }
        walk(dir, 1, "")
        return ToolExecResult(true, "Listed ${out.size} entries", "Directory: ${dir.absolutePath}\n${out.joinToString("\n").ifBlank { "(empty)" }}")
    }

    private fun execSearch(args: JSONObject, ws: String, allowOutside: Boolean): ToolExecResult {
        val query = args.optString("query", "")
        if (query.isEmpty()) throw IllegalArgumentException("query is required")
        val root = resolveFile(args.optString("path", ""), ws, allowOutside)
        val isRegex = args.optBoolean("is_regex", false)
        val caseSensitive = args.optBoolean("case_sensitive", false)
        val regex = if (isRegex) Regex(query, if (caseSensitive) emptySet() else setOf(RegexOption.IGNORE_CASE)) else null
        val needle = if (caseSensitive) query else query.lowercase()
        val matches = mutableListOf<String>()

        fun walk(f: File, depth: Int) {
            if (matches.size >= 60 || depth > 8) return
            if (f.isDirectory) {
                if (ignoredDirs.contains(f.name)) return
                f.listFiles()?.forEach { walk(it, depth + 1) }
            } else if (f.isFile && f.length() < 512 * 1024) {
                try {
                    val lines = f.readLines(Charsets.UTF_8)
                    val rel = f.relativeToOrSelf(root).path
                    lines.forEachIndexed { idx, line ->
                        if (matches.size >= 60) return
                        val hit = if (regex != null) regex.containsMatchIn(line)
                        else (if (caseSensitive) line else line.lowercase()).contains(needle)
                        if (hit) matches.add("$rel:${idx + 1}: ${line.trim().take(200)}")
                    }
                } catch (_: Exception) {
                }
            }
        }
        walk(root, 0)
        return ToolExecResult(
            true,
            "Found ${matches.size} matches",
            if (matches.isEmpty()) "No matches for \"$query\"." else matches.joinToString("\n")
        )
    }

    private fun execWebFetch(args: JSONObject): ToolExecResult {
        val urlStr = args.optString("url", "").trim()
        if (!urlStr.startsWith("http://") && !urlStr.startsWith("https://")) {
            throw IllegalArgumentException("url must start with http:// or https://")
        }
        val raw = args.optBoolean("raw", false)
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = true
            connectTimeout = 15000
            readTimeout = 20000
            setRequestProperty("User-Agent", "SovereignAgent-Android/1.2")
        }
        return try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
            val body = stream.bufferedReader().use { it.readText() }
            val ct = conn.contentType ?: ""
            val cleaned = if (!raw && ct.contains("text/html", ignoreCase = true)) {
                body.replace(Regex("<script\\b[^>]*>[\\s\\S]*?</script>", RegexOption.IGNORE_CASE), " ")
                    .replace(Regex("<style\\b[^>]*>[\\s\\S]*?</style>", RegexOption.IGNORE_CASE), " ")
                    .replace(Regex("<[^>]+>"), " ")
                    .replace(Regex("\\s{2,}"), " ")
                    .trim()
            } else {
                body
            }
            ToolExecResult(code in 200..299, "HTTP $code", "URL: $urlStr\nStatus: $code\n\n${cleaned.take(24000)}")
        } finally {
            conn.disconnect()
        }
    }

    private fun execDeviceInfo(workspaceDir: String): ToolExecResult {
        val batteryIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else -1
        val stat = StatFs(context.filesDir.absolutePath)
        val availMb = (stat.availableBlocksLong * stat.blockSizeLong) / (1024 * 1024)
        val info = """
            Device: ${Build.MANUFACTURER} ${Build.MODEL}
            Android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})
            ABI: ${Build.SUPPORTED_ABIS.joinToString(", ")}
            Battery: ${if (pct >= 0) "$pct%" else "unknown"}
            Available Storage: $availMb MB
            Workspace: $workspaceDir
        """.trimIndent()
        return ToolExecResult(true, "${Build.MODEL} (Android ${Build.VERSION.RELEASE})", info)
    }
}
