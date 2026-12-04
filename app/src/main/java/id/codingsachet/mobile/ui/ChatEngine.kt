package id.codingsachet.mobile.ui

import id.codingsachet.mobile.Graph
import id.codingsachet.mobile.Logx
import id.codingsachet.mobile.api.AgentApi
import id.codingsachet.mobile.api.ChatTrace
import id.codingsachet.mobile.api.GatewayStatus
import id.codingsachet.mobile.data.Msg
import id.codingsachet.mobile.data.Session
import id.codingsachet.mobile.data.ToolCall
import id.codingsachet.mobile.data.snapshotSession
import id.codingsachet.mobile.data.upsertEngineMessage
import id.codingsachet.mobile.api.Provider
import id.codingsachet.mobile.runtime.RuntimeState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call

/** One expandable tool card in the chat. */
data class ToolCardUi(
    val id: String,
    val name: String,
    val args: String,
    val output: String? = null,
    val ok: Boolean? = null,   // null = no explicit completion status
    /** No result AND no live run in flight for this call (T-ML31 P2-7):
     *  an interrupted round (e.g. server killed mid-tool) — rendered
     *  "terputus…", never "berjalan…". */
    val interrupted: Boolean = false,
    val metadata: JsonObject? = null,
    val data: JsonElement? = null,
    val nativeId: String = id,
    val messageId: String? = null,
)

/** What is being streamed right now, below the persisted history. */
data class LiveTurn(
    val stage: String? = null,
    val historyRevision: Long = 0,
    val queued: Boolean = false,
    val thinking: String = "",
    val text: String = "",
    val cards: List<ToolCardUi> = emptyList(),
    val error: String? = null,
    val busy: Boolean = true,
    /** Set while the agent server waits out the gateway rate limit
     *  (client-side 15 RPM cap or a 429 backoff) — seconds remaining. */
    val waiting: Int? = null,
    /** Set while the agent server retries the gateway connect with a fresh
     *  budget (cold VPN path) — the retry attempt number. */
    val reconnect: Int? = null,
    /** Total attempts of the retry round in flight (T-ML37): the quick
     *  in-fetch phase reports 3, the 10 × 10 s connect ladder reports 10. */
    val reconnectMax: Int? = null,
    /** Which gateway is being retried ("APInex" / "NVIDIA NIM"), when the
     *  agent server names it — null keeps the generic "gateway" wording. */
    val reconnectTo: String? = null,
    /** Set while a server-death retry is pending (T-ML27 P3): the stream
     *  broke because the agent server was killed (exit 137 in the field),
     *  the runtime is restarting it and the turn will continue on its own. */
    val restarting: Boolean = false,
    /** The run died AFTER completed tool rounds (T-ML37 P1-3) and the
     *  persisted history ends in a tool round — a "Lanjutkan" button can
     *  re-issue the stream so the model produces the next round, instead
     *  of losing the whole run's work over one dead network path. */
    val canContinue: Boolean = false,
    /** Selected model, confirmed by the bridge before generation. */
    val model: String? = null,
    /** Peran model yang sedang menulis: "orchestrator" | "executor"
     *  (T-ML69 #1) — dipakai chip label di LiveBubble. */
    val modelRole: String? = null,
)

/** Retain persisted role IDs: orchestrator = Plan, executor = Build. */
const val ROLE_ORCHESTRATOR = "orchestrator"
const val ROLE_EXECUTOR = "executor"

/**
 * Drives one session: sends history to the agent server and folds the
 * SSE events into [live] plus persisted messages.
 */
class ChatEngine(val session: Session) {

    init {
        session.restorePartial()
    }

    val live = MutableStateFlow<LiveTurn?>(null)

    /** Gateway-reported usage accumulated over this session (T-ML29) —
     *  seeded from the persisted counter so the meter survives restarts. */
    val sessionTokens = MutableStateFlow(session.tokensUsed)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var call: Call? = null
    private var trace: ChatTrace? = null

    /** Notified after a turn finishes (success or error) — the screen uses
     *  it to refresh the remaining-token chip. */
    var onTurnFinished: (() -> Unit)? = null

    // A finished-but-errored turn keeps `live` non-null so the error stays
    // visible; it must NOT block the next send. Only an in-flight turn is
    // busy. (The old `live.value != null` check froze the engine forever
    // after the first error — the send button then ate the input silently.)
    val busy: Boolean get() = live.value?.busy == true

