package id.codingsachet.mobile.api

import id.codingsachet.mobile.data.Msg
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class AgentApiStreamTest {
    /** Exercise the real HTTP client and SSE parser without a provider or Android. */
    private class Server(private val respond: (Socket) -> Unit) : AutoCloseable {
        private val listener = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val port: Int get() = listener.localPort
        private val worker = thread(isDaemon = true) {
            listener.accept().use { socket ->
                socket.soTimeout = 5000
                val reader = socket.getInputStream().bufferedReader()
                var contentLength = 0
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    if (line.startsWith("Content-Length:", ignoreCase = true))
                        contentLength = line.substringAfter(':').trim().toInt()
                }
                // Test request bodies contain ASCII only.
                repeat(contentLength) { reader.read() }
                respond(socket)
            }
        }
        override fun close() {
            listener.close()
            worker.join(5000)
        }
    }

    private fun Socket.reply(body: String, status: String = "200 OK", headers: String = "") {
        val bytes = body.toByteArray(Charsets.UTF_8)
        getOutputStream().apply {
            write(("HTTP/1.1 $status\r\nContent-Length: ${bytes.size}\r\n" +
                "Connection: close\r\n$headers\r\n").toByteArray(Charsets.UTF_8))
            write(bytes)
            flush()
        }
    }

    private fun stream(api: AgentApi, callbacks: MutableList<String>, closed: CountDownLatch) = api.chatStream(
        apiKey = "test", provider = Providers.NVIDIA, model = "model",
        messages = listOf(Msg("user", "hello")), systemPrompt = null,
        onEvent = { callbacks.add(it["type"].toString()) },
        onError = { _, kind -> callbacks.add(kind.name) },
        onClosed = { callbacks.add("closed"); closed.countDown() },
    )

    @Test fun malformedSseIsAProtocolFailureAndClosesOnceAfterEarlierEvents() {
        Server { it.reply("data: {\"type\":\"text\",\"delta\":\"saved\"}\n\ndata: broken\n\n",
            headers = "Content-Type: text/event-stream\r\nX-Sachet-Instance: instance-1\r\n") }.use { server ->
            val api = AgentApi { server.port }
            val callbacks = mutableListOf<String>()
            val closed = CountDownLatch(1)
            stream(api, callbacks, closed)
            assertTrue("stream must close", closed.await(5, TimeUnit.SECONDS))
            assertEquals(listOf("\"text\"", "PROTOCOL", "closed"), callbacks)
            assertEquals("instance-1", api.serverInstanceId)
        }
    }

    @Test fun httpRejectionClosesOnceWithoutTreatingTheBodyAsEvents() {
        Server { it.reply("{\"error\":\"bad settings\"}", "400 Bad Request") }.use { server ->
            val callbacks = mutableListOf<String>()
            val closed = CountDownLatch(1)
            stream(AgentApi { server.port }, callbacks, closed)
            assertTrue(closed.await(5, TimeUnit.SECONDS))
            assertEquals(listOf("HTTP", "closed"), callbacks)
        }
    }

    @Test fun successfulNonSseResponseIsAProtocolFailure() {
        Server { it.reply("{\"ok\":true}", headers = "Content-Type: application/json\r\n") }.use { server ->
            val callbacks = mutableListOf<String>()
            val closed = CountDownLatch(1)
            stream(AgentApi { server.port }, callbacks, closed)
            assertTrue(closed.await(5, TimeUnit.SECONDS))
            assertEquals(listOf("PROTOCOL", "closed"), callbacks)
        }
    }

    @Test fun missingOrNonStringEventTypeIsAProtocolFailure() {
        for (payload in listOf("{}", "{\"type\":[]}", "{\"type\":1}")) {
            Server { it.reply("data: $payload\n\n", headers = "Content-Type: text/event-stream\r\n") }.use { server ->
                val callbacks = mutableListOf<String>()
                val closed = CountDownLatch(1)
                stream(AgentApi { server.port }, callbacks, closed)
                assertTrue(closed.await(5, TimeUnit.SECONDS))
                assertEquals(listOf("PROTOCOL", "closed"), callbacks)
            }
        }
    }

    @Test fun truncatedHttpBodyIsAStreamFailureAfterPreservingItsCompleteFrames() {
        Server { socket ->
            socket.getOutputStream().apply {
                write(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
                    "Content-Length: 9999\r\nConnection: close\r\n\r\n" +
                    "data: {\"type\":\"text\",\"delta\":\"saved\"}\n\n").toByteArray())
                flush()
            }
        }.use { server ->
            val callbacks = mutableListOf<String>()
            val closed = CountDownLatch(1)
            stream(AgentApi { server.port }, callbacks, closed)
            assertTrue(closed.await(5, TimeUnit.SECONDS))
            assertEquals(listOf("\"text\"", "STREAM", "closed"), callbacks)
        }
    }

    @Test fun freshHealthCarriesTheInstanceAndDoesNotResumeBeforeCleanup() = runBlocking {
        for (pending in listOf(1, 0)) {
            Server { it.reply("""{"version":"test","chatReady":true,"instanceId":"server-$pending","pendingRuns":$pending}""") }.use { server ->
                val api = AgentApi { server.port }
                val health = api.probeHealth()
                assertEquals("server-$pending", health?.instanceId)
                assertEquals(pending, health?.pendingRuns)
                assertEquals(pending == 0, health?.canResume)
            }
        }
    }
}
