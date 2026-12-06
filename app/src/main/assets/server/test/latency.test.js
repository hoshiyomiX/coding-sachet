'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const log = require('../log');
const { createTrace } = require('../latency');

test('arrival and forwarding before ack retain separate marks; missing ack stays unknown', () => {
  const rows = [];
  const previous = log.inf;
  log.inf = (module, json) => { if (module === 'latency') rows.push(JSON.parse(json)); };
  try {
    const trace = createTrace('turn-before-ack', 'attempt-1');
    trace.first('first_output');
    trace.first('first_text');
    trace.first('first_text_forwarded');
    trace.summary('error');
    const missing = rows.at(-1);
    assert.equal(missing.outputBeforeAck, null);
    assert.equal(missing.promptAckMs, null);
    assert.equal(missing.outcome, 'error');
    assert.ok(missing.engineToFirstTextForwardMs >= 0);
    trace.mark('prompt_ack');
    trace.summary('done');
    assert.equal(rows.at(-1).outputBeforeAck, true);
    assert.equal(rows.at(-1).opaqueEngineWaitMs, 0);
  } finally { log.inf = previous; }
});

test('trace correlates attempts, preserves first observation, and leaves upstream timings unknown', async () => {
  const rows = [];
  const previous = log.inf;
  log.inf = (module, json) => { if (module === 'latency') rows.push(JSON.parse(json)); };
  try {
    const trace = createTrace('turn-1', 'attempt-1');
    trace.mark('queue');
    await new Promise((resolve) => setTimeout(resolve, 20));
    trace.mark('dequeued');
    trace.mark('prompt_send');
    trace.mark('prompt_ack');
    await new Promise((resolve) => setTimeout(resolve, 30));
    trace.first('first_output');
    trace.first('first_text');
    trace.first('first_text');
    trace.summary('done');
    assert.ok(rows.every((row) => row.requestId === 'turn-1' && row.attemptId === 'attempt-1'));
    assert.equal(rows.filter((row) => row.stage === 'first_text').length, 1);
    const summary = rows.at(-1);
    assert.ok(summary.queueMs >= 15);
    assert.ok(summary.opaqueEngineWaitMs >= 20);
    assert.equal(summary.engineReadyMs, null);
    assert.equal(summary.firstReasoningMs, null);
    assert.equal(summary.providerConnectMs, null);
    assert.equal(summary.providerHeadersMs, null);
    assert.ok(summary.totalMs >= summary.firstTextMs);
    const invalid = createTrace('secret\ninvalid', 'also invalid');
    assert.match(invalid.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(JSON.stringify(rows).includes('secret'), false);
  } finally { log.inf = previous; }
});