    // Set as soon as ANY streamed content or persisted message arrives this
    // turn. A stream that closes without one (server restarted by its
    // watchdog, connection dropped mid-connect) must surface an error —
    // silently vanishing reads as "the model never replied".
    private var receivedAnything = false
    // toolend precedes message, which clears live cards before toolresult arrives.
    private val completedToolStatus = mutableMapOf<String, Boolean>()

    // Assistant rounds that finished THIS run (T-ML37 P1-3): feeds the
    // "terputus setelah N putaran" wording when a run dies mid-flight.
    private var roundsDone = 0

    // Set when the server's terminal `done` event arrives (T-ML31 P0-1).
    // The server ALWAYS emits done before closing on a designed exit —
    // a stream that FINs cleanly WITHOUT one means the node process was
    // killed mid-turn (T-ML30 field: proot prints its signal line, exits
    // 0, the socket closes at an event boundary). finish() must treat
    // that as a server death, not a "clean finish".
    private var receivedDone = false

    private val json = Json { ignoreUnknownKeys = true }

    // T-ML71 (perbaikan permanen, bukan reset manual): watchdog diam SSE.
    // Dulu satu-satunya penyembuh turn macet adalah reset server agent dari
    // UI. Kini bila TIDAK ADA event data sama sekali (think/text/tool/…)
    // selama [EVENT_SILENCE_MS] — melewati anggaran diam tool terpanjang
    // sisi server (TOOL_SILENCE_MS 480s di oc-bridge) — turn dinyatakan
    // macet: stream dibatalkan, jalur pemulihan kematian server mengambil
    // alih (restart server → auto-retry sekali → error + Lanjutkan).
    // Keep-alive ": ping" (server.js tiap 15s) TIDAK dihitung sebagai event.
    // Nilai konstanta ada di companion object di bawah (berdampingan dengan
    // SYSTEM_PROMPT).

    // ---- T-ML71: watchdog diam event ----
    private var watchdog: Job? = null
    @Volatile private var lastEventAt = 0L

    private fun armWatchdog() {
        watchdog?.cancel()
        lastEventAt = System.nanoTime() / 1_000_000
        watchdog = scope.launch {
            while (isActive && System.nanoTime() / 1_000_000 - lastEventAt < EVENT_SILENCE_MS) {
                delay(10_000)
            }
            if (!isActive || turnCancelled || retryPending) return@launch
            if (live.value?.busy != true) return@launch
            Logx.e("chat", "TIDAK ADA event ${EVENT_SILENCE_MS / 1000}s — turn dinyatakan macet; batalkan & pulihkan")
            retryCount++
            live.value = live.value?.copy(restarting = true, waiting = null, reconnect = null)
            streamAttempt++
            call?.cancel()
            recoverOrFail("Turn macet tanpa keluaran (tidak ada event ${EVENT_SILENCE_MS / 1000}s). Cek status server, lalu kirim ulang pesanmu.")
        }
    }

    private fun bump() {
        lastEventAt = System.nanoTime() / 1_000_000
    }

    /** Returns false (caller keeps the input) when a turn cannot start.
     *  Runs synchronously on the caller's (main) thread so the busy flag is
     *  visible before the next tap — a coroutine here once allowed a fast
     *  double-tap to start two streams. */
    fun send(text: String, model: String, agent: String = "build"): Boolean {
        if (busy || text.isBlank() || model.isBlank()) return false
        trace = ChatTrace().also { it.mark("tap") }
        if (!captureTurn(model, agent)) return false
        session.agent = agent
        completedToolStatus.clear()
        session.messages += Msg(role = "user", content = text.trim())
        session.model = model
        Graph.chats.autoTitle(session)
        persist()
        receivedAnything = false
        receivedDone = false
        roundsDone = 0
        turnStartedAt = System.currentTimeMillis()
        retryCount = 0
        turnCancelled = false
        live.value = LiveTurn(model = model, modelRole = if (agent == "plan") ROLE_ORCHESTRATOR else ROLE_EXECUTOR)
        Logx.i("chat", "kirim session=${session.id} model=$model msgs=${session.messages.size}")
        startStream(model)
        return true
    }

    /** T-ML65 #1: edit-and-resend. Drops every message from [index] (the
     *  edited USER message) onward — its answer and any tool rounds after
     *  it — then sends [text] as a fresh turn via [send]. Returns false
     *  (and drops NOTHING) when a turn cannot start, the message is not a
     *  user message, or the captured index went stale. */
    fun resendFrom(index: Int, text: String, model: String, agent: String = "build"): Boolean {
        if (busy || text.isBlank() || model.isBlank()) return false
        if (index < 0 || index >= session.messages.size) return false
        if (session.messages[index].role != "user") return false
        truncateForResend(session.messages, index)
        Logx.i("chat", "edit-resend session=${session.id} potong ke pesan #$index → ${session.messages.size} pesan")
        return send(text, model, agent)
    }

