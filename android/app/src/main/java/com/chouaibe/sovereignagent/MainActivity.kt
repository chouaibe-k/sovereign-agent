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
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private val prefs by lazy { getSharedPreferences("sovereign_agent_prefs", Context.MODE_PRIVATE) }

    private lateinit var webView: WebView
    private lateinit var connectOverlay: ScrollView
    private lateinit var serverPillBtn: TextView
    private lateinit var statusDot: View
    private lateinit var updatePillBtn: TextView
    private lateinit var urlEditText: EditText
    private lateinit var scanStatusText: TextView
    private lateinit var discoveredContainer: LinearLayout
    private lateinit var savedServersContainer: LinearLayout
    private lateinit var errorBanner: TextView

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var currentServerUrl: String = ""

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.GetMultipleContents()
    ) { uris ->
        fileUploadCallback?.onReceiveValue(uris.toTypedArray())
        fileUploadCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        buildUi()
        configureWebView()
        scheduleHourlyUpdateWorker()
        setupBackNavigation()

        val savedUrl = prefs.getString("active_server_url", "") ?: ""
        if (savedUrl.isNotBlank()) {
            connectToServer(savedUrl, persist = false)
        } else {
            showConnectOverlay(autoScan = true)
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
                    is UpdateState.Idle -> {
                        styleUpdatePill("v${BuildConfig.VERSION_NAME}", highlight = false)
                    }
                    is UpdateState.Checking -> {
                        styleUpdatePill("Checking…", highlight = false)
                    }
                    is UpdateState.Downloading -> {
                        styleUpdatePill("Updating ${state.percent}%", highlight = true)
                    }
                    is UpdateState.ReadyToInstall -> {
                        styleUpdatePill("Install v${state.info.versionName}", highlight = true)
                    }
                    is UpdateState.UpToDate -> {
                        styleUpdatePill("v${state.versionName}", highlight = false)
                    }
                    is UpdateState.Error -> {
                        styleUpdatePill("v${BuildConfig.VERSION_NAME}", highlight = false)
                    }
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

        // Compact Native Top Bar (Live PC Sync indicator + Server Switch + Reload + Auto-Update Pill)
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

        val serverChip = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = pillBg("#1E2226", "#2D333B", 8)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(8)
            }
            setOnClickListener { showConnectOverlay(autoScan = false) }
        }

        statusDot = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply {
                marginEnd = dp(7)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#6E7771"))
            }
        }

        serverPillBtn = TextView(this).apply {
            text = "Connect to PC…"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 12.5f
            maxLines = 1
            typeface = Typeface.MONOSPACE
        }

        serverChip.addView(statusDot)
        serverChip.addView(serverPillBtn)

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
            setOnClickListener {
                if (currentServerUrl.isNotBlank()) {
                    webView.reload()
                } else {
                    showConnectOverlay(autoScan = true)
                }
            }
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

        topBar.addView(serverChip)
        topBar.addView(reloadBtn)
        topBar.addView(updatePillBtn)

        val divider = View(this).apply {
            setBackgroundColor(Color.parseColor("#272C32"))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1))
        }

        // Main Frame holding WebView + Native Connect/Auto-Scan Overlay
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

        connectOverlay = buildConnectOverlay()

        contentFrame.addView(webView)
        contentFrame.addView(connectOverlay)

        root.addView(topBar)
        root.addView(divider)
        root.addView(contentFrame)

        setContentView(root)
    }

    private fun buildConnectOverlay(): ScrollView {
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
            setPadding(dp(20), dp(22), dp(20), dp(28))
        }

        val title = TextView(this).apply {
            text = "Connect to Your PC"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 22f
            setTypeface(null, Typeface.BOLD)
        }

        val subtitle = TextView(this).apply {
            text = "Pair directly with SovereignAgent running on your Windows PC for simultaneous, instantaneous real-time sync across phone and PC."
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 13.5f
            setPadding(0, dp(6), 0, dp(18))
        }

        errorBanner = TextView(this).apply {
            visibility = View.GONE
            setTextColor(Color.parseColor("#FCA5A5"))
            background = pillBg("#2B1618", "#7F1D1D", 10)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            textSize = 13f
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(14) }
        }

        val scanBtn = Button(this).apply {
            text = "Auto-Scan Wi-Fi for PC"
            isAllCaps = false
            setTextColor(Color.WHITE)
            textSize = 14.5f
            setTypeface(null, Typeface.BOLD)
            background = pillBg("#059669", "#10B981", 10)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(48)
            ).apply { bottomMargin = dp(8) }
            setOnClickListener { runWifiAutoScan() }
        }

        scanStatusText = TextView(this).apply {
            text = "Make sure start.bat is running on your PC on the same Wi-Fi."
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 12.5f
            setPadding(0, dp(2), 0, dp(12))
        }

        discoveredContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }

        // Manual URL card
        val manualCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillBg("#171A1D", "#272C32", 12)
            setPadding(dp(14), dp(14), dp(14), dp(14))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(10) }
        }

        val manualLabel = TextView(this).apply {
            text = "Or Enter PC / Tailscale URL"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, 0, 0, dp(8))
        }

        urlEditText = EditText(this).apply {
            hint = "http://192.168.1.20:4321 or http://100.x.x.x:4321"
            setHintTextColor(Color.parseColor("#6E7771"))
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 13.5f
            typeface = Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            background = pillBg("#111315", "#384049", 8)
            setPadding(dp(12), dp(11), dp(12), dp(11))
            setText(prefs.getString("active_server_url", "") ?: "")
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }

        val connectRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
        }

        val connectBtn = Button(this).apply {
            text = "Connect Now"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            background = pillBg("#059669", "#10B981", 8)
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f)
            setOnClickListener {
                val entered = LanScanner.normalizeUrl(urlEditText.text.toString())
                if (entered.isBlank()) {
                    showError("Enter your PC's IP or Tailscale URL (for example, 192.168.1.25:4321).")
                    return@setOnClickListener
                }
                connectToServer(entered, persist = true)
            }
        }

        val cancelBtn = Button(this).apply {
            text = "Close"
            isAllCaps = false
            setTextColor(Color.parseColor("#EDF0ED"))
            background = pillBg("#1E2226", "#384049", 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(44)
            ).apply { marginStart = dp(8) }
            setOnClickListener {
                if (currentServerUrl.isNotBlank()) {
                    connectOverlay.visibility = View.GONE
                }
            }
        }

        connectRow.addView(connectBtn)
        connectRow.addView(cancelBtn)
        manualCard.addView(manualLabel)
        manualCard.addView(urlEditText)
        manualCard.addView(connectRow)

        val savedTitle = TextView(this).apply {
            text = "Saved PCs"
            setTextColor(Color.parseColor("#9AA49E"))
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(18), 0, dp(8))
        }

        savedServersContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }

        container.addView(title)
        container.addView(subtitle)
        container.addView(errorBanner)
        container.addView(scanBtn)
        container.addView(scanStatusText)
        container.addView(discoveredContainer)
        container.addView(manualCard)
        container.addView(savedTitle)
        container.addView(savedServersContainer)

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
            databaseEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            setSupportZoom(false)
            userAgentString = "$userAgentString SovereignAgentAndroid/${BuildConfig.VERSION_NAME}"
        }

        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                setConnectionDot(connected = true)
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    setConnectionDot(connected = false)
                    showError(
                        "Cannot reach $currentServerUrl (${error?.description ?: "offline"}). " +
                            "Ensure start.bat is running on your PC and both devices are on the same Wi-Fi or Tailscale."
                    )
                    connectOverlay.visibility = View.VISIBLE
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
                if (connectOverlay.visibility == View.VISIBLE && currentServerUrl.isNotBlank()) {
                    connectOverlay.visibility = View.GONE
                } else if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
    }

    private fun showConnectOverlay(autoScan: Boolean) {
        errorBanner.visibility = View.GONE
        refreshSavedServersUi()
        connectOverlay.visibility = View.VISIBLE
        if (autoScan) {
            runWifiAutoScan()
        }
    }

    private fun showError(msg: String) {
        errorBanner.text = msg
        errorBanner.visibility = View.VISIBLE
    }

    private fun setConnectionDot(connected: Boolean) {
        statusDot.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor(if (connected) "#10B981" else "#EF4444"))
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

    private fun connectToServer(rawUrl: String, persist: Boolean) {
        val url = LanScanner.normalizeUrl(rawUrl)
        if (url.isBlank()) return
        currentServerUrl = url
        urlEditText.setText(url)
        serverPillBtn.text = url.removePrefix("http://").removePrefix("https://")
        errorBanner.visibility = View.GONE
        connectOverlay.visibility = View.GONE
        if (persist) {
            prefs.edit().putString("active_server_url", url).apply()
            addSavedServer(url)
        }
        webView.loadUrl(url)
    }

    private fun runWifiAutoScan() {
        discoveredContainer.removeAllViews()
        scanStatusText.text = "Scanning local Wi-Fi for SovereignAgent PCs (port 4321)…"

        LanScanner.scanLocalNetwork(
            context = this,
            port = 4321,
            onFound = { hit ->
                runOnUiThread {
                    addDiscoveredServerCard(hit)
                }
            },
            onFinished = { list ->
                runOnUiThread {
                    if (list.isEmpty()) {
                        scanStatusText.text =
                            "No PC found on port 4321 yet. Run start.bat on your Windows PC, allow Node.js in Windows Firewall, or enter its IP/Tailscale URL below."
                    } else {
                        scanStatusText.text = "Found ${list.size} SovereignAgent PC${if (list.size == 1) "" else "s"} — tap to connect:"
                    }
                }
            }
        )
    }

    private fun addDiscoveredServerCard(server: DiscoveredServer) {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = pillBg("#132A22", "#10B981", 10)
            setPadding(dp(14), dp(12), dp(14), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
            setOnClickListener { connectToServer(server.url, persist = true) }
        }

        val name = TextView(this).apply {
            text = "${server.hostname} (${server.platform}) • v${server.version}"
            setTextColor(Color.parseColor("#EDF0ED"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
        }

        val detail = TextView(this).apply {
            text = "${server.url}${if (server.pinRequired) "  •  PIN locked" else ""}"
            setTextColor(Color.parseColor("#6EE7B7"))
            textSize = 12.5f
            typeface = Typeface.MONOSPACE
            setPadding(0, dp(3), 0, 0)
        }

        card.addView(name)
        card.addView(detail)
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
        val trimmed = list.take(6)
        val arr = JSONArray()
        trimmed.forEach { arr.put(it) }
        prefs.edit().putString("saved_servers", arr.toString()).apply()
    }

    private fun refreshSavedServersUi() {
        savedServersContainer.removeAllViews()
        val list = getSavedServers()
        if (list.isEmpty()) {
            val empty = TextView(this).apply {
                text = "No saved PCs yet."
                setTextColor(Color.parseColor("#6E7771"))
                textSize = 12.5f
            }
            savedServersContainer.addView(empty)
            return
        }
        for (url in list) {
            val row = TextView(this).apply {
                text = url
                setTextColor(Color.parseColor("#EDF0ED"))
                textSize = 13f
                typeface = Typeface.MONOSPACE
                background = pillBg("#171A1D", "#272C32", 8)
                setPadding(dp(12), dp(11), dp(12), dp(11))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = dp(6) }
                setOnClickListener { connectToServer(url, persist = true) }
            }
            savedServersContainer.addView(row)
        }
    }
}
