package id.codingsachet.mobile.ui.screens

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import id.codingsachet.mobile.BuildConfig
import id.codingsachet.mobile.Graph
import id.codingsachet.mobile.api.ModelStatus
import id.codingsachet.mobile.api.Provider
import id.codingsachet.mobile.api.Providers
import id.codingsachet.mobile.runtime.EngineVersions
import id.codingsachet.mobile.runtime.LogcatDump
import id.codingsachet.mobile.runtime.RuntimeState
import id.codingsachet.mobile.ui.LocalStrings
import id.codingsachet.mobile.ui.OcOptions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(onBack: () -> Unit, onLangChange: (String) -> Unit) {
    val s = LocalStrings.current
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val runtimeState by Graph.runtime.state.collectAsState()
    val serverLog by Graph.runtime.log.collectAsState()

    var provider by remember { mutableStateOf(Graph.prefs.active) }
    var baseUrl by remember { mutableStateOf(Graph.prefs.customBaseUrl) }
    val normalizedUrl = Providers.normalizeBaseUrl(baseUrl)
    val endpointValid = provider.id != "custom" || normalizedUrl != null
    var key by remember { mutableStateOf(Graph.prefs.keyFor(provider.id)) }
    var keyNote by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    var keepAwake by remember { mutableStateOf(Graph.prefs.keepAwake) }
    var noSeccomp by remember { mutableStateOf(Graph.prefs.noSeccomp) }
    var rootAccess by remember { mutableStateOf(Graph.prefs.rootAccess) }
    var engineVersion by remember { mutableStateOf(Graph.prefs.engineVersion) }
    var showReset by remember { mutableStateOf(false) }
    var installingTools by remember { mutableStateOf(false) }
    val toolLog = remember { mutableStateListOf<String>() }

    // The agent server's resolved workdir — /sdcard/coding-sachet on shared
    // storage, /root/work when storage is unavailable (shows which one is
    // actually in use instead of a hardcoded path).
    var workdir by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { workdir = Graph.api.workdir() }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        TopAppBar(
            title = { Text(s.settingsTitle) },
            navigationIcon = {
                IconButton(onClick = onBack) { Icon(Icons.Filled.ArrowBack, contentDescription = s.settingsTitle) }
            },
        )

        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            // ---- language ----
            SectionTitle(s.language)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    selected = Graph.prefs.lang == "id",
                    onClick = { Graph.prefs.lang = "id"; onLangChange("id") },
                    label = { Text("Bahasa Indonesia") },
                )
                FilterChip(
                    selected = Graph.prefs.lang == "en",
                    onClick = { Graph.prefs.lang = "en"; onLangChange("en") },
                    label = { Text("English") },
                )
            }

            // ---- provider ----
            SectionTitle(s.providerSection)
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Providers.ALL.forEach { p: Provider ->
                    FilterChip(
                        enabled = !checking,
                        selected = provider.id == p.id,
                        onClick = {
                            provider = Graph.prefs.resolveProvider(p.id)
                            Graph.prefs.provider = p.id
                            key = Graph.prefs.keyFor(p.id)
                            keyNote = null
                        },
                        label = { Text(p.label) },
                    )
                }
            }
            Text(
                "${provider.docsUrl.removePrefix("https://")}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(s.providerSwitchNote, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

            if (provider.id == "custom") {
                OutlinedTextField(
                    value = baseUrl,
                    onValueChange = { baseUrl = it; keyNote = null },
                    label = { Text(s.baseUrlLabel) },
                    placeholder = { Text("https://example.com/v1") },
                    enabled = !checking,
                    singleLine = true,
                    isError = baseUrl.isNotBlank() && normalizedUrl == null,
                    supportingText = { if (normalizedUrl == null) Text(s.baseUrlInvalid) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            // ---- api key ----
            SectionTitle(s.apiKeySection)
            OutlinedTextField(
                value = key,
                enabled = !checking,
                onValueChange = { key = it.trim(); keyNote = null },
                label = { Text("${s.apiKeyLabel} ${provider.label}") },
                placeholder = { Text(provider.keyPrefix + "…") },
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        if (provider.id == "custom") {
                            Graph.verify.cancel("custom")
                            Graph.prefs.customBaseUrl = normalizedUrl!!
                            provider = Graph.prefs.active
                        }
                        Graph.prefs.setKeyFor(provider.id, key)
                        keyNote = "OK"
                    },
                    enabled = key.isNotBlank() && endpointValid && !checking,
                ) { Text(s.save) }
                TextButton(
                    onClick = {
                        checking = true
                        val target = if (provider.id == "custom") provider.copy(baseUrl = normalizedUrl!!) else provider
                        scope.launch {
                            val r = Graph.api.validateKey(key, target)
                            checking = false
                            keyNote = if (r.isSuccess) s.keyOk else (s.apiKeyInvalid + " (" + r.exceptionOrNull()?.message + ")")
                        }
                    },
                    enabled = key.isNotBlank() && endpointValid && !checking,
                ) {
                    if (checking) CircularProgressIndicator(Modifier.width(16.dp), strokeWidth = 2.dp)
                    else Text(s.validateKey)
                }
                keyNote?.let { Text(it, Modifier.align(Alignment.CenterVertically), style = MaterialTheme.typography.labelMedium) }
            }

            // ---- json config (request body options) ----
            JsonConfigSection(engineVersion)

            // ---- server ----
            SectionTitle(s.serverSection)
            val stateLabel = when (runtimeState) {
                is RuntimeState.Running -> s.runtimeRunning + " (v" + (runtimeState as RuntimeState.Running).version + ")"
                is RuntimeState.Starting -> s.runtimeStarting
                is RuntimeState.Crashed -> s.runtimeCrashed
                is RuntimeState.Installing -> (runtimeState as RuntimeState.Installing).step
                else -> s.runtimeStopped
            }
            Text("${s.serverState}: $stateLabel", style = MaterialTheme.typography.bodyMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { Graph.runtime.startServer() }) { Text(s.serverStart) }
                TextButton(onClick = { Graph.runtime.stopServer() }) { Text(s.serverStopLabel) }
                TextButton(onClick = { Graph.runtime.restartServer() }) { Text(s.serverRestart) }
            }

            SwitchRow(
                label = s.keepAwake,
                hint = s.keepAwakeHint,
                checked = keepAwake,
                onChange = {
                    keepAwake = it
                    Graph.prefs.keepAwake = it
                },
            )
            SwitchRow(
                label = s.noSeccomp,
                hint = s.noSeccompHint,
                checked = noSeccomp,
                onChange = {
                    noSeccomp = it
                    Graph.prefs.noSeccomp = it
                },
            )
            // Chat engine is OpenCode; this selects its bundled version.
            Text(s.engineOc, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.primary)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                EngineVersions.SUPPORTED.forEach { version ->
                    FilterChip(
                        selected = engineVersion == version,
                        onClick = {
                            if (engineVersion != version) {
                                Graph.prefs.engineVersion = version
                                engineVersion = version
                                if (!EngineVersions.supportsSampling(version)) {
                                    Graph.prefs.requestOptions = ""
                                    Graph.prefs.schemeId = id.codingsachet.mobile.ui.RequestOptions.presetId("", Graph.prefs.schemePrompt)
                                }
                                if (runtimeState is RuntimeState.Running || runtimeState is RuntimeState.Starting || runtimeState is RuntimeState.Crashed) {
                                    Graph.runtime.restartServer()
                                }
                            }
                        },
                        label = { Text("OpenCode $version") },
                    )
                }
            }
            Text(
                if (runtimeState is RuntimeState.Running) {
                    val active = (runtimeState as RuntimeState.Running).engineVersion ?: "?"
                    if (Graph.prefs.lang == "en") "Selected: $engineVersion · Active: $active" else "Dipilih: $engineVersion · Aktif: $active"
                } else if (Graph.prefs.lang == "en") "Selected engine: $engineVersion (applies when the server starts)"
                else "Engine dipilih: $engineVersion (berlaku saat server dimulai)",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            val engineCompatibilityError = EngineVersions.compatibilityError(
                engineVersion,
                provider.apiEndpoint == "/v1/responses",
            )
            if (engineCompatibilityError != null) {
                Text(
                    if (Graph.prefs.lang == "en") "XingChi requires OpenCode 2.4.2 (Responses API). Switch engines before chatting."
                    else engineCompatibilityError,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            Text(s.engineOcHint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            // Only offered when a su binary is present — toggling it on a
            // non-rooted phone would be a dead switch.
            if (Graph.runtime.hasSu()) {
                SwitchRow(
                    label = s.rootAccess,
                    hint = s.rootAccessHint,
                    checked = rootAccess,
                    onChange = {
                        rootAccess = it
                        Graph.prefs.rootAccess = it
                    },
                )
            }
            TextButton(onClick = {
                runCatching {
                    context.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}")))
                }
            }) { Text(s.batteryOptimization) }

            // ---- dev tools ----
            SectionTitle(s.devTools)
            Text(s.devToolsHint, style = MaterialTheme.typography.bodySmall)
            if (installingTools) {
                Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
                    Column(Modifier.padding(8.dp)) {
                        toolLog.takeLast(14).forEach { Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, maxLines = 1) }
                    }
                }
            }
            Button(
                onClick = {
                    installingTools = true
                    toolLog.clear()
                    scope.launch {
                        val code = Graph.runtime.installDevTools { line ->
                            scope.launch { toolLog.add(line.take(120)) }
                        }
                        toolLog.add("exit=$code")
                        installingTools = false
                    }
                },
                enabled = !installingTools,
            ) { if (installingTools) CircularProgressIndicator(Modifier.width(16.dp), strokeWidth = 2.dp) else Text(s.devTools) }

            // ---- server log ----
            SectionTitle(s.serverLog)
            Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
                Column(Modifier.padding(8.dp)) {
                    if (serverLog.isEmpty()) {
                        Text("—", style = MaterialTheme.typography.labelSmall)
                    } else {
                        serverLog.takeLast(30).forEach {
                            Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, maxLines = 2)
                        }
                    }
                }
            }

            // ---- logcat dump (the app's debug log, owner-defined) ----
            SectionTitle(s.logcatSection)
            Text(s.logcatHint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            var dumping by remember { mutableStateOf(false) }
            var dump by remember { mutableStateOf<LogcatDump.Result?>(null) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(
                    onClick = {
                        dumping = true
                        // Server label embedded in the dump header (T-ML25) —
                        // read once at click time, off the composition path.
                        val serverLine = when (val st = Graph.runtime.state.value) {
                            is RuntimeState.Running -> "berjalan (v${st.version})"
                            is RuntimeState.Starting -> "menyala"
                            is RuntimeState.Crashed -> "mati (crash)"
                            is RuntimeState.Installing -> "memasang (${st.step})"
                            is RuntimeState.InstallFailed -> "pemasangan gagal"
                            RuntimeState.NotInstalled -> "belum terpasang"
                            RuntimeState.Stopped -> "berhenti"
                        }
                        scope.launch {
                            // In-app server-log ring buffer (T-ML27 P4): the
                            // logcat buffer can silently drop our own lines,
                            // so the dump carries this pruning-proof copy too.
                            val panel = Graph.runtime.log.value.takeLast(300)
                            dump = withContext(Dispatchers.IO) { LogcatDump.dump(context, serverLine, panel) }
                            dumping = false
                        }
                    },
                    enabled = !dumping,
                ) {
                    if (dumping) CircularProgressIndicator(Modifier.width(16.dp), strokeWidth = 2.dp)
                    else Text(s.logcatDump)
                }
                dump?.file?.let { f ->
                    TextButton(onClick = { LogcatDump.share(context, f) }) { Text(s.logcatShare) }
                }
            }
            dump?.let { r ->
                when {
                    r.error != null -> Text("${s.logcatFailed}: ${r.error}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    r.lines.isEmpty() -> Text(s.logcatEmpty, style = MaterialTheme.typography.bodySmall)
                    else -> {
                        Text("${r.lines.size} ${s.logcatLinesUnit} · ${r.file?.absolutePath ?: "—"}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (r.trimmed) Text(s.logcatTrimmed, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                        Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
                            Column(Modifier.padding(8.dp)) {
                                r.lines.takeLast(15).forEach {
                                    Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, maxLines = 2)
                                }
                            }
                        }
                    }
                }
            }

            // ---- reset ----
            SectionTitle(s.resetRuntime)
            Button(onClick = { showReset = true }, colors = androidx.compose.material3.ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
            )) { Text(s.resetRuntime) }

            // ---- about ----
            SectionTitle(s.about)
            Text("Coding Sachet ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodyMedium)
            Text("${s.gateway}: ${provider.label} — ${provider.baseUrl}", style = MaterialTheme.typography.bodySmall)
            Providers.ALL.filter { it.id != provider.id }.forEach { other ->
                Text("${other.label}: ${other.baseUrl}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Text("${s.workdirLabel}: ${workdir ?: "…"}", style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(24.dp))
        }
    }

    if (showReset) {
        AlertDialog(
            onDismissRequest = { showReset = false },
            title = { Text(s.resetRuntime) },
            text = { Text(s.resetRuntimeConfirm) },
            confirmButton = {
                TextButton(onClick = {
                    Graph.runtime.resetRuntime()
                    showReset = false
                }) { Text(s.delete) }
            },
            dismissButton = { TextButton(onClick = { showReset = false }) { Text(s.cancel) } },
        )
    }
}

