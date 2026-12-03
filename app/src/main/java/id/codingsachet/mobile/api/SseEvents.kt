package id.codingsachet.mobile.api

import java.io.BufferedReader
import java.io.IOException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

/** SSE data fields belong to a frame, separated by an empty line. */
internal fun consumeSseEvents(
    reader: BufferedReader,
    isCancelled: () -> Boolean,
    onEvent: (JsonObject) -> Unit,
) {
    val data = StringBuilder()
    fun dispatch() {
        if (data.isEmpty() || isCancelled()) return
        val payload = data.toString().trimEnd('\n')
        data.setLength(0)
        if (payload.isBlank()) return
        val event = try {
            Json.parseToJsonElement(if (payload == "[DONE]") "{\"type\":\"done\"}" else payload).jsonObject
        } catch (_: Exception) {
            // Do not expose stream contents in diagnostics.
            throw IOException("Invalid SSE event")
        }
        onEvent(event)
    }
    var first = true
    while (!isCancelled()) {
        val raw = reader.readLine() ?: break
        val line = if (first) raw.removePrefix("\uFEFF") else raw
        first = false
        if (line.isEmpty()) dispatch()
        else if (line.startsWith("data:")) {
            data.append(line.removePrefix("data:").removePrefix(" ")).append('\n')
            if (data.length > 8 * 1024 * 1024) throw IOException("SSE event too large")
        }
    }
    dispatch()
}
