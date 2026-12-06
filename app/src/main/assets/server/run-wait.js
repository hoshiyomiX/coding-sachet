'use strict';

// Process-local monotonic deadlines. Transport traffic never renews a wait.
class RunWait {
  constructor({ firstMs, silenceMs, toolMs, now = () => performance.now() }) {
    Object.assign(this, { firstMs, silenceMs, toolMs, now });
    this.phase = 'waiting';
    this.deadline = now() + firstMs;
    this.retryDeadline = null;
    this.lastTransportAt = now();
    this.lastProgressAt = now();
  }
  event(rec, { progress = false, openTools = false, retryDelay = 0 } = {}) {
    const now = this.now();
    this.lastTransportAt = now;
    const type = rec.type || '';
    const old = this.phase;
    if (progress) {
      this.lastProgressAt = now;
      this.retryDeadline = null;
      this.retryKey = null;
      this.phase = openTools ? 'tool' : (/^session\.tool\.(success|succeeded|failed)$/.test(type) ||
        (type === 'session.step.ended' && /tool[-_]calls/.test(rec.data?.finishReason ?? rec.data?.finish ?? ''))) ? 'waiting' : 'generating';
      this.deadline = now + (this.phase === 'tool' ? this.toolMs : this.phase === 'waiting' ? this.firstMs : this.silenceMs);
    } else if (type === 'session.retry.scheduled') {
      const key = `${rec.data?.attempt ?? ''}:${rec.data?.at ?? ''}`;
      if (this.retryKey === key) return false;
      this.retryKey = key;
      this.retryDeadline ??= now + Math.min(this.toolMs, this.firstMs + 120000);
      this.phase = 'retry';
      this.deadline = Math.min(this.retryDeadline, now + Math.min(this.firstMs, Math.max(0, retryDelay || 0)) + this.firstMs);
    } else if ((type === 'session.step.started' || /^session\.compaction\./.test(type)) && old === 'generating') {
      this.phase = openTools ? 'tool' : 'waiting';
      this.deadline = now + (openTools ? this.toolMs : this.firstMs);
    }
    return old !== this.phase;
  }
  remaining() { return Math.max(0, this.deadline - this.now()); }
}
module.exports = { RunWait };
