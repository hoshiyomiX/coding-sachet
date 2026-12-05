package id.codingsachet.mobile.ui

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ModelReasoningTest {
    @Test fun effortCatalogMatchesServerContract() {
        val fixtures = Json.parseToJsonElement(requireNotNull(javaClass.getResource("/effort-capabilities.json")).readText()).jsonArray
        for (value in fixtures) {
            val fixture = value.jsonObject
            val name = fixture.getValue("name").jsonPrimitive.content
            val expected = fixture.getValue("effort").jsonArray.map { it.jsonPrimitive.content }
            val known = fixture.getValue("known").jsonPrimitive.boolean
            val caps = ModelReasoning.gatewayCapabilities(fixture.getValue("model").jsonObject)
            assertEquals(name, expected, caps.effort)
            assertEquals(name, known, caps.effortKnown)
            // The normalized /api/models response and direct gateway fallback agree.
            val normalized = ModelReasoning.capabilities(buildJsonObject {
                put("effort", fixture.getValue("effort"))
                put("effortKnown", known)
            })
            assertEquals(name, caps.effort, normalized.effort)
            assertEquals(name, caps.effortKnown, normalized.effortKnown)
            for (effort in expected) ModelReasoning.validate(buildJsonObject { put("effort", effort) }, caps)
            assertThrows(name, IllegalArgumentException::class.java) {
                ModelReasoning.validate(buildJsonObject { put("effort", "undeclared") }, caps)
            }
        }
        // Older local servers have no effortKnown flag; nonempty levels still work.
        assertTrue(ModelReasoning.capabilities(Json.parseToJsonElement("""{"effort":["high"]}""").jsonObject).effortKnown)
    }

    @Test fun explicitCapabilitiesAndProviderDefaults() {
        val caps = ModelReasoning.gatewayCapabilities(Json.parseToJsonElement("""{
            "capabilities":{"reasoning":{"effort":["default","low","high"]}},
            "parameters":{"enable_thinking":{"type":"boolean"},"thinking_budget":{"minimum":1024,"maximum":8192}}
        }""").jsonObject)
        assertEquals(listOf("low", "high"), caps.effort)
        assertTrue(caps.thinking)
        ModelReasoning.validate(buildJsonObject { put("effort", "high"); put("thinkingBudget", 4096) }, caps)
        assertFalse(ModelReasoning.gatewayCapabilities(buildJsonObject { put("id", "reasoning-high"); put("reasoning", true) }).available)
        assertTrue(ModelReasoning.build("1.19.6", mapOf("model" to buildJsonObject {})).isEmpty())
        assertThrows(IllegalArgumentException::class.java) {
            ModelReasoning.build("1.19.6", mapOf("model" to buildJsonObject { put("effort", "high") }))
        }
        for (invalid in listOf("""{"effort":"max"}""", """{"thinkingBudget":99999}""", """{"thinking":"true"}""",
            """{"thinking":false,"thinkingBudget":2048}""")) {
            assertThrows(IllegalArgumentException::class.java) { ModelReasoning.validate(Json.parseToJsonElement(invalid).jsonObject, caps) }
        }
    }

    @Test fun previewAndChatKeepIndependentModelSelections() {
        val options = ModelReasoning.build("2.4.2", mapOf(
            "plan" to buildJsonObject { put("effort", "high") },
            "build" to buildJsonObject { put("effort", "low") },
        ))
        val request = RequestOptions.build("", "custom", "custom", "plan", "build", options)
        assertEquals("high", request["modelReasoning"]!!.jsonObject["plan"]!!.jsonObject["effort"]!!.jsonPrimitive.content)
        assertEquals("low", request["modelReasoning"]!!.jsonObject["build"]!!.jsonObject["effort"]!!.jsonPrimitive.content)
        assertEquals("plan", request["oc"]!!.jsonObject["orchestrator"]!!.jsonPrimitive.content)
        assertTrue(RequestOptions.parse("").isEmpty())
    }
}
