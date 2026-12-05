'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RunWait } = require('../run-wait');

test('new step waits for output; replay and heartbeat cannot renew deadline', () => {
  let now = 0;
  const w = new RunWait({ first: 240, stream: 60, tool: 480, now: () => now });
  w.event({ type: 'session.text.delta', data: { delta: 'a' } });
  now = 50;
  w.event({ type: 'session.step.started', data: { assistantMessageID: 'next' } });
  now = 120;
  assert.equal(w.remaining(false), 170);
  w.event({ type: 'session.step.started', data: { assistantMessageID: 'next' } });
  w.event({ type: 'session.inbox.delivered', data: {} });
  assert.equal(w.remaining(false), 170);
  w.event({ type: 'session.text.delta', data: { delta: 'b' } });
  assert.equal(w.remaining(false), 60);
});
test('retry schedule is bounded, replay cannot extend it, diagnostics exclude payload', () => {
  let now = 0;
  const w = new RunWait({ first: 240, stream: 60, tool: 480, now: () => now });
  const r = { type: 'session.retry.scheduled', data: { assistantMessageID: 'a', attempt: 2,
    at: Date.now() + 80000, error: { status: 429, message: 'secret' } } };
  const info = w.event(r);
  assert.equal(info.category, 'rate_limit');
  assert.ok(info.retryAfterMs > 79000 && info.retryAfterMs <= 80000);
  assert.equal(JSON.stringify(info).includes('secret'), false);
  const deadline = w.deadline;
  now = 100;
  assert.equal(w.event(r), undefined);
  assert.equal(w.deadline, deadline);
  assert.equal(w.event({ type: r.type, data: { attempt: 3, at: Number.MAX_SAFE_INTEGER } }).retryAfterMs, null);
  assert.equal(w.remaining(false), 240);
  now += 241;
  assert.equal(w.remaining(false), 1);
});
test('completed tool permits slow follow-up; other open tools keep tool budget', () => {
  const w = new RunWait({ first: 240, stream: 60, tool: 480, now: () => 0 });
  w.event({ type: 'session.tool.called' });
  assert.equal(w.remaining(true), 480);
  w.event({ type: 'session.tool.success' });
  assert.equal(w.remaining(false), 240);
  assert.equal(w.remaining(true), 480);
});

test('distinct retries and heartbeats cannot exceed the retry sequence limit', () => {
  let now = 0;
  const w = new RunWait({ first: 240000, stream: 60000, tool: 480000, now: () => now });
  w.event({ type: 'session.retry.scheduled', data: { attempt: 1 } });
  assert.equal(w.retryLimit, 360000);
  now = 350000;
  w.event({ type: 'session.retry.scheduled', data: { attempt: 2 } });
  w.event({ type: 'session.inbox.delivered' });
  assert.equal(w.remaining(false), 10000);
  now = 360001;
  assert.equal(w.remaining(false), 1);
});