    private var turnStartedAt = 0L

    // ---- server-death auto-retry (T-ML27 P3) ----
    // Field evidence: the agent server gets SIGKILLed mid-turn (exit 137,
    // kernel/OEM memory manager striking while apt-get runs in the guest).
    // The runtime restarts it in seconds; the chat history up to the kill is
    // already persisted (interrupted rounds heal server-side in
    // toOpenAiMessages) — so the turn can simply continue instead of dying
    // with a bare "stream error".
    private var retryCount = 0
    @Volatile private var retryPending = false
    // Set by stop() so a pending auto-retry (suspended while waiting for the
    // server) is abandoned instead of firing a new stream the user cancelled.
    @Volatile private var turnCancelled = false

    // Tag streamed messages with the model and mode confirmed by the bridge.
    private var runModel: String? = null
    private var confirmedModel: String? = null
    private var isBuild = false
    private var streamAttempt = 0L
    private var checkpointAt = 0L
    private var recoveryJob: Job? = null

    private data class TurnConfig(
        val provider: Provider, val key: String, val prompt: String,
        val options: JsonObject?, val workdir: String?, val model: String,
        val agent: String,
    )
    private var turnConfig: TurnConfig? = null

    private fun captureTurn(model: String, agent: String = "build"): Boolean {
        return try {
            turnConfig = TurnConfig(Graph.prefs.active, Graph.prefs.apiKey,
                promptFor(), requestOptions(model), sessionWorkdir(), model, agent)
            true
        } catch (e: Exception) {
            turnConfig = null
            live.value = LiveTurn(busy = false, error = "Konfigurasi JSON: ${e.message}. Periksa Pengaturan.")
            false
        }
    }

    private fun checkpointPartial() {
        val l = live.value ?: return
        val messageId = l.cards.firstOrNull()?.messageId
        val existing = session.messages.lastOrNull { messageId != null && it.role == "assistant" && it.engineMessageId == messageId }
        session.partialAssistant = if (l.text.isNotEmpty() || l.thinking.isNotEmpty() || l.cards.isNotEmpty()) Msg(
            role = "assistant", content = l.text.ifEmpty { existing?.content.orEmpty() },
            thinking = l.thinking.takeIf { it.isNotEmpty() } ?: existing?.thinking,
            model = l.model, modelRole = l.modelRole,
            toolCalls = (existing?.toolCalls.orEmpty() + l.cards.map {
                ToolCall(it.nativeId, it.name,
                    runCatching { Json.parseToJsonElement(it.args) }.getOrDefault(JsonObject(emptyMap())), it.messageId)
            }).reversed().distinctBy { toolIdentity(it.id, it.engineMessageId) }.reversed().takeIf { it.isNotEmpty() },
            engineMessageId = messageId,
        ) else null
        session.partialToolResults = l.cards.filter { it.output != null }.map { card ->
            Msg(role = "tool", content = card.output.orEmpty(), toolCallId = card.nativeId,
                name = card.name, toolOk = card.ok, engineMessageId = card.messageId,
                toolData = card.data, toolMetadata = card.metadata)
        }
        if (System.currentTimeMillis() - checkpointAt >= 1000) {
            checkpointAt = System.currentTimeMillis()
            persist()
        }
    }

    private fun preservePartial() {
        checkpointPartial()
        session.restorePartial()
        live.value = live.value?.copy(text = "", thinking = "", cards = emptyList())
        persist()
    }

    private fun startStream(model: String) {
        val attempt = ++streamAttempt
        val cfg = turnConfig ?: return
        trace = trace?.attempt()
        // Fresh stream attempt (initial or auto-retry): the done marker
        // belongs to THIS attempt, not the one that just died.
        receivedDone = false
        // Restore this turn's captured mode on every stream attempt.
        runModel = model
        confirmedModel = null
        isBuild = cfg.agent == "build"
        val key = cfg.key
        if (key.isBlank()) {
            Logx.w("chat", "kirim diblokir: API key belum diatur")
            live.value = LiveTurn(busy = false, error = "API key belum diatur (Pengaturan)")
            return
        }
        call = Graph.api.chatStream(
            apiKey = key,
            provider = cfg.provider,
            model = model,
            messages = session.wireHistory(),
            systemPrompt = cfg.prompt,
            options = cfg.options,
            workdir = cfg.workdir,
            sessionId = session.id,
            agent = cfg.agent,
            trace = trace,
            onEvent = { ev -> scope.launch { if (attempt == streamAttempt && !turnCancelled) handle(ev) } },
            onError = { msg, kind -> scope.launch { if (attempt == streamAttempt && !turnCancelled) onStreamError(msg, kind) } },
            onClosed = { scope.launch { if (attempt == streamAttempt && !turnCancelled) finish() } },
        )
        armWatchdog()
    }

