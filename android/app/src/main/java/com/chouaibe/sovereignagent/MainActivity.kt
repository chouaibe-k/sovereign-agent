package com.chouaibe.sovereignagent

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private val prefs by lazy { getSharedPreferences("sovereign_agent_prefs", Context.MODE_PRIVATE) }

    private lateinit var store: PhoneStore
    private lateinit var localServer: LocalAgentServer
    private var syncBridge: PcSyncBridge? = null

    private lateinit var webView: WebView
    private lateinit var syncOverlay: ScrollView
    private lateinit var modePillText: TextView
    private lateinit var statusDot: View
    private lateinit var updatePillBtn: TextView
    private lateinit var urlEditText: EditText
    private lateinit var pinEditText: EditText
    private lateinit var scanStatusText: TextView
    private lateinit var discoveredContainer: LinearLayout
    private lateinit var savedServersContainer: LinearLayout
    private lateinit var statusBanner: TextView

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var localPort: Int = 14321
    private var viewingRemotePc: Boolean = false
    private var activeUrl: String = ""

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.GetMultipleContents()
    ) { uris ->
        fileUploadCallback?.onReceiveValue(uris.toTypedArray())
        fileUploadCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Start 100% standalone embedded SovereignAgent engine on-device immediately
        store = PhoneStore(applicationContext)
        localServer = LocalAgentServer(applicationContext, store) { syncBridge }
        localPort = localServer.start()

        buildUi()
        configureWebView()
        scheduleHourlyUpdateWorker()
        setupBackNavigation()

        // Optional background two-way PC sync (never required — phone always works standalone!)
        syncBridge = PcSyncBridge(
            store = store,
            localBroadcast = { ev, data -> localServer.broadcast(ev, data) },
            onStatusChanged = { connected, label ->
                runOnUiThread {
                    if (!viewingRemotePc) {
                        setStatusDot(if (connected) "#10B981" else "#38BDF8")
                        modePillText.text = label
                    }
                    val totalDevices = if (connected) 2 else 1
                    localServer.broadcast("sync_clients", JSONObject().put("count", totalDevices))
                }
            }
        )

        // Launch directly into Standalone Phone Agent — ZERO PC pairing required!
        openStandaloneMode()

        // If user previously configured a PC URL for background sync, connect silently
        val savedPcUrl = prefs.getString("pc_sync_url", "") ?: ""
        val savedPcPin = prefs.getString("pc_sync_pin", "") ?: ""
        if (savedPcUrl.isNotBlank()) {
            syncBridge?.configure(savedPcUrl, savedPcPin)
        }
    }

    override fun onStart() {
        super.onStart()
        // Mandatory zero-cooldown update check on EVERY app open
        triggerUpdateCheck(autoInstall = false)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
        webView.onPause()
    }

    override fun onDestroy() {
        super.onDestroy()
        syncBridge?.stop()
        localServer.stop()
    }

    private fun openStandaloneMode() {
        viewingRemotePc = false
        val standaloneUrl = "http://127.0.0.1:$localPort/"
        activeUrl = standaloneUrl
        syncOverlay.visibility = View.GONE
        val pcSynced = syncBridge?.isConnectedToPc == true
        setStatusDot(if (pcSynced) "#10B981" else "#38BDF8")
        modePillText.text = if (pcSynced) "Synced ↔ PC" else "Standalone (Phone)"
        webView.loadUrl(standaloneUrl)
    }

    private fun openDirectRemotePcMode(rawUrl: String) {
        val clean = LanScanner.normalizeUrl(rawUrl)
        if (clean.isBlank()) return
        viewingRemotePc = true
        activeUrl = clean
        syncOverlay.visibility = View.GONE
        setStatusDot("#10B981")
        modePillText.text = "PC Remote: ${clean.removePrefix("http://").removePrefix("https://")}"
        webView.loadUrl(clean)
    }

    private fun scheduleHourlyUpdateWorker() {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = PeriodicWorkRequestBuilder<UpdateCheckWorker>(1, TimeUnit.HOURS)
            .setConstraints(constraints)
            .build()
        WorkManager.getInstance(this).enqueueUniquePeriodicWork(
            "sovereign_hourly_update",
            ExistingPeriodicWorkPolicy.KEEP,
            req
        )
    }

    private fun triggerUpdateCheck(autoInstall: Boolean) {
        UpdateManager.checkAndDownload(this, autoInstall = autoInstall) { state ->
            runOnUiThread {
                when (state) {
                    is UpdateState.Idle -> styleUpdatePill("v${BuildConfig.VERSION_NAME}", highlight = false)
                    is UpdateState.Checking -> styleUpdatePill("Checking…", highlight = false)
                    is UpdateState.Downloading -> styleUpdatePill("Updating ${state.percent}%", highlight = true)
                    is UpdateState.ReadyToInstall -> styleUpdatePill("Install v${state.info.versionName}", highlight = true)
                    is UpdateState.UpToDate -> styleUpdatePill("v${state.versionName}", highlight = false)
                    is UpdateState.Error -> styleUpdatePill("v${BuildConfig.VERSION_NAME}", highlight = false)
                }
            }
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun pillBg(bgHex: String, strokeHex: String, radiusDp: Int = 8): GradientDrawable {
        return GradientDrawable().apply {
            setColor(Color.parseColor(bgHex))
            setStroke(dp(1), Color.parseColor(strokeHex))
            cornerRadius = dp(radiusDp).toFloat()
        }
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#111315"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // Compact Native Top Bar (Standalone / Optional PC Sync pill + Reload + Auto-Update Pill)
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#171A1D"))
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }

        val modeChip = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = pillBg("#1E2226", "#2D333B", 8)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(8)
            }
            setOnClickListener { openSyncOverlay() }
        }

        statusDot = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply {
                marginEnd = dp(7)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#38BDF8"))
            }
        }

        modePillText = TextView(this).apply {
            text = "Standalone (Phone)"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 12.5f
            maxLines = 1
            typeface = Typeface.MONOSPACE
        }

        modeChip.addView(statusDot)
        modeChip.addView(modePillText)

        val reloadBtn = TextView(this).apply {
            text = "↻"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 15f
            gravity = Gravity.CENTER
            background = pillBg("#1E2226", "#2D333B", 8)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginEnd = dp(6)
            }
            setOnClickListener { webView.reload() }
        }

        updatePillBtn = TextView(this).apply {
            text = "v${BuildConfig.VERSION_NAME}"
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 11.5f
            typeface = Typeface.MONOSPACE
            background = pillBg("#1E2226", "#2D333B", 8)
            setPadding(dp(9), dp(6), dp(9), dp(6))
            setOnClickListener {
                val readyFile = UpdateManager.latestReadyFile
                if (readyFile != null && readyFile.exists()) {
                    UpdateManager.triggerInstaller(this@MainActivity, readyFile)
                } else {
                    triggerUpdateCheck(autoInstall = true)
                }
            }
        }

        topBar.addView(modeChip)
        topBar.addView(reloadBtn)
        topBar.addView(updatePillBtn)

        val divider = View(this).apply {
            setBackgroundColor(Color.parseColor("#272C32"))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1))
        }

        val contentFrame = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#111315"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        syncOverlay = buildSyncOverlay()

        contentFrame.addView(webView)
        contentFrame.addView(syncOverlay)

        root.addView(topBar)
        root.addView(divider)
        root.addView(contentFrame)

        setContentView(root)
    }

    private fun buildSyncOverlay(): ScrollView {
        val scroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#111315"))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(28))
        }

        val title = TextView(this).apply {
            text = "Standalone & Optional PC Sync"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 20f
            setTypeface(null, Typeface.BOLD)
        }

        val subtitle = TextView(this).apply {
            text = "SovereignAgent works 100% standalone on your phone (no PC needed). Optionally pair a Windows PC below to sync chats, rules, memory, and API keys live whenever your PC is online."
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 13f
            setPadding(0, dp(6), 0, dp(14))
        }

        statusBanner = TextView(this).apply {
            visibility = View.GONE
            setTextColor(Color.parseColor("#6EE7B7"))
            background = pillBg("#132A22", "#10B981", 10)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            textSize = 13f
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(12) }
        }

        // Primary standalone button
        val standaloneBtn = Button(this).apply {
            text = "Use Standalone Mode (On-Device Phone Agent)"
            isAllCaps = false
            setTextColor(Color.WHITE)
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            background = pillBg("#059669", "#10B981", 10)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(46)
            ).apply { bottomMargin = dp(14) }
            setOnClickListener { openStandaloneMode() }
        }

        // Optional PC Sync Card
        val syncCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillBg("#171A1D", "#272C32", 12)
            setPadding(dp(14), dp(14), dp(14), dp(14))
        }

        val syncHeader = TextView(this).apply {
            text = "Optional: Pair Windows PC for Instant Two-Way Sync"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, 0, 0, dp(10))
        }

        val scanBtn = Button(this).apply {
            text = "Auto-Scan Wi-Fi for PC"
            isAllCaps = false
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13.5f
            background = pillBg("#1E2226", "#384049", 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(42)
            ).apply { bottomMargin = dp(6) }
            setOnClickListener { runWifiAutoScan() }
        }

        scanStatusText = TextView(this).apply {
            text = "Optional — leave blank to stay 100% phone-only."
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 12f
            setPadding(0, dp(2), 0, dp(8))
        }

        discoveredContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }

        urlEditText = EditText(this).apply {
            hint = "PC / Tailscale URL (e.g. http://192.168.1.20:4321)"
            setHintTextColor(Color.parseColor("#6E7771"))
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13f
            typeface = Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            background = pillBg("#111315", "#384049", 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            setText(prefs.getString("pc_sync_url", "") ?: "")
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
        }

        pinEditText = EditText(this).apply {
            hint = "Optional PC Access PIN (leave blank if none)"
            setHintTextColor(Color.parseColor("#6E7771"))
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13f
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            background = pillBg("#111315", "#384049", 8)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            setText(prefs.getString("pc_sync_pin", "") ?: "")
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }

        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
        }

        val saveSyncBtn = Button(this).apply {
            text = "Enable Live Sync"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            background = pillBg("#059669", "#10B981", 8)
            layoutParams = LinearLayout.LayoutParams(0, dp(42), 1f)
            setOnClickListener {
                val url = LanScanner.normalizeUrl(urlEditText.text.toString())
                val pin = pinEditText.text.toString().trim()
                prefs.edit().putString("pc_sync_url", url).putString("pc_sync_pin", pin).apply()
                if (url.isNotEmpty()) addSavedServer(url)
                syncBridge?.configure(url, pin)
                showBanner(
                    if (url.isEmpty()) "PC Sync disabled — running 100% standalone on your phone."
                    else "Live two-way sync enabled with $url (still works standalone whenever PC is offline)."
                )
                openStandaloneMode()
            }
        }

        val remotePcBtn = Button(this).apply {
            text = "Control PC Shell"
            isAllCaps = false
            setTextColor(Color.parseColor("#EDF0ED"))
            background = pillBg("#1E2226", "#384049", 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(42)
            ).apply { marginStart = dp(8) }
            setOnClickListener {
                val url = LanScanner.normalizeUrl(urlEditText.text.toString())
                if (url.isBlank()) {
                    showBanner("Enter a PC URL or run Auto-Scan first to control your PC shell remotely.")
                    return@setOnClickListener
                }
                prefs.edit().putString("pc_sync_url", url).apply()
                addSavedServer(url)
                openDirectRemotePcMode(url)
            }
        }

        btnRow.addView(saveSyncBtn)
        btnRow.addView(remotePcBtn)

        val disableSyncBtn = Button(this).apply {
            text = "Disconnect PC Sync (Phone Only)"
            isAllCaps = false
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 12.5f
            background = pillBg("#111315", "#272C32", 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(38)
            ).apply { topMargin = dp(8) }
            setOnClickListener {
                urlEditText.setText("")
                pinEditText.setText("")
                prefs.edit().remove("pc_sync_url").remove("pc_sync_pin").apply()
                syncBridge?.configure("", "")
                openStandaloneMode()
            }
        }

        syncCard.addView(syncHeader)
        syncCard.addView(scanBtn)
        syncCard.addView(scanStatusText)
        syncCard.addView(discoveredContainer)
        syncCard.addView(urlEditText)
        syncCard.addView(pinEditText)
        syncCard.addView(btnRow)
        syncCard.addView(disableSyncBtn)

        val savedTitle = TextView(this).apply {
            text = "Recent PCs"
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(14), 0, dp(6))
        }

        savedServersContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }

        val closeBtn = Button(this).apply {
            text = "Back to Agent"
            isAllCaps = false
            setTextColor(Color.parseColor("#EDF0ED"))
            background = pillBg("#1E2226", "#384049", 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(42)
            ).apply { topMargin = dp(14) }
            setOnClickListener { syncOverlay.visibility = View.GONE }
        }

        container.addView(title)
        container.addView(subtitle)
        container.addView(statusBanner)
        container.addView(standaloneBtn)
        container.addView(syncCard)
        container.addView(savedTitle)
        container.addView(savedServersContainer)
        container.addView(closeBtn)

        scroll.addView(container)
        return scroll
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            setSupportZoom(false)
            userAgentString = "$userAgentString SovereignAgentStandalone/${BuildConfig.VERSION_NAME}"
        }

        webView.webViewClient = object : WebViewClient() {
            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true && viewingRemotePc) {
                    // Automatically fall back to Standalone Phone Agent if remote PC goes offline!
                    showBanner("PC became unreachable — switched automatically back to Standalone Phone mode.")
                    openStandaloneMode()
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback
                fileChooserLauncher.launch("*/*")
                return true
            }
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (syncOverlay.visibility == View.VISIBLE) {
                    syncOverlay.visibility = View.GONE
                } else if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
    }

    private fun openSyncOverlay() {
        statusBanner.visibility = View.GONE
        refreshSavedServersUi()
        syncOverlay.visibility = View.VISIBLE
    }

    private fun showBanner(msg: String) {
        statusBanner.text = msg
        statusBanner.visibility = View.VISIBLE
    }

    private fun setStatusDot(hex: String) {
        statusDot.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor(hex))
        }
    }

    private fun styleUpdatePill(label: String, highlight: Boolean) {
        updatePillBtn.text = label
        if (highlight) {
            updatePillBtn.setTextColor(Color.parseColor("#FEF3C7"))
            updatePillBtn.background = pillBg("#78350F", "#F59E0B", 8)
        } else {
            updatePillBtn.setTextColor(Color.parseColor("#9AA49E"))
            updatePillBtn.background = pillBg("#1E2226", "#2D333B", 8)
        }
    }

    private fun runWifiAutoScan() {
        discoveredContainer.removeAllViews()
        scanStatusText.text = "Scanning Wi-Fi for PC running SovereignAgent…"
        LanScanner.scanLocalNetwork(
            context = this,
            port = 4321,
            onFound = { hit ->
                runOnUiThread { addDiscoveredCard(hit) }
            },
            onFinished = { list ->
                runOnUiThread {
                    scanStatusText.text = if (list.isEmpty()) {
                        "No PC found on Wi-Fi. You can keep using Standalone mode on your phone!"
                    } else {
                        "Found ${list.size} PC${if (list.size == 1) "" else "s"} — tap to enable live two-way sync:"
                    }
                }
            }
        )
    }

    private fun addDiscoveredCard(server: DiscoveredServer) {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillBg("#132A22", "#10B981", 10)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
            setOnClickListener {
                urlEditText.setText(server.url)
                prefs.edit().putString("pc_sync_url", server.url).apply()
                addSavedServer(server.url)
                syncBridge?.configure(server.url, pinEditText.text.toString().trim())
                openStandaloneMode()
            }
        }
        card.addView(TextView(this).apply {
            text = "${server.hostname} (${server.platform}) • v${server.version}"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
        })
        card.addView(TextView(this).apply {
            text = "Tap to sync live with ${server.url}"
            setTextColor(Color.parseColor("#6EE7B7"))
            textSize = 12f
            typeface = Typeface.MONOSPACE
        })
        discoveredContainer.addView(card)
    }

    private fun getSavedServers(): MutableList<String> {
        val raw = prefs.getString("saved_servers", "[]") ?: "[]"
        val out = mutableListOf<String>()
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val u = arr.optString(i, "")
                if (u.isNotBlank()) out.add(u)
            }
        } catch (_: Exception) {
        }
        return out
    }

    private fun addSavedServer(url: String) {
        val list = getSavedServers()
        list.remove(url)
        list.add(0, url)
        val arr = JSONArray()
        list.take(6).forEach { arr.put(it) }
        prefs.edit().putString("saved_servers", arr.toString()).apply()
    }

    private fun refreshSavedServersUi() {
        savedServersContainer.removeAllViews()
        val list = getSavedServers()
        if (list.isEmpty()) {
            savedServersContainer.addView(TextView(this).apply {
                text = "None saved — running purely standalone."
                setTextColor(Color.parseColor("#6E7771"))
                textSize = 12f
            })
            return
        }
        for (url in list) {
            savedServersContainer.addView(TextView(this).apply {
                text = url
                setTextColor(Color.parseColor("#EDF0ED"))
                textSize = 12.5f
                typeface = Typeface.MONOSPACE
                background = pillBg("#171A1D", "#272C32", 8)
                setPadding(dp(12), dp(10), dp(12), dp(10))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = dp(6) }
                setOnClickListener {
                    urlEditText.setText(url)
                    prefs.edit().putString("pc_sync_url", url).apply()
                    syncBridge?.configure(url, pinEditText.text.toString().trim())
                    openStandaloneMode()
                }
            })
        }
    }
}
