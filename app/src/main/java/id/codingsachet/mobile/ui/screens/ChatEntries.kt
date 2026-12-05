package id.codingsachet.mobile.ui.screens

import id.codingsachet.mobile.data.Msg
import id.codingsachet.mobile.data.ToolCall
import id.codingsachet.mobile.ui.LiveTurn
import id.codingsachet.mobile.ui.ToolCardUi
import id.codingsachet.mobile.ui.toolIdentity
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

private val PrettyArgs = Json { prettyPrint = true }

private fun resultOk(m: Msg): Boolean? {
    m.toolOk?.let { return it }
    val first = m.content.lineSequence().firstOrNull() ?: return null
    val exit = Regex("^exit=(-?\\d+)(\\D|$)").find(first)?.groupValues?.get(1)?.toIntOrNull()
    return exit?.let { it == 0 }
}

private fun ToolCardUi.withResult(result: Msg?): ToolCardUi = if (result == null) this else copy(
    output = result.content,
    ok = resultOk(result) ?: ok,
    interrupted = false,
    metadata = result.toolMetadata ?: metadata,
    data = result.toolData ?: data,
)

private fun cardFor(
    call: ToolCall,
    toolResults: Map<String, Msg>,
    activeCallIds: Set<String>,
    liveCards: Map<String, ToolCardUi>,
): ToolCardUi {
    val key = toolIdentity(call.id, call.engineMessageId)
    val live = liveCards[key]
    return ToolCardUi(
        id = key,
        name = call.name,
        args = runCatching { PrettyArgs.encodeToString(JsonElement.serializer(), call.args) }.getOrDefault(call.args.toString()),
        output = live?.output,
        ok = live?.ok,
        interrupted = live?.output == null && live?.ok == null && key !in activeCallIds && (live == null || live.interrupted),
        metadata = live?.metadata,
        data = live?.data,
        nativeId = call.id,
        messageId = call.engineMessageId,
    ).withResult(toolResults[key])
}

/** Tool sequences keep their first call as an anchor while streaming becomes history. */
sealed interface ChatEntry {
    val key: String
    data class Single(val m: Msg, val cards: List<ToolCardUi>, override val key: String) : ChatEntry
    // A sequence may contain one call; ToolCards decides whether to show a group.
    data class Group(val cards: List<ToolCardUi>, val msgs: List<Msg>, override val key: String) : ChatEntry
    data class Live(val turn: LiveTurn, val showCards: Boolean, override val key: String = "live") : ChatEntry
}

/**
 * Collapse consecutive tool-only rounds, including the current live round.
 * User messages, assistant text and thinking stay in order and end a sequence.
 * Results only populate their call's details; they never create empty chat rows.
 */
internal fun buildChatEntries(
    msgs: List<Msg>,
    toolResults: Map<String, Msg> = msgs.filter { it.role == "tool" && it.toolCallId != null }
        .associateBy { toolIdentity(it.toolCallId!!, it.engineMessageId) },
    activeCallIds: Set<String> = emptySet(),
    live: LiveTurn? = null,
): List<ChatEntry> {
    val out = ArrayList<ChatEntry>(msgs.size)
    val liveCards = live?.cards.orEmpty().map { card ->
        val completed = card.withResult(toolResults[card.id])
        completed.copy(interrupted = completed.ok == null && completed.output == null && (completed.interrupted || live?.busy != true))
    }.associateBy { it.id }
    val persistedCallIds = HashSet<String>()
    val keyCounts = HashMap<String, Int>()
    fun entryKey(base: String): String {
        val occurrence = keyCounts[base] ?: 0
        keyCounts[base] = occurrence + 1
        return "$base:$occurrence"
    }
    var pending = ArrayList<Msg>()
    fun cardsFor(m: Msg): List<ToolCardUi> = m.toolCalls.orEmpty().map { call ->
        val card = cardFor(call, toolResults, activeCallIds, liveCards)
        persistedCallIds += card.id
        card
    }
    fun flush(extraCards: List<ToolCardUi> = emptyList()) {
        val cards = pending.flatMap { cardsFor(it) } + extraCards
        if (cards.isNotEmpty()) {
            out += ChatEntry.Group(cards, pending, entryKey("tools:${cards.first().id}"))
        }
        pending = ArrayList()
    }
    for ((index, m) in msgs.withIndex()) {
        when {
            m.role == "tool" -> if (pending.isNotEmpty()) pending += m
            m.role == "assistant" && !m.toolCalls.isNullOrEmpty() && m.content.isBlank() && m.thinking.isNullOrBlank() -> pending += m
            else -> {
                flush()
                out += ChatEntry.Single(m, cardsFor(m), entryKey("message:${m.engineMessageId ?: index}"))
            }
        }
    }
    // Account for pending calls before filtering the live overlap. A message
    // event can persist a call before its last live update has been cleared.
    pending.flatMap { it.toolCalls.orEmpty() }.forEach { persistedCallIds += toolIdentity(it.id, it.engineMessageId) }
    val newLiveCards = liveCards.values.filter { it.id !in persistedCallIds }
    if (live != null && live.text.isBlank() && live.thinking.isBlank()) {
        flush(newLiveCards)
        out += ChatEntry.Live(live, showCards = false)
    } else {
        flush()
        if (live != null) out += ChatEntry.Live(live.copy(cards = newLiveCards), showCards = true)
    }
    return out
}