    /** Per-session project folder (T-ML28 #4): <server workdir>/<sanitized
     *  project name> — the agent pins the bash tool's cwd there and creates
     *  the folder when absent. Null = legacy session on the default workdir.
     *  The base comes from the /health cache; when unknown (server never
     *  answered yet) the documented default is assumed — an invalid guess is
     *  dropped server-side and the chat simply runs on the default workdir. */
    private fun sessionWorkdir(): String? {
        val project = session.project ?: return null
        val base = Graph.prefs.workdirHint.ifBlank { "/sdcard/coding-sachet" }
        return id.codingsachet.mobile.ui.projectDir(base, project)
    }

    fun prewarm(model: String): Call? {
        if (busy || model.isBlank() || Graph.prefs.apiKey.isBlank()) return null
        return try {
            Graph.api.prewarm(Graph.prefs.apiKey, Graph.prefs.active, model, requestOptions(model), sessionWorkdir())
        } catch (e: Exception) {
            Logx.d("chat", "prewarm dilewati: ${e.javaClass.simpleName}")
            null
        }
    }

    /** Only an explicitly selected scheme supplies app instructions.
     *  An empty default preserves OpenCode's built-in instructions. */
    private fun promptFor(): String {
        val schemePrompt = Graph.prefs.schemePrompt.takeIf { it.isNotBlank() }
        return schemePrompt ?: SYSTEM_PROMPT
    }

    /** Konfigurasi JSON (Settings): structured options + seksi "oc" dual-model
     *  (engine OpenCode). Satu sumber kebenaran bersama preview Settings.
     *  Invalid saved options block the turn with an actionable error. */
    private fun requestOptions(model: String): JsonObject? {
        val dual = OcOptions.build(Graph.prefs.active.id, Graph.prefs.ocProvider,
            Graph.prefs.ocOrchestrator, Graph.prefs.ocExecutor)?.get("oc")?.jsonObject
        val plan = dual?.get("orchestrator")?.jsonPrimitive?.content ?: model
        val build = dual?.get("executor")?.jsonPrimitive?.content ?: plan
        return RequestOptions.build(
            Graph.prefs.requestOptions,
            Graph.prefs.active.id,
            Graph.prefs.ocProvider,
            Graph.prefs.ocOrchestrator,
            Graph.prefs.ocExecutor,
            Graph.prefs.reasoningOptions(plan, build),
        )
    }

