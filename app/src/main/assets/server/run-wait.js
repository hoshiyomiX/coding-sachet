'use strict';

// Deadlines are monotonic. Only real phase transitions/progress renew them;
// replayed schedules and transport/session heartbeats cannot keep a run alive.
class RunWait {
  constructor({ first, stream, tool, now = () => performance.now() }) {
    this.now = now;
    this.budgets = { waiting: first, streaming: stream, tool };
    this.phase = 'waiting';
    this.deadline = now() + first;
    this.steps = new Set();
    this.retries = new Set();
    this.completedTools = new Set();
    this.retryLimit = null;
    this.waitStarted = now();
    this.waitSource = 'prompt';
  }
  enter(phase, extra = 0) {
    this.phase = phase;
    this.deadline = this.now() + this.budgets[phase] + extra;
  }
  event(rec) {
    const d = rec.data || {};
    const type = rec.type;
    if (type === 'session.retry.scheduled') {
      const attempt = Number.isSafeInteger(d.attempt) && d.attempt > 0 ? d.attempt : null;
      const key = `${d.assistantMessageID || ''}:${attempt}`;
      if (this.retries.has(key)) return;
      this.retries.add(key);
      // V2 schema: at is an epoch-millisecond retry timestamp. Convert once;
      // malformed/unknown schedules use the bounded first-output fallback.
      const delay = Number.isSafeInteger(d.at) && d.at >= Date.now() - 1000 && d.at <= Date.now() + 120000
        ? Math.max(0, d.at - Date.now()) : null;
      this.enter('waiting', delay || 0);
      if (this.retryLimit === null) this.retryLimit = this.now() + Math.min(480000, this.budgets.waiting + 120000);
      this.waitStarted = this.now();
      this.waitSource = 'retry';
      const status = Number.isInteger(d.error?.status) && d.error.status >= 400 && d.error.status <= 599
        ? d.error.status : null;
      return { stage: 'retry_wait', attempt, retryAfterMs: delay, statusCode: status,
        category: status === 429 ? 'rate_limit' : status >= 500 ? 'upstream' : 'unknown' };
    }
    if (type === 'session.step.started') {
      const id = d.assistantMessageID;
      if (id && !this.steps.has(id)) {
        this.steps.add(id);
        this.enter('waiting');
        // Keep retry/tool wait origin for the subsequent first-output metric.
        if (this.waitSource === null) {
          this.waitStarted = this.now();
          this.waitSource = 'step';
        }
        return { stage: 'waiting_next' };
      }
    } else if (/^session\.(text|reasoning)\.delta$/.test(type) && d.delta) {
      this.enter('streaming');
      this.retryLimit = null;
      if (this.waitSource !== null) {
        const info = { stage: 'step_output', waitSource: this.waitSource, waitMs: this.now() - this.waitStarted };
        this.waitSource = null;
        return info;
      }
    } else if (/^session\.tool\.(input\.(started|delta|ended)|called|progress)$/.test(type)) {
      this.enter('tool');
    } else if (/^session\.tool\.(success|succeeded|failed)$/.test(type)) {
      const key = `${d.assistantMessageID || ''}:${d.id ?? d.callID ?? d.callId ?? d.toolCallID ?? d.toolCallId ?? ''}`;
      if (this.completedTools.has(key)) return;
      this.completedTools.add(key);
      this.enter('waiting');
      this.waitStarted = this.now();
      this.waitSource = 'tool';
      return { stage: 'waiting_next' };
    } else if (/^session\.compaction\.(started|ended)$/.test(type)) {
      this.enter('waiting');
    } else if (type === 'message.part.updated') {
      // Legacy snapshots still receive a bounded normal progress budget.
      this.enter('streaming');
    }
  }
  remaining(openTools) {
    // A second concurrent tool may still be running after another completes.
    const deadline = this.deadline + (openTools && this.phase !== 'tool'
      ? Math.max(0, this.budgets.tool - this.budgets[this.phase]) : 0);
    return Math.max(1, Math.min(deadline, this.retryLimit ?? Infinity) - this.now());
  }
}
module.exports = { RunWait };
