'use strict';
const crypto = require('crypto');
const log = require('./log');

// All durations use a process-local monotonic clock. UTC is for correlation,
// never for subtracting Android's clock from the guest's clock.
function createTrace(requestId, attemptId) {
  const id = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v) ? v : crypto.randomUUID();
  const ids = { requestId: id(requestId), attemptId: id(attemptId) };
  const start = performance.now();
  const marks = Object.create(null);
  const mark = (stage, fields = {}) => {
    const ms = Math.round((performance.now() - start) * 100) / 100;
    if (marks[stage] === undefined) marks[stage] = ms;
    log.inf('latency', JSON.stringify({ ...ids, utc: new Date().toISOString(), stage, ms, ...fields }));
    return ms;
  };
  const first = (stage, fields) => { if (marks[stage] === undefined) mark(stage, fields); };
  const summary = (outcome) => {
    const delta = (a, b) => marks[a] === undefined || marks[b] === undefined ? null : Math.max(0, marks[b] - marks[a]);
    mark('summary', { outcome, queueMs: delta('queue', 'dequeued'), engineReadyMs: delta('engine', 'engine_ready'),
      promptAckMs: delta('prompt_send', 'prompt_ack'), firstReasoningMs: marks.first_reasoning ?? null,
      firstTextMs: marks.first_text ?? null, opaqueEngineWaitMs: delta('prompt_ack', 'first_output'),
      engineToFirstTextForwardMs: delta('first_text', 'first_text_forwarded'),
      outputBeforeAck: marks.first_output === undefined || marks.prompt_ack === undefined ? null : marks.first_output < marks.prompt_ack,
      providerHeadersMs: null, providerConnectMs: null, totalMs: performance.now() - start });
  };
  mark('entry');
  return { ...ids, mark, first, summary };
}
module.exports = { createTrace };