    private suspend fun handle(ev: JsonObject) {
        // T-ML73: data mengalir dari gateway → koneksi LIVE (dot hijau
        // real-time, tanpa menunggu probe periodik berikutnya).
        val type = ev["type"]?.jsonPrimitive?.content
        if (countsAsChatActivity(type)) bump()
        if (type == "status") {
            live.value = live.value?.copy(stage = ev.str("stage"), queued = false)
            return
        }
        if (type in listOf("think", "text", "tool", "message", "toolresult")) {
            trace?.first("state_applied")
            live.value = live.value?.copy(stage = null)
        }
        live.value = live.value?.copy(queued = type == "queued")
        if (type in listOf("think", "text", "tool", "toolend", "message", "toolresult", "usage")) {
            turnConfig?.let {
                if (it.provider.baseUrl == Graph.prefs.resolveProvider(it.provider.id).baseUrl)
                    GatewayStatus.mark(it.provider.id, live = true)
            }
        }
        when (type) {
            "model" -> {
                // The bridge confirms the selected model before generation.
                val mdl = ev.str("model").takeIf { it.isNotBlank() } ?: return
                preservePartial()
                confirmedModel = mdl
                isBuild = ev.str("role") == ROLE_EXECUTOR
                Logx.i("chat", "model aktif: $mdl (agent=${if (isBuild) "build" else "plan"})")
                live.value = live.value?.copy(
                    model = mdl,
                    modelRole = if (isBuild) ROLE_EXECUTOR else ROLE_ORCHESTRATOR,
                    thinking = "", text = "",
                )
            }
            "think" -> { receivedAnything = true; live.value = live.value?.copy(thinking = live.value!!.thinking + ev.str("delta"), waiting = null, reconnect = null, reconnectTo = null); checkpointPartial() }
            "text" -> { receivedAnything = true; live.value = live.value?.copy(text = live.value!!.text + ev.str("delta"), waiting = null, reconnect = null, reconnectTo = null); checkpointPartial() }
            "netretry" -> {
                // The agent server is retrying the gateway connect with a
                // fresh budget (cold VPN path) — show it instead of silence.
                val n = ev["attempt"]?.jsonPrimitive?.content?.toIntOrNull() ?: 1
                val max = ev["max"]?.jsonPrimitive?.content?.toIntOrNull()
                val to = ev["provider"]?.jsonPrimitive?.contentOrNull
                live.value = live.value?.copy(reconnect = n, reconnectMax = max, reconnectTo = to?.takeIf { it.isNotBlank() }, waiting = null)
            }
            "ratelimit" -> {
                // The agent server is waiting out the gateway RPM window
                // (hardcoded 15 RPM client cap, or a 429 backoff).
                val ms = ev["waitMs"]?.jsonPrimitive?.content?.toDoubleOrNull() ?: 0.0
                live.value = live.value?.copy(waiting = ((ms + 999.0) / 1000.0).toInt().coerceAtLeast(1), reconnect = null)
            }
            "tool" -> {
                receivedAnything = true
                val card = ToolCardUi(
                    id = toolIdentity(ev.str("id"), ev.strOrNull("engineMessageId")),
                    name = ev.str("name"),
                    args = pretty(ev["args"]),
                    nativeId = ev.str("id"),
                    messageId = ev.strOrNull("engineMessageId"),
                )
                live.value = live.value?.let { l ->
                    val old = l.cards.find { it.id == card.id }
                    val updated = old?.copy(name = card.name, args = card.args) ?: card
                    l.copy(cards = if (old == null) l.cards + updated else l.cards.map { if (it.id == card.id) updated else it },
                        waiting = null, reconnect = null)
                }
                checkpointPartial()
            }
            "toolend" -> {
                receivedAnything = true
                val id = toolIdentity(ev.str("id"), ev.strOrNull("engineMessageId"))
                completedToolStatus[id] = ev.boolean("ok")
                live.value = live.value?.let { l ->
                    l.copy(cards = l.cards.map {
                        if (it.id == id) it.copy(output = ev.str("output"), ok = ev.boolean("ok"),
                            metadata = ev["toolMetadata"] as? JsonObject, data = ev["toolData"]) else it
                    }, waiting = null, reconnect = null)
                }
                checkpointPartial()
                persist()
            }
            "message" -> {
                val m = ev["msg"]?.jsonObject ?: return
                session.partialAssistant = null
                session.partialToolResults = emptyList()
                receivedAnything = true
                val messageId = m.strOrNull("engineMessageId")
                val existing = session.messages.indexOfFirst { messageId != null && it.role == "assistant" && it.engineMessageId == messageId }
                if (existing < 0) roundsDone++
                val message = Msg(
                    role = m.str("role"),
                    content = m.str("content"),
                    thinking = m.strOrNull("thinking"),
                    toolCalls = m["toolCalls"]?.jsonArray?.map { tc ->
                        val o = tc.jsonObject
                        ToolCall(id = o.str("id"), name = o.str("name"), args = o["args"] ?: JsonObject(emptyMap()), engineMessageId = messageId)
                    },
                    model = if (m.str("role") == "assistant") confirmedModel ?: runModel else null,
                    modelRole = if (m.str("role") == "assistant") {
                        if (isBuild) ROLE_EXECUTOR else ROLE_ORCHESTRATOR
                    } else null,
                    engineMessageId = messageId,
                )
                session.messages.upsertEngineMessage(message)
                // The streamed text and cards are now part of the persisted
                // history; clear the live copies so they are not shown twice.
                live.value = live.value?.copy(thinking = "", text = "", cards = emptyList())
                persist()
            }
            "toolresult" -> {
                val m = ev["msg"]?.jsonObject ?: return
                receivedAnything = true
                val messageId = m.strOrNull("engineMessageId")
                val callId = m.str("toolCallId")
                val result = Msg(
                    role = "tool",
                    content = m.str("content"),
                    toolCallId = m.str("toolCallId"),
                    name = m.str("name"),
                    toolOk = (m["toolOk"] as? JsonPrimitive)?.booleanOrNull
                        ?: completedToolStatus.remove(toolIdentity(callId, messageId)),
                    engineMessageId = messageId,
                    toolData = m["toolData"],
                    toolMetadata = m["toolMetadata"] as? JsonObject,
                )
                completedToolStatus.remove(toolIdentity(callId, messageId))
                session.messages.upsertEngineMessage(result)
                live.value = live.value?.copy(waiting = null)
                persist()
            }
            "usage" -> {
                // Token usage the gateway reported for one agent round
                // (T-ML29 fix #1: stream_options.include_usage). Feeds the
                // session meter chip; totalTokens preferred, else p+c.
                val pt = ev["promptTokens"]?.jsonPrimitive?.contentOrNull?.toLongOrNull() ?: 0L
                val ct = ev["completionTokens"]?.jsonPrimitive?.contentOrNull?.toLongOrNull() ?: 0L
                val total = ev["totalTokens"]?.jsonPrimitive?.contentOrNull?.toLongOrNull() ?: (pt + ct)
                if (total > 0) {
                    session.tokensUsed += total
                    sessionTokens.value = session.tokensUsed
                    Logx.i("chat", "usage +$total tok (ptok=$pt ctok=$ct) → sesi ${session.tokensUsed}")
                    persist()
                }
            }
            "error" -> {
                Logx.e("chat", "event error dari server: ${ev.str("message").take(160)}")
                // T-ML37 P1-3: a fatal error AFTER completed tool rounds is a
                // graceful degradation, not a dead end — the persisted history
                // ends in a tool round, so re-issuing the stream lets the model
                // produce the next round. The 2026-11-12 field case: a 2.47 M
                // token run (89 rounds) died on a dead VPN path with the final
                // answer one round away. That work must not evaporate.
                val resume = !turnCancelled && canContinueFromHistory(session.messages, allowText = true)
                val msg = ev.str("message")
                val text = if (!resume) msg else if (roundsDone > 0)
                    "Terputus setelah $roundsDone putaran selesai ($msg). " +
                        "Pekerjaan di penyimpanan tetap aman — tekan Lanjutkan untuk melanjutkan."
                else
                    "Koneksi gagal sebelum putaran pertama selesai ($msg). " +
                        "Tekan Lanjutkan untuk mencoba lagi."
                live.value = live.value?.copy(error = text, canContinue = resume, waiting = null, reconnect = null)
            }
            "done" -> {
                // The server's designed terminal event — every planned exit
                // (final answer, turn cap, gateway error) emits it right
                // before closing the stream (T-ML31 P0-1).
                receivedDone = true
            }
        }
    }

