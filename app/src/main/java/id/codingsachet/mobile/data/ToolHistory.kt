package id.codingsachet.mobile.data

/** Replace a replayed native message/result without changing transcript order. */
internal fun MutableList<Msg>.upsertEngineMessage(message: Msg) {
    val index = indexOfFirst {
        message.engineMessageId != null && it.engineMessageId == message.engineMessageId &&
            it.role == message.role && (message.role != "tool" || it.toolCallId == message.toolCallId)
    }
    if (index < 0) add(message) else set(index, message)
}
