package com.chouaibe.sovereignagent

import android.content.Context
import android.net.wifi.WifiManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URL
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

data class DiscoveredServer(
    val url: String,
    val hostname: String,
    val platform: String,
    val version: String,
    val pinRequired: Boolean
)

object LanScanner {
    fun probeUrl(rawUrl: String, timeoutMs: Int = 1200): DiscoveredServer? {
        val clean = normalizeUrl(rawUrl)
        return try {
            val conn = (URL("$clean/api/health").openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("Accept", "application/json")
            }
            try {
                if (conn.responseCode !in 200..299) return null
                val body = conn.inputStream.bufferedReader().use { it.readText() }
                val json = JSONObject(body)
                if (!json.optBoolean("ok", false)) return null
                val app = json.optString("app", "")
                if (app.isNotEmpty() && app != "SovereignAgent") return null
                DiscoveredServer(
                    url = clean,
                    hostname = json.optString("hostname", clean),
                    platform = json.optString("platform", "pc"),
                    version = json.optString("version", ""),
                    pinRequired = json.optBoolean("pinRequired", false)
                )
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    fun scanLocalNetwork(
        context: Context,
        port: Int = 4321,
        onFound: (DiscoveredServer) -> Unit,
        onFinished: (List<DiscoveredServer>) -> Unit
    ) {
        Thread {
            val found = Collections.synchronizedList(mutableListOf<DiscoveredServer>())
            val subnets = detectLocalSubnets(context)
            val candidates = LinkedHashSet<String>()

            // Include Android emulator host loopback just in case
            candidates.add("http://10.0.2.2:$port")

            for (prefix in subnets) {
                for (host in 1..254) {
                    candidates.add("http://$prefix.$host:$port")
                }
            }

            val pool = Executors.newFixedThreadPool(36)
            for (candidate in candidates) {
                pool.execute {
                    val hit = probeUrl(candidate, timeoutMs = 550)
                    if (hit != null) {
                        found.add(hit)
                        onFound(hit)
                    }
                }
            }
            pool.shutdown()
            pool.awaitTermination(12, TimeUnit.SECONDS)
            onFinished(found.toList())
        }.start()
    }

    fun normalizeUrl(input: String): String {
        var s = input.trim().trimEnd('/')
        if (s.isEmpty()) return ""
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "http://$s"
        }
        // Append default port 4321 if bare IP/host with no port and http
        val afterProto = s.substringAfter("://")
        if (s.startsWith("http://") && !afterProto.contains(":") && !afterProto.contains("/")) {
            s = "$s:4321"
        }
        return s
    }

    private fun detectLocalSubnets(context: Context): Set<String> {
        val prefixes = LinkedHashSet<String>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            while (ifaces != null && ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172.")) {
                            val parts = ip.split(".")
                            if (parts.size == 4) {
                                prefixes.add("${parts[0]}.${parts[1]}.${parts[2]}")
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {
        }

        // Fallback via WifiManager
        if (prefixes.isEmpty()) {
            try {
                @Suppress("DEPRECATION")
                val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                @Suppress("DEPRECATION")
                val ipInt = wm?.connectionInfo?.ipAddress ?: 0
                if (ipInt != 0) {
                    val a = ipInt and 0xff
                    val b = (ipInt shr 8) and 0xff
                    val c = (ipInt shr 16) and 0xff
                    prefixes.add("$a.$b.$c")
                }
            } catch (_: Exception) {
            }
        }
        return prefixes
    }
}