    /** A stream error arrived. Server-death classes (EOF mid-stream, connect
     *  refused) get ONE automatic retry after the runtime brings the server
     * back; everything else surfaces as before. */
    private suspend fun onStreamError(msg: String, kind: AgentApi.ErrorKind) {
        // T-ML73: stream error (CONNECT/EOF/HTTP) = jalur ke gateway
        // terputus → dot merah real-time. Probing periodik yang memulihkan.
        if (turnCancelled) return
        turnConfig?.let { GatewayStatus.mark(it.provider.id, live = false) }
        val canRetry = retryCount < 1 &&
            (kind == AgentApi.ErrorKind.EOF || kind == AgentApi.ErrorKind.CONNECT)
        if (!canRetry) {
            val final = if (kind == AgentApi.ErrorKind.EOF) {
                // The server died mid-turn and the retry budget is spent.
                "Server agent mati saat memproses (kemungkinan dimatikan sistem). " +
                    "Tunggu indikator server hijau lalu kirim ulang pesanmu."
            } else msg
            live.value = live.value?.copy(error = final, restarting = false)
            return
        }
        retryCount++
        Logx.w("chat", "stream putus (${kind.name}) — server mati; tunggu pulih lalu lanjut otomatis (percobaan ulang $retryCount/1)")
        live.value = live.value?.copy(restarting = true, error = null)
        recoverOrFail("Server agent tidak kembali dalam 90 detik. Cek status server di Pengaturan, lalu kirim ulang pesanmu.")
    }

    /** Shared server-death recovery tail (T-ML27 P3; also the T-ML31 P0-1
     *  clean-FIN-without-done path): wait for the runtime to bring the
     *  agent server back, then re-issue the stream so the turn continues
     *  by itself; give up with [giveUp] when the wait times out. The
     *  caller has already set restarting=true and incremented retryCount. */
    private suspend fun recoverOrFail(giveUp: String) {
        val recoveringAttempt = streamAttempt
        retryPending = true
        val recovered = awaitServerRecovery(recoveringAttempt)
        if (recoveringAttempt != streamAttempt || turnCancelled) return
        retryPending = false
        if (!recovered || live.value == null) {
            preservePartial()
            Logx.e("chat", "server tidak pulih dalam batas waktu — berhenti mencoba ulang")
            live.value = live.value?.copy(
                busy = false,
                restarting = false,
                error = giveUp,
            )
            persist()
            onTurnFinished?.invoke()
            return
        }
        Logx.i("chat", "server pulih — melanjutkan giliran secara otomatis")
        preservePartial()
        live.value = live.value?.copy(restarting = false)
        startStream(turnConfig?.model ?: session.model)
    }

