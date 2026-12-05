package id.codingsachet.mobile.ui.screens

import id.codingsachet.mobile.data.Msg
import id.codingsachet.mobile.data.ToolCall
import id.codingsachet.mobile.ui.LiveTurn
import id.codingsachet.mobile.ui.ToolCardUi
import id.codingsachet.mobile.ui.toolIdentity
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class ChatEntriesTest {
    private fun assistant(vararg ids: String, text: String = "", thinking: String? = null) = Msg(
        role = "assistant", content = text, thinking = thinking,
        toolCalls = ids.map { ToolCall(it, "read") },
    )

    private fun cards(entries: List<ChatEntry>): List<ToolCardUi> = entries.flatMap {
        when (it) {
            is ChatEntry.Group -> it.cards
            is ChatEntry.Single -> it.cards
            is ChatEntry.Live -> if (it.showCards) it.turn.cards else emptyList()
        }
    }

    @Test
    fun batchesHaveTheSamePresentationBeforeAndAfterPersistence() {
        for (count in listOf(1, 2, 3, 5, 12)) {
            val ids = (1..count).map { "call-$it" }
            val live = LiveTurn(cards = ids.map { ToolCardUi(it, "read", "{}") })
            val streaming = buildChatEntries(emptyList(), live = live)
            val history = buildChatEntries(listOf(assistant(*ids.toTypedArray())), activeCallIds = ids.toSet())
            assertEquals(ids, cards(streaming).map { it.id })
            assertEquals(cards(history), cards(streaming))
            assertEquals(history.single().key, streaming.first().key)
            assertEquals(1, streaming.filterIsInstance<ChatEntry.Group>().size)
            assertFalse((streaming.last() as ChatEntry.Live).showCards)
        }
    }

    @Test
    fun toolResultsNeverCreateEmptyRows() {
        val orphan = Msg("tool", "old result", toolCallId = "missing")
        assertTrue(buildChatEntries(listOf(orphan)).isEmpty())
        val result = Msg("tool", "contents", toolCallId = "one", toolOk = true)
        val entries = buildChatEntries(listOf(orphan, assistant("one"), result))
        assertEquals(1, entries.size)
        assertEquals("contents", cards(entries).single().output)
        assertEquals(true, cards(entries).single().ok)
    }

    @Test
    fun liveCallsJoinPreviousToolOnlyRoundsWithoutLosingResults() {
        val result = Msg("tool", "contents", toolCallId = "first", toolOk = true)
        val entries = buildChatEntries(
            listOf(assistant("first"), result),
            live = LiveTurn(cards = listOf(ToolCardUi("second", "bash", "{\"command\":\"pwd\"}"))),
        )
        val group = entries.first() as ChatEntry.Group
        assertEquals(listOf("first", "second"), group.cards.map { it.id })
        assertEquals(true, group.cards.first().ok)
        assertFalse(group.cards.last().interrupted)
        assertEquals(2, entries.size)
    }

    @Test
    fun partialPersistenceDoesNotDuplicateCardsOrLoseLiveCompletion() {
        val metadata = JsonObject(mapOf("diff" to JsonPrimitive("+new")))
        val data = JsonObject(mapOf("changed" to JsonPrimitive(true)))
        val live = LiveTurn(cards = listOf(
            ToolCardUi("first", "read", "{}", output = "new result", ok = false, metadata = metadata, data = data),
            ToolCardUi("second", "read", "{}"),
        ))
        val before = buildChatEntries(emptyList(), live = live)
        val overlap = buildChatEntries(listOf(assistant("first")), live = live)
        val after = buildChatEntries(listOf(assistant("first", "second")), live = live.copy(cards = emptyList()),
            activeCallIds = setOf("first", "second"))
        assertEquals(listOf("first", "second"), cards(overlap).map { it.id })
        assertEquals(before.first().key, overlap.first().key)
        assertEquals(overlap.first().key, after.first().key)
        assertEquals("new result", cards(overlap).first().output)
        assertEquals(false, cards(overlap).first().ok)
        assertEquals(metadata, cards(overlap).first().metadata)
        assertEquals(data, cards(overlap).first().data)
    }

    @Test
    fun resultsCanArriveBeforeTheirAssistantRoundIsPersisted() {
        val metadata = JsonObject(mapOf("exit" to JsonPrimitive(1)))
        val data = JsonObject(mapOf("error" to JsonPrimitive("denied")))
        val identity = toolIdentity("call", "round")
        val result = Msg("tool", "permission denied", toolCallId = "call", engineMessageId = "round",
            toolOk = false, toolMetadata = metadata, toolData = data)
        val entries = buildChatEntries(listOf(result), live = LiveTurn(cards = listOf(
            ToolCardUi(identity, "bash", "{}", nativeId = "call", messageId = "round"),
        )))
        val card = cards(entries).single()
        assertEquals("permission denied", card.output)
        assertEquals(false, card.ok)
        assertFalse(card.interrupted)
        assertEquals(metadata, card.metadata)
        assertEquals(data, card.data)
        assertEquals("call", card.nativeId)
        assertEquals("round", card.messageId)
    }

    @Test
    fun groupAnchorSurvivesEachToolOnlyRoundBeingPersisted() {
        val ids = listOf("first", "second", "third")
        val initial = buildChatEntries(emptyList(), live = LiveTurn(cards = ids.map { ToolCardUi(it, "read", "{}") }))
        for (persisted in 1..ids.size) {
            val messages = ids.take(persisted).flatMap { id -> listOf(
                assistant(id), Msg("tool", "result-$id", toolCallId = id, toolOk = true),
            ) }
            val live = LiveTurn(cards = ids.drop(persisted).map { ToolCardUi(it, "read", "{}") })
            val entries = buildChatEntries(messages, live = live)
            assertEquals(initial.first().key, entries.first().key)
            assertEquals(ids, cards(entries).map { it.id })
            assertEquals(persisted, cards(entries).count { it.ok == true })
            assertEquals(ids.size - persisted, cards(entries).count { !it.interrupted && it.ok == null })
        }
    }

    @Test
    fun userAndAssistantTextKeepToolSequencesSeparate() {
        val text = assistant("inline-a", "inline-b", text = "Saya periksa dulu.")
        val user = Msg("user", "lanjut")
        val entries = buildChatEntries(listOf(assistant("one"), text, assistant("two"), user, assistant("three")))
        assertEquals(5, entries.size)
        assertSame(text, (entries[1] as ChatEntry.Single).m)
        assertEquals(listOf("inline-a", "inline-b"), (entries[1] as ChatEntry.Single).cards.map { it.id })
        assertSame(user, (entries[3] as ChatEntry.Single).m)
        assertEquals(listOf("one", "inline-a", "inline-b", "two", "three"), cards(entries).map { it.id })
    }

    @Test
    fun thinkingRemainsVisibleBetweenToolSequences() {
        val thought = assistant("thinking-call", thinking = "Periksa hasil sebelumnya.")
        val entries = buildChatEntries(listOf(assistant("one"), thought, assistant("two")))
        assertEquals(3, entries.size)
        assertSame(thought, (entries[1] as ChatEntry.Single).m)
        assertEquals("Periksa hasil sebelumnya.", (entries[1] as ChatEntry.Single).m.thinking)
    }

    @Test
    fun liveTextAndThinkingStayBeforeTheirOwnCards() {
        for (live in listOf(
            LiveTurn(text = "Langkah berikutnya", cards = listOf(ToolCardUi("two", "read", "{}"))),
            LiveTurn(thinking = "Menimbang hasil", cards = listOf(ToolCardUi("two", "read", "{}"))),
        )) {
            val entries = buildChatEntries(listOf(assistant("one")), live = live)
            assertEquals(listOf("one"), (entries.first() as ChatEntry.Group).cards.map { it.id })
            val bubble = entries.last() as ChatEntry.Live
            assertTrue(bubble.showCards)
            assertEquals(live.text, bubble.turn.text)
            assertEquals(live.thinking, bubble.turn.thinking)
            assertEquals(listOf("two"), bubble.turn.cards.map { it.id })
        }
    }

    @Test
    fun inlineHistoryCallsDoNotReappearInLiveText() {
        val entries = buildChatEntries(listOf(assistant("one", text = "Cek file")),
            live = LiveTurn(text = "Lanjut", cards = listOf(ToolCardUi("one", "read", "{}"))))
        assertEquals(listOf("one"), cards(entries).map { it.id })
        assertTrue((entries.last() as ChatEntry.Live).turn.cards.isEmpty())
    }

    @Test
    fun nativeMessageIdentityKeepsRepeatedCallIdsAndDetailsSeparate() {
        val args = Json.parseToJsonElement("""{"path":"/work/main.kt","offset":4}""")
        val messages = listOf("round-a", "round-b").flatMap { messageId ->
            listOf(
                Msg("assistant", toolCalls = listOf(ToolCall("same", "read", args, messageId)), engineMessageId = messageId),
                Msg("tool", "result-$messageId", toolCallId = "same", engineMessageId = messageId,
                    toolOk = messageId == "round-a"),
            )
        }
        val cards = cards(buildChatEntries(messages))
        assertEquals(listOf("round-a", "round-b").map { toolIdentity("same", it) }, cards.map { it.id })
        assertEquals(listOf("result-round-a", "result-round-b"), cards.map { it.output })
        assertEquals(listOf(true, false), cards.map { it.ok })
        assertEquals(listOf("round-a", "round-b"), cards.map { it.messageId })
        assertTrue(cards.all { it.nativeId == "same" && Json.parseToJsonElement(it.args) == args })
    }

    @Test
    fun missingResultsDistinguishRunningInterruptedAndStoppedLiveCalls() {
        val entries = buildChatEntries(listOf(assistant("interrupted", "running")), activeCallIds = setOf("running"))
        assertTrue(cards(entries)[0].interrupted)
        assertFalse(cards(entries)[1].interrupted)
        val stopped = buildChatEntries(emptyList(), live = LiveTurn(busy = false,
            cards = listOf(ToolCardUi("stopped", "read", "{}")), error = "connection lost"))
        assertTrue(cards(stopped).single().interrupted)
        assertEquals("connection lost", (stopped.last() as ChatEntry.Live).turn.error)
    }

    @Test
    fun repeatedLegacyIdsAcrossBoundariesStillHaveUniqueEntryKeys() {
        val messages = listOf(assistant("same"), Msg("user", "again"), assistant("same"))
        val entries = buildChatEntries(messages)
        assertEquals(entries.size, entries.map { it.key }.toSet().size)
        assertEquals(entries.map { it.key }, buildChatEntries(messages).map { it.key })
    }
}
