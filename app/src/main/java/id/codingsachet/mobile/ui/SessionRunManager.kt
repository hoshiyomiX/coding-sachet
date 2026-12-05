package id.codingsachet.mobile.ui

import id.codingsachet.mobile.data.Session

/** App-owned runs. Screens borrow an engine; only explicit lifecycle actions
 * stop or remove it. Access is confined to the main thread, like Session. */
class SessionRunManager<T>(
    private val create: (Session) -> T,
    private val dispose: (T) -> Unit,
    private val interrupt: (T, String) -> Unit,
) {
    private val runs = mutableMapOf<String, T>()

    fun get(session: Session): T = runs.getOrPut(session.id) { create(session) }

    fun remove(sessionId: String) {
        runs.remove(sessionId)?.let(dispose)
    }

    fun interruptAll(reason: String) {
        runs.values.toList().forEach { interrupt(it, reason) }
    }
}