    /** Wait (bounded) for the runtime to report the agent server healthy.
     *  90 s (T-ML31 P0-2): a kill during dpkg leaves orphaned apt children
     *  chewing CPU/IO — the fastest field restart after such a kill took
     *  ≤44 s, which already overflowed the old 45 s budget. */
    private suspend fun awaitServerRecovery(expectedAttempt: Long, timeoutMs: Long = 90_000): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline && live.value != null && !turnCancelled && expectedAttempt == streamAttempt) {
            if (Graph.runtime.state.value is RuntimeState.Running) return true
            delay(500)
        }
        return !turnCancelled && expectedAttempt == streamAttempt && Graph.runtime.state.value is RuntimeState.Running
    }

    private fun finish() {
        if (turnCancelled) return
        watchdog?.cancel()
        if (retryPending) return // a server-death retry is in flight; the turn continues
        val l = live.value ?: return
        val durMs = if (turnStartedAt > 0) System.currentTimeMillis() - turnStartedAt else 0
        if (l.error != null) {
            Logx.w("chat", "giliran selesai DGN ERROR setelah ${durMs}ms: ${l.error?.take(140)}")
            live.value = l.copy(busy = false)
        } else if (!receivedAnything) {
            if (retryCount < 1) {
                // The stream closed before a single event arrived while the
                // server was restarting mid-connect — same recovery path as
                // an EOF, instead of a dead-end error (T-ML27 P3).
                retryCount++
                Logx.w("chat", "stream tertutup tanpa event setelah ${durMs}ms — coba pulihkan otomatis")
                live.value = l.copy(restarting = true)
                recoveryJob = scope.launch {
                    recoverOrFail("Koneksi ke server agent terputus sebelum jawaban diterima — coba kirim ulang pesanmu.")
                }
                return
            }
            Logx.e("chat", "stream tertutup tanpa satu pun event setelah ${durMs}ms")
            live.value = l.copy(busy = false, error = "Koneksi ke server agent terputus sebelum jawaban diterima — coba kirim ulang pesanmu.")
        } else if (!receivedDone && !turnCancelled && retryCount < 1) {
            // T-ML31 P0-1: clean FIN without the server's done event — on
            // this localhost hop that is the node-killed signature (T-ML30:
            // SIGKILL to node alone, proot exits 0, socket FINs at an event
            // boundary). Take the server-death recovery path instead of a
            // silent "clean finish" that strands the turn forever.
            retryCount++
            Logx.w("chat", "stream tertutup TANPA event done setelah ${durMs}ms — server mati di tengah giliran; coba pulihkan otomatis")
            live.value = l.copy(restarting = true)
            recoveryJob = scope.launch {
                recoverOrFail("Server agent mati saat memproses (kemungkinan dimatikan sistem). Tunggu indikator server hijau lalu kirim ulang pesanmu.")
            }
            return
        } else if (!receivedDone && !turnCancelled) {
            // Retry budget spent on a done-less close — surface the death
            // instead of faking a clean finish (the T-ML30 stuck shape).
            Logx.e("chat", "stream tertutup tanpa done (percobaan ulang habis) setelah ${durMs}ms")
            live.value = l.copy(
                busy = false,
                error = "Server agent mati saat memproses (kemungkinan dimatikan sistem). Tunggu indikator server hijau lalu kirim ulang pesanmu.",
            )
        } else {
            Logx.i("chat", "giliran selesai bersih ${durMs}ms (${session.messages.size} pesan tersimpan)")
            preservePartial()
            live.value = null
        }
        preservePartial()
        trace?.mark("finish", "done=$receivedDone error=${live.value?.error != null}")
        onTurnFinished?.invoke()
    }

    /** T-ML37 P1-3: resume a run that died mid-flight WITHOUT typing a new
     *  message. The persisted history already ends with the last tool
     *  results, so re-issuing the stream makes the model answer them — the
     *  run continues exactly where it broke. Returns false when there is
     *  nothing to continue from (or a turn is still in flight). */
    fun continueRun(): Boolean {
        if (busy) return false
        // T-ML68 #2: allowText — jawaban terpotong (truncated mid-text) pun
        // bisa dilanjutkan: server melanjutkan sesinya dengan instruksi
        // "[lanjutan]".
        if (!canContinueFromHistory(session.messages, allowText = true)) return false
        trace = ChatTrace().also { it.mark("continue") }
        if (!captureTurn(session.model, session.agent)) return false
        completedToolStatus.clear()
        receivedAnything = false
        receivedDone = false
        roundsDone = 0
        turnStartedAt = System.currentTimeMillis()
        retryCount = 0
        turnCancelled = false
        live.value = LiveTurn(model = session.model, modelRole = if (session.agent == "plan") ROLE_ORCHESTRATOR else ROLE_EXECUTOR)
        Logx.i("chat", "lanjutkan run yang terputus session=${session.id} msgs=${session.messages.size}")
        startStream(session.model)
        return true
    }

    fun stop() {
        trace?.mark("cancelled")
        Logx.i("chat", "stop ditekan — batalkan stream session=${session.id}")
        watchdog?.cancel()
        turnCancelled = true
        streamAttempt++
        recoveryJob?.cancel()
        retryPending = false
        call?.cancel()
        preservePartial()
        live.value = null
        onTurnFinished?.invoke()
    }

    fun persist() {
        session.revision++
        live.value = live.value?.copy(historyRevision = session.revision)
        val snapshot = snapshotSession(session)
        Graph.appScope.launch(Dispatchers.IO) { Graph.chats.save(snapshot) }
    }

    fun dispose() {
        turnCancelled = true
        streamAttempt++
        preservePartial()
        watchdog?.cancel()
        call?.cancel()
        onTurnFinished = null
        scope.cancel()
    }

    private val prettyJson = Json { prettyPrint = true }

    private fun pretty(el: kotlinx.serialization.json.JsonElement?): String = when (el) {
        null, kotlinx.serialization.json.JsonNull -> ""
        is JsonPrimitive -> el.content
        else -> runCatching { prettyJson.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), el) }
            .getOrDefault(el.toString())
    }

    private fun JsonObject.str(key: String): String = this[key]?.jsonPrimitive?.content ?: ""
    private fun JsonObject.strOrNull(key: String): String? = this[key]?.jsonPrimitive?.content
    private fun JsonObject.boolean(key: String): Boolean = this[key]?.jsonPrimitive?.content == "true"

    companion object {
        // T-ML71: anggaran diam SSE di sisi app — harus di atas anggaran diam
        // tool sisi server (TOOL_SILENCE_MS 480s, oc-bridge) agar app tidak
        // membatalkan turn yang masih sah menunggu eksekusi tool panjang.
        private const val EVENT_SILENCE_MS = 540_000L

        // An empty default preserves OpenCode's built-in agent instructions.
        const val SYSTEM_PROMPT = ""
    }
}

