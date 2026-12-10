/**
 * Async Event Queue & Notification Worker.
 * Decouples collaborator emails/push fan-out from synchronous trip mutations.
 * Demonstrates the async failure boundary: API writes succeed even if the
 * downstream notification provider is degraded or down; failed jobs retry and
 * move to a Dead-Letter Queue (DLQ) without blocking trip saves.
 */
export class NotificationQueue {
  constructor({ maxRetries = 2, providerFn } = {}) {
    this.maxRetries = maxRetries;
    this.providerFn = providerFn ?? (async (event) => ({ delivered: true, eventId: event.eventId }));
    this.pending = [];
    this.delivered = [];
    this.dlq = [];
  }

  enqueue(event) {
    this.pending.push({ event, attempts: 0 });
  }

  async drain() {
    const queue = this.pending.splice(0, this.pending.length);
    for (const job of queue) {
      let succeeded = false;
      while (job.attempts <= this.maxRetries && !succeeded) {
        job.attempts += 1;
        try {
          const result = await this.providerFn(job.event);
          this.delivered.push({ event: job.event, attempts: job.attempts, result });
          succeeded = true;
        } catch (err) {
          if (job.attempts > this.maxRetries) {
            this.dlq.push({
              event: job.event,
              attempts: job.attempts,
              error: err.message,
            });
          }
        }
      }
    }
    return {
      delivered: this.delivered.length,
      dlq: this.dlq.length,
      pending: this.pending.length,
    };
  }
}
