package id.codingsachet.mobile.ui

import id.codingsachet.mobile.data.Session
import org.junit.Assert.*
import org.junit.Test

class SessionRunManagerTest {
    @Test fun screensReattachBySessionIdAndExplicitRemovalDisposesOnce() {
        val disposed = mutableListOf<Any>()
        val interrupted = mutableListOf<Pair<Any, String>>()
        val manager = SessionRunManager(create = { _: Session -> Any() },
            dispose = { disposed.add(it) }, interrupt = { run, reason -> interrupted.add(run to reason) })
        val session = Session("one", "Chat", 0, "model")
        val first = manager.get(session)
        assertSame(first, manager.get(session.copy()))
        val second = manager.get(session.copy(id = "two"))
        assertNotSame(first, second)
        assertTrue(disposed.isEmpty())

        manager.interruptAll("server_restart")
        assertEquals(listOf(first to "server_restart", second to "server_restart"), interrupted)
        assertSame(first, manager.get(session))
        manager.remove("one")
        manager.remove("one")
        assertEquals(listOf(first), disposed)
        assertNotSame(first, manager.get(session))
        assertSame(second, manager.get(session.copy(id = "two")))
    }
}
