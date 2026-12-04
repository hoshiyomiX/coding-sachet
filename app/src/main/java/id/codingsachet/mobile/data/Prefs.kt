package id.codingsachet.mobile.data

import android.content.Context
import android.content.SharedPreferences
import id.codingsachet.mobile.api.Provider
import id.codingsachet.mobile.api.Providers
import id.codingsachet.mobile.runtime.EngineVersions

/** Small preference store. The API keys live in app-private storage only. */
class Prefs(ctx: Context) {
    private val sp: SharedPreferences = ctx.getSharedPreferences("sachet", Context.MODE_PRIVATE)

    init {
        val legacyProvider = sp.getString("ocProvider", "").orEmpty()
        if (legacyProvider.isNotBlank() && !sp.contains("ocOrchestrator.$legacyProvider")) {
            sp.edit()
                .putString("ocOrchestrator.$legacyProvider", sp.getString("ocOrchestrator", ""))
                .putString("ocExecutor.$legacyProvider", sp.getString("ocExecutor", ""))
                .apply()
        }
    }

    /** The active provider: "ngodeai" (default), "apinex", "nvidia" or "seek". */
    var provider: String
        get() = sp.getString("provider", DEFAULT_PROVIDER) ?: DEFAULT_PROVIDER
        set(v) = sp.edit().putString("provider", v).apply()

    fun resolveProvider(id: String): Provider = Providers.byId(id).let {
        if (it.id == "custom") it.copy(baseUrl = customBaseUrl) else it
    }

    val active: Provider get() = resolveProvider(provider)

    var customBaseUrl: String
        get() = sp.getString("customBaseUrl", "") ?: ""
        set(v) {
            val normalized = requireNotNull(Providers.normalizeBaseUrl(v)) { "Invalid base URL" }
            if (normalized != customBaseUrl) {
                sp.edit().putString("customBaseUrl", normalized)
                    .remove("model.custom").remove("status.custom")
                    .putString("ocOrchestrator.custom", "")
                    .putString("ocExecutor.custom", "").apply()
                id.codingsachet.mobile.api.ModelStatus.clear("custom")
                id.codingsachet.mobile.api.GatewayStatus.mark("custom", live = false)
            }
        }

    // ---- per-provider API keys ----

    fun keyFor(providerId: String): String =
        sp.getString("key.$providerId", "") ?: ""

    fun setKeyFor(providerId: String, v: String) =
        sp.edit().putString("key.$providerId", v).apply()

    /** Key of the active provider (used by chat + model list). */
    var apiKey: String
        get() = keyFor(provider)
        set(v) = setKeyFor(provider, v)

    // ---- per-provider models ----

    fun modelFor(providerId: String): String =
        sp.getString("model.$providerId", "")?.ifBlank { null }
            ?: Providers.byId(providerId).defaultModel

    fun setModelFor(providerId: String, v: String) =
        sp.edit().putString("model.$providerId", v).apply()

    /** Model of the active provider. */
    var model: String
        get() = modelFor(provider)
        set(v) = setModelFor(provider, v)

    /** T-ML72: orchestrator efektif engine aktif — bila prefs dual-model
     *  kosong (belum pernah diatur), jatuh ke model chat aktif supaya top
     *  bar selalu menampilkan model yang benar-benar memimpin putaran
     *  pertama. */
    val orchestratorEffective: String
        get() = ocOrchestrator.ifBlank { model }

    /** T-ML72: executor efektif engine aktif — blank = single-model
     *  (executor nonaktif, orchestrator memimpin semua putaran). */
    val executorEffective: String
        get() = ocExecutor

    /** "id" (default) or "en" */
    var lang: String
        get() = sp.getString("lang", "id") ?: "id"
        set(v) = sp.edit().putString("lang", v).apply()

    var serverPort: Int
        get() = sp.getInt("serverPort", DEFAULT_PORT)
        set(v) = sp.edit().putInt("serverPort", v).apply()

    var runtimeReady: Boolean
        get() = sp.getBoolean("runtimeReady", false)
        set(v) = sp.edit().putBoolean("runtimeReady", v).apply()

    /** OpenCode engine explicitly selected in Settings. */
    var engineVersion: String
        get() = sp.getString("engineVersion", EngineVersions.DEFAULT)
            ?.takeIf { EngineVersions.isSupported(it) } ?: EngineVersions.DEFAULT
        set(v) {
            require(EngineVersions.isSupported(v)) { "Versi OpenCode tidak didukung: $v" }
            sp.edit().putString("engineVersion", v).apply()
        }

    /** Compatibility mode for devices where proot traps crash with seccomp issues. */
    var noSeccomp: Boolean
        get() = sp.getBoolean("noSeccomp", false)
        set(v) = sp.edit().putBoolean("noSeccomp", v).apply()

    /** Engine utama /api/chat: OpenCode (oc-bridge.js) — SATU-SATUNYA
     *  engine. Pref ini tinggal compatibility shim; server membaca env
     *  SACHET_ENGINE=oc yang kini konstan. */
    var engineOc: Boolean
        get() = sp.getBoolean("engineOc", true)
        set(v) = sp.edit().putBoolean("engineOc", v).apply()

    // T-ML70 (oc): konfigurasi dual-model engine OpenCode — kunci "oc" di
    // options /api/chat, dibangun OcOptions.build bersama preview Settings.
    /** Model orchestrator (perencana + putaran tool) untuk engine oc.
     *  Blank = model chat aktif. */
    var ocOrchestrator: String
        get() = sp.getString("ocOrchestrator.$provider", null)
            ?: if (sp.getString("ocProvider", "") == provider) sp.getString("ocOrchestrator", "") ?: "" else ""
        set(v) = sp.edit().putString("ocOrchestrator.$provider", v).apply()

