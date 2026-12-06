'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RunWait } = require('../run-wait');

test('metadata, empty progress and duplicate waiting markers cannot renew a deadline', () => {
  let now = 0;
  const wait = new RunWait({ firstMs: 240, silenceMs: 60, toolMs: 480, now: () => now });
  for (now = 10; now <= 250; now += 10) {
    wait.event({ type: 'session.metadata' });
    wait.event({ type: 'session.step.started' });
  }
  assert.equal(wait.remaining(), 0);
  now = 300;
  wait.event({ type: 'session.text.delta' }, { progress: true });
  assert.equal(wait.remaining(), 60);
  now = 310;
  wait.event({ type: 'session.compaction.started' });
  const deadline = wait.deadline;
  now = 320;
  wait.event({ type: 'session.compaction.started' });
  assert.equal(wait.deadline, deadline);
});

test('tool follow-up uses first-output budget, remaining open tools keep tool budget', () => {
  let now = 0;
  const wait = new RunWait({ firstMs: 240, silenceMs: 60, toolMs: 480, now: () => now });
  wait.event({ type: 'session.tool.called' }, { progress: true, openTools: true });
  now = 10;
  wait.event({ type: 'session.tool.success' }, { progress: true, openTools: true });
  assert.equal(wait.remaining(), 480);
  now = 20;
  wait.event({ type: 'session.tool.success' }, { progress: true });
  assert.equal(wait.remaining(), 240);
  wait.event({ type: 'session.step.started' });
  assert.equal(wait.remaining(), 240);
});

test('retry attempts cannot exceed the absolute sequence cap; genuine output resets it', () => {
  let now = 0;
  const wait = new RunWait({ firstMs: 240, silenceMs: 60, toolMs: 480, now: () => now });
  wait.event({ type: 'session.retry.scheduled' }, { retryDelay: 99999 });
  assert.equal(wait.deadline, 480);
  for (now = 100; now < 600; now += 100) wait.event({ type: 'session.retry.scheduled' }, { retryDelay: 99999 });
  assert.equal(wait.remaining(), 0);
  wait.event({ type: 'session.text.delta' }, { progress: true });
  assert.equal(wait.retryDeadline, null);
});
