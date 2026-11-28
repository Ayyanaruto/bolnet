/**
 * Conversation state.
 *
 * Behind an interface because scaling past one instance needs Redis, and that
 * should be one new file implementing this contract rather than a change to
 * the engine. The in-memory version is correct for a single container, which
 * is what the hackathon ships.
 *
 * What is deliberately *not* stored: anything identifying the caller. The
 * phone channel never receives a number, and a session holds only the last
 * crop, the last mandi and the last answer — enough for "और पिंपलगाँव का?" to
 * work and nothing more.
 */

import type { MarketRef, PriceRecord } from '../../shared/types.js';

export interface Session {
  id: string;
  /** Canonical commodity under discussion, for bare-mandi follow-ups. */
  lastCommodity?: string;
  /** Last resolved mandi, for "किसी और मंडी" comparisons. */
  lastMarket?: MarketRef;
  /** Last record quoted, which the next answer compares against. */
  lastRecord?: PriceRecord;
  /** Last reply, so "फिर से बोलिए" can repeat it verbatim. */
  lastReply?: string;
  /** Open disambiguation menu, if the caller was asked to choose. */
  pendingOptions?: MarketRef[];
  /**
   * A nearby mandi we offered to check ("Yeola में देखूँ?"), so that a plain
   * "हाँ" has something to accept.
   */
  pendingNearby?: MarketRef;
  /** The crop the pending menu is about. */
  pendingCommodity?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SessionStore {
  get(id: string): Session | undefined;
  /** Creates on first use, so a caller never hits a missing-session error. */
  getOrCreate(id: string): Session;
  save(session: Session): void;
  delete(id: string): void;
  /** Count of live sessions, for metrics. */
  readonly size: number;
}

/** Sessions idle longer than this are dropped. */
const DEFAULT_TTL_MS = 30 * 60_000;

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** Hard cap, so a flood of session ids cannot exhaust memory. */
  private readonly maxSessions: number;

  constructor(options: { ttlMs?: number; now?: () => number; maxSessions?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
    this.maxSessions = options.maxSessions ?? 10_000;
  }

  get(id: string): Session | undefined {
    const session = this.sessions.get(id);
    if (session === undefined) return undefined;

    if (this.now() - session.updatedAt > this.ttlMs) {
      this.sessions.delete(id);
      return undefined;
    }
    return session;
  }

  getOrCreate(id: string): Session {
    const existing = this.get(id);
    if (existing !== undefined) return existing;

    this.evictIfNeeded();
    const created: Session = { id, createdAt: this.now(), updatedAt: this.now() };
    this.sessions.set(id, created);
    return created;
  }

  save(session: Session): void {
    session.updatedAt = this.now();
    // Re-insert so iteration order tracks recency for eviction.
    this.sessions.delete(session.id);
    this.sessions.set(session.id, session);
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Drops expired sessions, then the oldest if still over the cap. */
  private evictIfNeeded(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, session] of this.sessions) {
      if (session.updatedAt <= cutoff) this.sessions.delete(id);
    }

    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next();
      if (oldest.done === true) break;
      this.sessions.delete(oldest.value);
    }
  }
}