@Composable
private fun SectionTitle(t: String) {
    Text(t, style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.primary)
}

/** Supported model options, task presets and independent Plan/Build models. */
@Composable
private fun JsonConfigSection(engineVersion: String) {
    val s = LocalStrings.current
    val json = remember { Json { ignoreUnknownKeys = true } }
    val samplingSupported = EngineVersions.supportsSampling(engineVersion)
    val storedOptions = Graph.prefs.requestOptions.takeIf { samplingSupported }.orEmpty()

    LaunchedEffect(engineVersion) {
        if (!samplingSupported && Graph.prefs.requestOptions.isNotBlank()) {
            Graph.prefs.requestOptions = ""
            Graph.prefs.schemeId = id.codingsachet.mobile.ui.RequestOptions.presetId("", Graph.prefs.schemePrompt)
        }
    }

    fun storedField(pref: String, name: String): String {
        val raw = pref
        if (raw.isBlank()) return ""
        val o = runCatching { json.parseToJsonElement(raw) }.getOrNull() as? JsonObject ?: return ""
        return when (val v = o[name]) {
            null -> ""
            is JsonPrimitive -> v.content
            is JsonArray -> v.joinToString("\n") { (it as? JsonPrimitive)?.content ?: "" }
            else -> v.toString()
        }
    }

    var optTemp by remember(engineVersion) { mutableStateOf(storedField(storedOptions, "temperature")) }
    var optTopP by remember(engineVersion) { mutableStateOf(storedField(storedOptions, "top_p")) }
    var optMaxTok by remember(engineVersion) { mutableStateOf(storedField(storedOptions, "max_tokens")) }
    var storedRaw by remember(engineVersion) { mutableStateOf(storedOptions) }
    var storedPrompt by remember { mutableStateOf(Graph.prefs.schemePrompt) }
    val legacyError = runCatching { id.codingsachet.mobile.ui.RequestOptions.parse(storedRaw) }.exceptionOrNull()?.message
    // Engine aktif: oc satu-satunya (Pi & legacy dihapus). Seksi dual-model
    // selalu tampil.

    // Selector dual-model engine oc — persist langsung saat dipilih (tanpa
    // tombol Simpan); preview di bawah dibangun dari builder yang SAMA
    // dengan yang dikirim ChatEngine, jadi yang terlihat = yang terkirim.
    var ocOrch by remember { mutableStateOf(Graph.prefs.ocOrchestrator) }
    var ocExec by remember { mutableStateOf(Graph.prefs.ocExecutor) }
    var ocProvider by remember { mutableStateOf(Graph.prefs.ocProvider) }
    var ocSheet by remember { mutableStateOf<String?>(null) } // "orch" | "exec" saat sheet terbuka (engine oc)
    var savedNote by remember { mutableStateOf<String?>(null) }
    var reasoningRevision by remember { mutableStateOf(0) }

    fun reasoningOptions(): JsonObject {
        // Reading the revision makes an immediately saved selection refresh the preview.
        reasoningRevision
        val dual = OcOptions.build(Graph.prefs.active.id, ocProvider, ocOrch, ocExec)?.get("oc")?.jsonObject
        val plan = dual?.get("orchestrator")?.jsonPrimitive?.content ?: Graph.prefs.model
        val build = dual?.get("executor")?.jsonPrimitive?.content ?: plan
        return Graph.prefs.reasoningOptions(plan, build)
    }

    /** Validate the structured fields; null + the first offending label. */
    fun validateStructured(): String? {
        fun chk(value: String, min: Double, max: Double, int: Boolean): Boolean {
            if (value.isBlank()) return true
            val d = if (int) value.trim().toLongOrNull()?.toDouble() else value.trim().toDoubleOrNull()
            return d != null && d in min..max
        }
        if (!chk(optTemp, 0.0, 2.0, false)) return s.optTemperature
        if (!chk(optTopP, 0.0, 1.0, false)) return s.optTopP
        if (!chk(optMaxTok, 1.0, 9007199254740991.0, true)) return s.optMaxTokens
        return null
    }

    fun buildStructured(): JsonObject {
        val invalid = validateStructured()
        if (invalid != null) return buildJsonObject { } // caller shows the error
        return buildJsonObject {
            optTemp.trim().toDoubleOrNull()?.let { put("temperature", JsonPrimitive(it)) }
            optTopP.trim().toDoubleOrNull()?.let { put("top_p", JsonPrimitive(it)) }
            optMaxTok.trim().toLongOrNull()?.let { put("max_tokens", JsonPrimitive(it)) }
        }
    }

    /** The structured object + the "oc" dual-model section — one builder
     *  with ChatEngine (preview = wire). Engine oc satu-satunya, jadi seksi
     *  oc SELALU ikut (audit #2: preview lama hanya menggabung seksi "pi"
     *  yang sudah tidak pernah dikirim). */
    fun buildMerged(): Pair<JsonObject?, String?> {
        validateStructured()?.let { return null to it }
        return runCatching {
            id.codingsachet.mobile.ui.RequestOptions.build(buildStructured().toString(), Graph.prefs.active.id, ocProvider, ocOrch, ocExec, reasoningOptions())
        }.fold({ it to null }, { null to it.message })
    }

    val (preview, error) = buildMerged()
    val pretty = remember(preview) {
        preview?.let { runCatching { Json { prettyPrint = true }.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), it) }.getOrDefault("{}") } ?: ""
    }

    // Ready-made scheme templates (T-ML28 #1, owner order: "template siap
    // pakai konfigurasi json untuk beragam skema"): one tap fills the
    // structured fields AND pins the scheme's system prompt. Swapping is
    // per-request — NO server reset is needed (validated against the code
    // path: ChatEngine reads these prefs at send time; the agent server
    // applies options + systemPrompt on every /api/chat body and strips
    // agent-owned keys).
    val draft = buildStructured().toString()
    val schemeId = if (error != null || legacyError != null) id.codingsachet.mobile.ui.Schemes.CUSTOM_ID
        else id.codingsachet.mobile.ui.RequestOptions.presetId(draft, storedPrompt)
    val unsaved = error != null || runCatching {
        id.codingsachet.mobile.ui.RequestOptions.parse(storedRaw) != buildStructured()
    }.getOrDefault(true)

    fun applyScheme(sc: id.codingsachet.mobile.ui.Scheme) {
        Graph.prefs.schemeId = sc.id
        Graph.prefs.requestOptions = id.codingsachet.mobile.ui.Schemes.storedOptions(sc)
        // T-ML70: template skema TIDAK lagi menyentuh konfigurasi dual-model
        // (footgun lama: applyScheme diam-diam mengosongkan JSON tambahan
        // tempat kunci "pi" dulu hidup — akar insiden "switch tidak jalan").
        Graph.prefs.schemePrompt = id.codingsachet.mobile.ui.Schemes.storedPrompt(sc)
        storedRaw = Graph.prefs.requestOptions
        storedPrompt = Graph.prefs.schemePrompt
        // Reflect the stored template into the editor fields.
        optTemp = storedField(Graph.prefs.requestOptions, "temperature")
        optTopP = storedField(Graph.prefs.requestOptions, "top_p")
        optMaxTok = storedField(Graph.prefs.requestOptions, "max_tokens")
        savedNote = s.jsonSaved
    }

    SectionTitle(s.jsonConfigSection)
    Text(s.jsonConfigHint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (!samplingSupported) {
        Text(
            if (Graph.prefs.lang == "en") "OpenCode $engineVersion uses native model defaults; sampling overrides are disabled and cleared."
            else "OpenCode $engineVersion memakai bawaan model; opsi sampling dinonaktifkan dan dikosongkan.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }

    Text(s.schemeSection, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.primary)
    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.horizontalScroll(rememberScrollState()),
    ) {
        id.codingsachet.mobile.ui.Schemes.ALL.forEach { sc ->
            FilterChip(
                selected = schemeId == sc.id,
                onClick = { applyScheme(sc) },
                label = { Text(if (Graph.prefs.lang == "en") sc.labelEn else sc.labelId) },
            )
        }
    }
    Text(s.schemeHint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (schemeId == id.codingsachet.mobile.ui.Schemes.CUSTOM_ID || legacyError != null)
        Text(if (Graph.prefs.lang == "en") "Custom" else "Kustom")
    if (legacyError != null) {
        Text(if (Graph.prefs.lang == "en") "Saved configuration needs updating: $legacyError. Original JSON is preserved until you save or select a preset."
            else "Konfigurasi tersimpan perlu diperbarui: $legacyError. JSON asli dipertahankan sampai Anda menyimpan atau memilih preset.", color = MaterialTheme.colorScheme.error)
        Text(storedRaw, fontFamily = FontFamily.Monospace)
    }

    val numKeyboard = KeyboardOptions(keyboardType = KeyboardType.Number)
    OutlinedTextField(value = optTemp, onValueChange = { optTemp = it; savedNote = null },
        label = { Text(s.optTemperature) }, singleLine = true, isError = validateStructured() == s.optTemperature,
        enabled = samplingSupported, keyboardOptions = numKeyboard, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(value = optTopP, onValueChange = { optTopP = it; savedNote = null },
        label = { Text(s.optTopP) }, singleLine = true,
        enabled = samplingSupported, keyboardOptions = numKeyboard, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(value = optMaxTok, onValueChange = { optMaxTok = it; savedNote = null },
        label = { Text(s.optMaxTokens) }, singleLine = true,
        enabled = samplingSupported, keyboardOptions = numKeyboard, modifier = Modifier.fillMaxWidth())

    // T-ML70 (owner order: "kolom opsi model selectable orchestrator &
    // executor di settings"): selector dual-model engine oc — pilihan
    // dipersist langsung; baris preview di bawah membuktikan kunci "oc"
    // benar-benar akan terkirim. Opsi pertama tiap selector = mode non-aktif.
    // Engine oc satu-satunya → seksi selalu tampil.
    SectionTitle(s.ocDualModelSection)
    Text(s.ocDualModelHint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (ocProvider.isNotBlank() && ocProvider != Graph.prefs.active.id) {
        Text(s.dualProviderNote, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
    DualModelRow(
        label = s.dualOrchestrator,
        value = ocOrch.ifBlank { s.dualOrchestratorChatModel },
        selected = ocOrch.isNotBlank(),
        onClick = { ocSheet = "orch" },
    )
    DualModelRow(
        label = s.dualExecutor,
        value = ocExec.ifBlank { s.dualExecutorOff },
        selected = ocExec.isNotBlank(),
        onClick = { ocSheet = "exec" },
    )
    val reasoningDual = OcOptions.build(Graph.prefs.active.id, ocProvider, ocOrch, ocExec)?.get("oc")?.jsonObject
    val reasoningPlan = reasoningDual?.get("orchestrator")?.jsonPrimitive?.content ?: Graph.prefs.model
    val reasoningBuild = reasoningDual?.get("executor")?.jsonPrimitive?.content ?: reasoningPlan
    Text("Plan · $reasoningPlan", style = MaterialTheme.typography.labelMedium)
    id.codingsachet.mobile.ui.components.ReasoningControls(reasoningPlan, onChanged = { reasoningRevision++ })
    if (reasoningBuild != reasoningPlan) {
        Text("Build · $reasoningBuild", style = MaterialTheme.typography.labelMedium)
        id.codingsachet.mobile.ui.components.ReasoningControls(reasoningBuild, onChanged = { reasoningRevision++ })
    }
    ocSheet?.let { which ->
        OcModelSheet(
            isExecutor = which == "exec",
            current = if (which == "exec") ocExec else ocOrch,
            onPick = { m ->
                if (which == "exec") {
                    Graph.prefs.ocExecutor = m
                    ocExec = m
                } else {
                    Graph.prefs.ocOrchestrator = m
                    ocOrch = m
                }
                Graph.prefs.ocProvider = Graph.prefs.active.id
                ocProvider = Graph.prefs.active.id
                ocSheet = null
            },
            onDismiss = { ocSheet = null },
        )
    }
    // ---- akhir seksi dual-model engine oc ----

    // Live preview of the exact object that will be merged into the request.
    Text(s.jsonPreview, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    if (unsaved) Text(if (Graph.prefs.lang == "en") "Draft — save to apply sampling changes" else "Draf — simpan untuk menerapkan perubahan sampling")
    val chatModel = Graph.prefs.model
    val effectiveOc = OcOptions.build(Graph.prefs.active.id, ocProvider, ocOrch, ocExec)?.get("oc")?.jsonObject
    val planModel = effectiveOc?.get("orchestrator")?.jsonPrimitive?.content ?: chatModel
    val buildModel = effectiveOc?.get("executor")?.jsonPrimitive?.content ?: planModel
    Text("Plan: $planModel\nBuild: $buildModel")
    if (storedPrompt.isNotBlank()) Text(storedPrompt, style = MaterialTheme.typography.bodySmall)
    if (unsaved && legacyError == null) {
        Text(if (Graph.prefs.lang == "en") "Saved request options" else "Opsi request tersimpan")
        Text(runCatching { id.codingsachet.mobile.ui.RequestOptions.build(storedRaw, Graph.prefs.active.id, ocProvider, ocOrch, ocExec, reasoningOptions()).toString() }
            .getOrElse { it.message.orEmpty() }, fontFamily = FontFamily.Monospace)
    }
    Surface(shape = RoundedCornerShape(8.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
        Text(
            error?.let { "✗ $it — ${s.jsonInvalid}" } ?: (if (preview != null && preview.keys.isEmpty()) "—" else pretty),
            Modifier.padding(8.dp).fillMaxWidth(),
            fontFamily = FontFamily.Monospace,
            style = MaterialTheme.typography.labelSmall,
            color = if (error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
        )
    }

    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.horizontalScroll(rememberScrollState())) {
        Button(
            onClick = {
                val (merged, err) = buildMerged()
                if (err == null && merged != null) {
                    // Structured fields are stored here; the dual-model
                    // selectors persist on pick (T-ML70).
                    Graph.prefs.requestOptions = json.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), buildStructured())
                    storedRaw = Graph.prefs.requestOptions
                    Graph.prefs.schemeId = id.codingsachet.mobile.ui.RequestOptions.presetId(storedRaw, storedPrompt)
                    savedNote = s.jsonSaved
                }
            },
            enabled = error == null && samplingSupported,
        ) { Text(s.save) }
        TextButton(onClick = {
            optTemp = ""; optTopP = ""; optMaxTok = ""
            Graph.prefs.requestOptions = ""
            storedRaw = ""
            Graph.prefs.schemeId = id.codingsachet.mobile.ui.Schemes.DEFAULT_ID
            Graph.prefs.schemePrompt = ""
            storedPrompt = ""
            savedNote = s.jsonSaved
        }) { Text(s.jsonReset) }
        TextButton(onClick = {
            ocOrch = ""; ocExec = ""; ocProvider = ""
            Graph.prefs.ocOrchestrator = ""; Graph.prefs.ocExecutor = ""; Graph.prefs.ocProvider = ""
        }) { Text(if (Graph.prefs.lang == "en") "Reset models" else "Reset model") }
        savedNote?.let { Text(it, Modifier.align(Alignment.CenterVertically), style = MaterialTheme.typography.labelMedium) }
    }
}

/** T-ML70: satu baris selector dual-model (orchestrator/executor) — klik
 *  membuka sheet pemilihan model dari provider aktif. */
@Composable
private fun DualModelRow(label: String, value: String, selected: Boolean, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (selected) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.labelMedium)
                Text(value, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            }
            Text("›", style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** T-ML70: sheet pemilih model orchestrator/executor — daftar model dari
 *  provider AKTIF (batas v1: satu provider per run), dengan pencarian dan
 *  baris non-aktif di paling atas. Pilihan dipersist oleh caller. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun OcModelSheet(isExecutor: Boolean, current: String, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val s = LocalStrings.current
    val provider = Graph.prefs.active
    var models by remember { mutableStateOf<List<String>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    var attempt by remember { mutableStateOf(0) }

    LaunchedEffect(attempt) {
        models = null
        error = null
        Graph.api.models(Graph.prefs.apiKey, provider)
            .onSuccess { models = it }
            .onFailure { error = it.message }
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                if (isExecutor) s.dualExecutor else s.dualOrchestrator,
                style = MaterialTheme.typography.titleMedium,
            )
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text(s.modelSearch) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            when {
                error != null -> Column {
                    Text("${s.modelFetchError}: $error", color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { attempt++ }) { Text(s.retry) }
                }
                models == null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CircularProgressIndicator(Modifier.width(18.dp), strokeWidth = 2.dp)
                    Text(s.modelFetching)
                }
                else -> LazyColumn(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
                    item {
                        PiModelRow(
                            label = if (isExecutor) s.dualExecutorOff else s.dualOrchestratorChatModel,
                            sub = "",
                            selected = current.isBlank(),
                            onPick = { onPick("") },
                        )
                    }
                    val filtered = models!!.filter { it.contains(query, ignoreCase = true) }
                    items(filtered) { m ->
                        PiModelRow(
                            label = m,
                            sub = if (ModelStatus.isFree(provider, m)) s.modelFreeBadge else "",
                            selected = m == current,
                            onPick = { onPick(m) },
                        )
                    }
                }
            }
        }
    }
}

/** T-ML70: satu baris model di sheet — nama + badge gratis (status live
 *  tersimpan), cek untuk pilihan saat ini. */
@Composable
private fun PiModelRow(label: String, sub: String, selected: Boolean, onPick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = if (selected) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent,
        modifier = Modifier.fillMaxWidth().clickable(onClick = onPick),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.bodyMedium)
                if (sub.isNotBlank()) {
                    Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                }
            }
            if (selected) Text("✓", style = MaterialTheme.typography.titleMedium)
        }
    }
}

@Composable
private fun SwitchRow(label: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyMedium)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}