/**
 * T-ML37 P1-3 (pure, JVM-testable): can a dead run be CONTINUED from this
 * history? True when the last persisted message is a tool result, or an
 * assistant round that still awaits its results (an interrupted round the
 * server heals) — i.e. the model still owes a response to something. A
 * history ending in a plain assistant message has nothing to resume by
 * default (a COMPLETED final answer); the truncated case opts in via
 * [allowText] (T-ML68 #2).
 */
/** T-ML37 P1-3 + T-ML68 #2 (murni, teruji JVM): history yang masih bisa
 *  dilanjutkan/dicoba ulang — ujungnya hasil tool (model berhutang putaran
 *  berikutnya), panggilan tool tanpa hasil, ATAU pesan user yang belum
 *  dijawab (run gagal sebelum jawaban tiba = retry, bukan dead-end).
 *  [allowText] (dipakai jalur error live + continueRun) juga menerima
 *  jawaban assistant yang TERPOTONG — melanjutkan dari teks setengah jadi
 *  alih-alih membuang pekerjaan. Default false: history berujung jawaban
 *  final utuh = tidak ada yang perlu dilanjutkan.
 */
fun canContinueFromHistory(messages: List<Msg>, allowText: Boolean = false): Boolean {
    val last = messages.lastOrNull() ?: return false
    if (last.role == "tool") return true
    if (last.role == "assistant" && !last.toolCalls.isNullOrEmpty()) return true
    if (last.role == "user") return true
    if (allowText && last.role == "assistant") return true
    return false
}

/** T-ML65 #1 (murni, teruji JVM): buang semua pesan mulai [startIndex]
 *  — history kembali ke kondisi tepat sebelum pesan user yang diedit.
 *  Dipakai [ChatEngine.resendFrom] (edit-and-resend). */
internal fun truncateForResend(messages: MutableList<Msg>, startIndex: Int) {
    while (messages.size > startIndex) messages.removeAt(messages.size - 1)
}
