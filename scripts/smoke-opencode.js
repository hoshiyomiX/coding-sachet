'use strict';
// Opt-in integration: REAL engine executable, local mock provider, no API key.
// SACHET_OC_BIN=/path/to/opencode node scripts/smoke-opencode.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (!process.env.SACHET_OC_BIN) throw new Error('Set SACHET_OC_BIN to a real OpenCode executable');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sachet-real-engine-'));
process.env.SACHET_OC_STATE_DIR = path.join(dir, 'state');
process.env.SACHET_OC_TRACE_TOOL_SHAPES = '1';
process.env.SACHET_WORKDIR = path.join(dir, 'work');
fs.mkdirSync(process.env.SACHET_WORKDIR);
const { startMockGateway } = require('../app/src/main/assets/server/test/mock-gateway');
const { runOcChat, prewarmEngine, killServe, engineHealth } = require('../app/src/main/assets/server/oc-bridge');
const { createTrace } = require('../app/src/main/assets/server/latency');
const { config } = require('../app/src/main/assets/server/config');

function assertToolContract(messages, events, id, marker) {
  const calls = messages.flatMap((m) => m.toolCalls || []).filter((c) => c.id === id);
  assert.equal(calls.length, 1, 'one native call must survive replay normalization');
  assert.equal(calls[0].name, 'bash', 'tool name must survive translation');
  const results = messages.filter((m) => m.role === 'tool' && m.toolCallId === id);
  assert.equal(results.length, 1, 'the call must have one saved result');
  assert.equal(results[0].toolOk, true, 'completion status must be saved with the result');
  assert.ok(results[0].content.includes(marker), 'tool output must reach saved history');
  assert.ok(!results[0].content.includes('[object Object]'), 'structured output must remain readable');
  const completion = events.filter((e) => e.type === 'toolend' && e.id === id).at(-1);
  assert.equal(completion?.output, results[0].content, 'live and saved output must agree');
}

