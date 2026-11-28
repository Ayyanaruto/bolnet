/**
 * Server-sent events for the "what Bolnet is doing" panel.
 *
 * Chosen over WebSockets because the traffic is one-directional and SSE
 * survives the proxies and mobile networks this will actually run behind.
 *
 * Steps are buffered per session so the panel shows the whole turn even when
 * the browser subscribes a moment after the turn starts — otherwise the first
 * step, which is the one explaining what was heard, is routinely missed.
 */

import type { Step } from '../shared/types.js';

type Subscriber = (step: Step) => void;

/** Steps retained per session, enough to cover a few turns. */
const BUFFER_LIMIT = 50;

/** Idle sessions are forgotten, so a long-running server does not accumulate. */
const SESSION_TTL_MS = 30 * 60_000;

interface SessionEvents {
  buffer: Step[];
  subscribers: Set<Subscriber>;
  touchedAt: number;
}

export class EventHub {
  private readonly sessions = new Map<string, SessionEvents>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** Records a step and fans it out to anyone listening. */
  publish(sessionId: string, step: Step): void {
    const entry = this.entry(sessionId);
    entry.buffer.push(step);
    if (entry.buffer.length > BUFFER_LIMIT) entry.buffer.shift();

    for (const subscriber of entry.subscribers) {
      try {
        subscriber(step);
      } catch {
        // A broken client must not interrupt the turn that is producing steps.
      }
    }
  }

  /**
   * Subscribes to a session, replaying what has already happened.
   * Returns an unsubscribe function.
   */
  subscribe(sessionId: string, subscriber: Subscriber): () => void {
    const entry = this.entry(sessionId);
    entry.subscribers.add(subscriber);

    for (const step of entry.buffer) {
      try {
        subscriber(step);
      } catch {
        // Ignore: replay is best-effort.
      }
    }

    return () => {
      entry.subscribers.delete(subscriber);
    };
  }

  /** Steps so far, for tests and for a client that polls instead. */
  history(sessionId: string): Step[] {
    return [...(this.sessions.get(sessionId)?.buffer ?? [])];
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  private entry(sessionId: string): SessionEvents {
    this.sweep();
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) {
      existing.touchedAt = this.now();
      return existing;
    }

    const created: SessionEvents = {
      buffer: [],
      subscribers: new Set(),
      touchedAt: this.now(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private sweep(): void {
    const cutoff = this.now() - SESSION_TTL_MS;
    for (const [id, entry] of this.sessions) {
      // Never drop a session someone is still watching.
      if (entry.touchedAt <= cutoff && entry.subscribers.size === 0) {
        this.sessions.delete(id);
      }
    }
  }
}
