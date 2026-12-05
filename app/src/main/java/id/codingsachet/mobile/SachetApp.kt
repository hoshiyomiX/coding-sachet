package id.codingsachet.mobile

import android.app.Application
import id.codingsachet.mobile.api.AgentApi
import id.codingsachet.mobile.api.ModelStatus
import id.codingsachet.mobile.api.ModelVerify
import id.codingsachet.mobile.api.Providers
import id.codingsachet.mobile.data.ChatStore
import id.codingsachet.mobile.data.Prefs
import id.codingsachet.mobile.runtime.RuntimeController
import id.codingsachet.mobile.runtime.RuntimePaths
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** App-wide singletons. */
object Graph {
    lateinit var prefs: Prefs
        private set
    lateinit var api: AgentApi
        private set
    lateinit var chats: ChatStore
        private set
    lateinit var runtime: RuntimeController
        private set

    /** Live model-verification coordinator (T-ML26): the picker's dots
     *  read ModelStatus, which only THIS fills — from the real gateway,
     *  never from a hardcoded list. */
    val verify: ModelVerify by lazy {
        ModelVerify(api) { providerId -> prefs.setStatusJson(providerId, ModelStatus.toJson(providerId)) }
    }
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val chatRuns = id.codingsachet.mobile.ui.SessionRunManager(
        create = { session: id.codingsachet.mobile.data.Session -> id.codingsachet.mobile.ui.ChatEngine(session) },
        dispose = { it.dispose() },
        interrupt = { engine, reason -> engine.interrupt(reason) },
    )

    fun init(app: Application) {
        prefs = Prefs(app)
        api = AgentApi { prefs.serverPort }
        chats = ChatStore(app)
        val paths = RuntimePaths(app)
        runtime = RuntimeController(app, paths, prefs, api, onUserStop = chatRuns::interruptAll)
        // Restore each provider's last live-verification results; the dots
        // render instantly and re-sweep only once they go stale (12 h).
        Providers.ALL.forEach { p -> ModelStatus.fromJson(p.id, prefs.statusJson(p.id)) }
        // Owner order 2026-11-27 (engine Pi dihapus): default dual-model
        // sekali seumur instalasi kini mengarah ke engine oc (OpenCode).
        if (!prefs.ocDefaultsForced) {
            prefs.ocOrchestrator = id.codingsachet.mobile.ui.OcOptions.DEFAULT_ORCHESTRATOR
            prefs.ocExecutor = id.codingsachet.mobile.ui.OcOptions.DEFAULT_EXECUTOR
            prefs.ocProvider = id.codingsachet.mobile.ui.OcOptions.DEFAULT_PROVIDER
            prefs.ocDefaultsForced = true
        }
    }
}

class SachetApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Graph.init(this)
        id.codingsachet.mobile.runtime.GraphHolder.let {
            it.prefs = Graph.prefs
            it.runtime = Graph.runtime
        }
        Logx.i("app", "boot Coding Sachet ${BuildConfig.VERSION_NAME} (vCode ${BuildConfig.VERSION_CODE})")
        // VPN-aware DNS: keep the guest's resolver in sync with the active
        // network (VPN on/off, wifi↔cellular) for as long as the app lives.
        Graph.runtime.startNetworkWatch()
    }
}