    /** Model executor (mengambil alih setelah putaran tool pertama) untuk
     *  engine oc. Blank = single model. */
    var ocExecutor: String
        get() = sp.getString("ocExecutor.$provider", null)
            ?: if (sp.getString("ocProvider", "") == provider) sp.getString("ocExecutor", "") ?: "" else ""
        set(v) = sp.edit().putString("ocExecutor.$provider", v).apply()

    /** Provider tempat kedua model di atas dipilih — oc hanya aktif bila
     *  sama dengan provider aktif (batas v1: satu provider per run). */
    var ocProvider: String
        get() = if (sp.contains("ocOrchestrator.$provider") || sp.contains("ocExecutor.$provider")) provider
            else sp.getString("ocProvider", "") ?: ""
        set(v) = sp.edit().putString("ocProvider", v).apply()

    /** Migrasi paksa default oc (owner: "timpa semua") sudah berjalan — sekali
     *  seumur instalasi, setelah itu pilihan user dihormati. */
    var ocDefaultsForced: Boolean
        get() = sp.getBoolean("ocDefaultsForced", false)
        set(v) = sp.edit().putBoolean("ocDefaultsForced", v).apply()

    /** Rooted phones: run the server via su and expose /device in the
     *  file explorer. Only honored when a su binary is actually present. */
    var rootAccess: Boolean
        get() = sp.getBoolean("rootAccess", false)
        set(v) = sp.edit().putBoolean("rootAccess", v).apply()

    var keepAwake: Boolean
        get() = sp.getBoolean("keepAwake", true)
        set(v) = sp.edit().putBoolean("keepAwake", v).apply()

    var onboardingDone: Boolean
        get() = sp.getBoolean("onboardingDone", false)
        set(v) = sp.edit().putBoolean("onboardingDone", v).apply()

    /** Version code of the app that last wrote the agent-server files into the rootfs. */
    var serverFilesVersion: Int
        get() = sp.getInt("serverFilesVersion", 0)
        set(v) = sp.edit().putInt("serverFilesVersion", v).apply()

    /**
     * Saved model options passed through OpenCode. Only temperature, top_p,
     * max_tokens are supported. Blank preserves engine/model defaults.
     * Legacy JSON is retained until explicitly replaced; invalid options block sending.
     */
    var requestOptions: String
        get() = sp.getString("requestOptions", "") ?: ""
        set(v) = sp.edit().putString("requestOptions", v).apply()

    /** Scoped by engine, endpoint and model; changing roles never copies overrides. */
    fun reasoningFor(model: String): kotlinx.serialization.json.JsonObject {
        val raw = sp.getString(reasoningKey(model), "{}") ?: "{}"
        return kotlinx.serialization.json.Json.parseToJsonElement(raw) as? kotlinx.serialization.json.JsonObject
            ?: error("Invalid saved reasoning for $model")
    }

    fun setReasoningFor(model: String, options: kotlinx.serialization.json.JsonObject) {
        sp.edit().putString(reasoningKey(model), options.toString()).apply()
    }

    private fun reasoningKey(model: String): String = "reasoning." +
        listOf(engineVersion, provider, active.baseUrl, model).joinToString("") { "${it.length}:$it" }

    fun reasoningOptions(plan: String, build: String): kotlinx.serialization.json.JsonObject =
        id.codingsachet.mobile.ui.ModelReasoning.build(engineVersion,
            listOf(plan, build).distinct().associateWith { reasoningFor(it) })

    // T-ML70 (owner order: default dual-model aktif + selector di Settings,
    // kolom "JSON tambahan" dipensiunkan). Konfigurasi dual-model engine oc
    // kini field first-class — ChatEngine membangun kunci "oc" dari sini;
    // validasi provider sama terjadi di OcOptions.build.

    /** Id of the active ready-made scheme (T-ML28: Schemes.ALL — "coding"
     *  is the default and means the plain coding agent, no overrides). */
    var schemeId: String
        get() = sp.getString("schemeId", "coding") ?: "coding"
        set(v) = sp.edit().putString("schemeId", v).apply()

    /** System prompt pinned by the active scheme (blank = stock OpenCode
     *  instructions). Sent per request — swapping never needs a
     *  server reset. */
    var schemePrompt: String
        get() = sp.getString("schemePrompt", "") ?: ""
        set(v) = sp.edit().putString("schemePrompt", v).apply()

    /** Last workdir the agent server reported via /health
     *  (/sdcard/coding-sachet, or /root/work when shared storage is
     *  unavailable). Cached by RuntimeController so the project-folder
     *  path can be built without a round trip. */
    var workdirHint: String
        get() = sp.getString("workdirHint", "") ?: ""
        set(v) = sp.edit().putString("workdirHint", v).apply()

    /** Id of the chat session the user had open last. Restored on launch so
     *  closing the app (or a process death) never loses the current chat. */
    var lastSessionId: String
        get() = sp.getString("lastSessionId", "") ?: ""
        set(v) = sp.edit().putString("lastSessionId", v).apply()

    // ---- live model-verification results (T-ML26) ----

    /** Persisted [id.codingsachet.mobile.api.ModelStatus] JSON per provider
     *  (blank = never swept). Written by the ModelVerify coordinator. */
    fun statusJson(providerId: String): String =
        sp.getString("status.$providerId", "") ?: ""

    fun setStatusJson(providerId: String, v: String) =
        sp.edit().putString("status.$providerId", v).apply()

    companion object {
        const val DEFAULT_PORT = 8765
        const val DEFAULT_PROVIDER = "ngodeai"
    }
}