(async () => {
  const gateway = await startMockGateway([
    { kind: 'tools', calls: [{ id: 'smoke-tool', name: 'bash', args: { command: 'printf SACHET_TOOL_OK', description: 'Local engine smoke test' } }] },
    { kind: 'text', text: 'SACHET_REPLY_OK' },
  ]);
  const controller = new AbortController();
  // The bridge intentionally allows up to FIRST_EVENT_MS=240s for a cold
  // engine/provider turn. Keep the smoke guard above that budget so it does
  // not abort a slow legacy-engine startup before the bridge can decide.
  const timer = setTimeout(() => controller.abort(), 300000);
  const events = [];
  try {
    const health = await engineHealth();
    assert.equal(health.ready, true, health.error);
    const sampling = { temperature: 0.7, top_p: 0.85, max_tokens: 2048 };
    if (health.version === '1.19.6') {
      await assert.rejects(runOcChat({
        providerId: 'custom', providerBaseUrl: `http://127.0.0.1:${gateway.port}/v1`,
        apiKey: 'sk-test-123', model: 'test-mini', conversationId: 'unsupported-reasoning',
        options: { modelReasoning: { 'test-mini': { effort: 'high' } } },
        messages: [{ role: 'user', content: 'Reasoning rejection probe' }],
        workdir: process.env.SACHET_WORKDIR, signal: controller.signal, emit: () => {},
      }), /1\.19\.6: reasoning overrides/);
      assert.equal(gateway.requests.length, 0);
      await assert.rejects(runOcChat({
        providerId: 'custom', providerBaseUrl: `http://127.0.0.1:${gateway.port}/v1`,
        apiKey: 'sk-test-123', model: 'test-mini', conversationId: 'unsupported-sampling',
        options: sampling, messages: [{ role: 'user', content: 'Sampling rejection probe' }],
        workdir: process.env.SACHET_WORKDIR, signal: controller.signal, emit: () => {},
      }), /1\.19\.6: opsi .*belum didukung/);
      assert.equal(gateway.requests.length, 0, 'unsupported options must fail before provider execution');
      await assert.rejects(runOcChat({
        providerId: 'xingchi', apiKey: 'sk-test-123', model: 'test-mini',
        conversationId: 'unsupported-responses', messages: [{ role: 'user', content: 'probe' }],
        workdir: process.env.SACHET_WORKDIR, signal: controller.signal, emit: () => {},
      }), /XingChi memerlukan OpenCode 2\.4\.2.*1\.19\.6/);
      assert.equal(gateway.requests.length, 0, 'unsupported Responses transport must fail before provider execution');
    }
    const options = health.version === '1.19.6' ? {} : {
      ...sampling, modelReasoning: { 'test-mini': {
        effort: 'high', thinking: true, thinkingLevel: 'deep', thinkingBudget: 2048,
      } },
    };
    await prewarmEngine({
      providerId: 'custom', providerBaseUrl: `http://127.0.0.1:${gateway.port}/v1`,
      apiKey: 'sk-test-123', model: 'test-mini', options,
      workdir: process.env.SACHET_WORKDIR, signal: controller.signal,
      trace: createTrace('smoke-prewarm', 'initial'),
    });
    assert.equal(gateway.requests.length, 0, 'prewarm must not invoke provider generation');
    assert.equal((await engineHealth()).live, true, 'configured process is ready after prewarm');
    const trace = createTrace('smoke-chat', 'initial');
    const added = await runOcChat({
      providerId: 'custom', providerBaseUrl: `http://127.0.0.1:${gateway.port}/v1`,
      apiKey: 'sk-test-123', model: 'test-mini', conversationId: 'smoke',
      options, trace,
      messages: [{ role: 'user', content: 'Run printf SACHET_TOOL_OK with bash and report the result.' }],
      workdir: process.env.SACHET_WORKDIR, signal: controller.signal, emit: (e) => events.push(e),
    });
    assert.ok(gateway.requests.length >= 2, 'engine must call the provider again after executing the tool');
    if (health.version === '2.4.2') {
      for (const request of gateway.requests) {
        assert.equal(request.temperature, 0.7, 'temperature must reach the provider');
        assert.equal(request.top_p, 0.85, 'top_p must reach the provider');
        assert.equal(request.max_tokens, 2048, 'max_tokens must reach the provider');
        assert.equal(request.reasoning_effort, 'high', 'reasoning effort must reach Chat Completions');
        assert.equal(request.enable_thinking, true, 'thinking toggle must reach the declared API body field');
        assert.equal(request.thinking_level, 'deep', 'thinking level must reach the declared API body field');
        assert.equal(request.thinking_budget, 2048, 'thinking budget must reach the declared API body field');
      }
    }
    assert.ok(gateway.requests[1].messages.some((m) => m.role === 'tool' &&
      m.tool_call_id === 'smoke-tool' && JSON.stringify(m.content).includes('SACHET_TOOL_OK')),
    'bash result must return as the matching tool response to the provider');
    assert.ok(added.some((m) => m.role === 'assistant' && m.content.includes('SACHET_REPLY_OK')), 'provider reply must reach app messages');
    assertToolContract(added, events, 'smoke-tool', 'SACHET_TOOL_OK');
    assert.equal(events.at(-1).type, 'done');
    trace.summary('done');
    const stages = events.filter((event) => event.type === 'status').map((event) => event.stage);
    assert.deepEqual(stages.filter((stage) => ['engine', 'session', 'prompt_send'].includes(stage)),
      ['engine', 'session', 'prompt_send']);
    assert.ok(stages.every((stage) => ['engine', 'session', 'prompt_send', 'waiting', 'waiting_next', 'retry_wait'].includes(stage)));
    assert.ok(stages.includes('waiting_next'), 'tool completion must wait for the follow-up model step');

    if (health.version === '2.4.2') {
      const responsesGateway = await startMockGateway([
        { kind: 'tools', calls: [{ id: 'responses-smoke-tool', name: 'bash', args: { command: 'printf SACHET_RESPONSES_TOOL_OK', description: 'Responses API smoke test' } }] },
        { kind: 'text', text: 'SACHET_RESPONSES_REPLY_OK' },
      ]);
      try {
        config.providers.xingchi.baseUrl = `http://127.0.0.1:${responsesGateway.port}/v1`;
        const responseEvents = [];
        const responseAdded = await runOcChat({
          providerId: 'xingchi', apiKey: 'sk-test-123', model: 'test-mini',
          conversationId: 'responses-smoke',
          options: { modelReasoning: { 'test-mini': { effort: 'low' } } },
          messages: [{ role: 'user', content: 'Run the smoke-test command using bash and report its result.' }],
          workdir: process.env.SACHET_WORKDIR, signal: controller.signal, emit: (event) => responseEvents.push(event),
        });
        assert.equal(responsesGateway.responsesAttempts, 2, 'Responses transport must make a tool round and a final round');
        assert.deepEqual(responsesGateway.responsePaths, ['/v1/responses', '/v1/responses']);
        for (const request of responsesGateway.requests) assert.equal(request.reasoning?.effort, 'low',
          'reasoning effort must reach Responses');
        const followUpInput = responsesGateway.requests[1]?.input;
        const functionOutputs = Array.isArray(followUpInput)
          ? followUpInput.filter((item) => item?.type === 'function_call_output')
          : [];
        const hasMarker = (value) => {
          if (typeof value === 'string') return value.includes('SACHET_RESPONSES_TOOL_OK');
          if (Array.isArray(value)) return value.some(hasMarker);
          if (value && typeof value === 'object') return Object.values(value).some(hasMarker);
          return false;
        };
        const hasExpectedToolOutput = functionOutputs.some((item) =>
          item.call_id === 'responses-smoke-tool' && hasMarker(item.output));
        // Keep diagnostics structural: a CI failure should tell us whether
        // the provider omitted the output, changed the call id, or encoded
        // output differently, without dumping prompt or provider payloads.
        const safeFollowUp = {
          inputTypes: Array.isArray(followUpInput)
            ? followUpInput.map((item) => typeof item?.type === 'string' ? item.type : typeof item)
            : typeof followUpInput,
          functionOutputs: functionOutputs.map((item) => ({
            callId: typeof item.call_id === 'string' ? item.call_id.slice(0, 100) : null,
            outputType: Array.isArray(item.output) ? 'array' : typeof item.output,
            outputArrayLength: Array.isArray(item.output) ? item.output.length : null,
            outputItemTypes: Array.isArray(item.output)
              ? item.output.slice(0, 10).map((part) => typeof part?.type === 'string' ? part.type : typeof part)
              : [],
            outputHasToolMarker: hasMarker(item.output),
            outputKeys: item.output && typeof item.output === 'object' && !Array.isArray(item.output)
              ? Object.keys(item.output).slice(0, 20) : [],
          })),
          hasPreviousResponseId: typeof responsesGateway.requests[1]?.previous_response_id === 'string',
        };
        assert.ok(hasExpectedToolOutput,
          `tool output must be sent back through Responses API; safe payload shape: ${JSON.stringify(safeFollowUp)}`);
        assert.ok(responseAdded.some((m) => m.role === 'assistant' && m.content.includes('SACHET_RESPONSES_REPLY_OK')),
          'Responses API final answer must reach app messages');
        assertToolContract(responseAdded, responseEvents, 'responses-smoke-tool', 'SACHET_RESPONSES_TOOL_OK');
      } finally { await responsesGateway.close(); }
    }
    console.log(JSON.stringify({ version: health.version, providerRequests: gateway.requests.length,
      realToolExecution: true, replyReceived: true, responsesTransport: health.version === '2.4.2' ? 'verified' : 'rejected-before-request',
      sampling: health.version === '1.19.6' ? 'explicitly-rejected; native defaults tested' : 'verified-at-provider' }));
  } catch (error) {
    // Only structural diagnostics: no prompts, credentials or provider bodies.
    console.error(JSON.stringify({ providerRequests: gateway.requests.length,
      providerRequestFields: gateway.requests.map((request) => Object.keys(request)),
      appEventTypes: events.map((e) => e.type), aborted: controller.signal.aborted }));
    throw error;
  } finally {
    clearTimeout(timer);
    await killServe();
    await gateway.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
