import { describe, expect, it } from 'vitest';
import { MemorySessionStore } from './store.js';
import { fakeClock, makeRecord } from '../../test/helpers.js';

describe('MemorySessionStore', () => {
  it('creates a session on first use, so a caller never hits a missing one', () => {
    const store = new MemorySessionStore();
    const session = store.getOrCreate('a');
    expect(session.id).toBe('a');
    expect(store.size).toBe(1);
  });

  it('returns the same session for the same id', () => {
    const store = new MemorySessionStore();
    const first = store.getOrCreate('a');
    first.lastCommodity = 'Onion';
    store.save(first);

    expect(store.getOrCreate('a').lastCommodity).toBe('Onion');
  });

  it('keeps sessions separate', () => {
    const store = new MemorySessionStore();
    const a = store.getOrCreate('a');
    a.lastCommodity = 'Onion';
    store.save(a);

    expect(store.getOrCreate('b').lastCommodity).toBeUndefined();
  });

  it('remembers what a follow-up needs and nothing more', () => {
    const store = new MemorySessionStore();
    const session = store.getOrCreate('a');
    session.lastCommodity = 'Onion';
    session.lastMarket = { market: 'Lasalgaon', district: 'Nashik', state: 'Maharashtra' };
    session.lastRecord = makeRecord();
    store.save(session);

    const loaded = store.getOrCreate('a');
    expect(loaded.lastRecord?.modalPrice).toBe(1850);
    // Nothing identifying the caller is stored; the shape has no such field.
    expect(Object.keys(loaded)).not.toContain('phone');
    expect(Object.keys(loaded)).not.toContain('callerId');
  });

  it('expires a session after its TTL', () => {
    const clock = fakeClock();
    const store = new MemorySessionStore({ ttlMs: 30 * 60_000, now: clock.now });

    const session = store.getOrCreate('a');
    session.lastCommodity = 'Onion';
    store.save(session);

    clock.advance(29 * 60_000);
    expect(store.get('a')?.lastCommodity).toBe('Onion');

    clock.advance(2 * 60_000);
    expect(store.get('a')).toBeUndefined();
  });

  it('activity keeps a session alive', () => {
    const clock = fakeClock();
    const store = new MemorySessionStore({ ttlMs: 30 * 60_000, now: clock.now });

    store.save(store.getOrCreate('a'));
    clock.advance(20 * 60_000);
    store.save(store.getOrCreate('a')); // touched
    clock.advance(20 * 60_000);

    expect(store.get('a')).toBeDefined();
  });

  it('caps how many sessions it will hold', () => {
    // A flood of distinct session ids must not exhaust memory.
    const store = new MemorySessionStore({ maxSessions: 10 });
    for (let i = 0; i < 50; i += 1) store.save(store.getOrCreate(`s${i}`));
    expect(store.size).toBeLessThanOrEqual(10);
  });

  it('evicts the least recently used first', () => {
    const store = new MemorySessionStore({ maxSessions: 3 });
    for (const id of ['a', 'b', 'c']) store.save(store.getOrCreate(id));

    store.save(store.getOrCreate('a')); // 'a' is now most recent
    store.save(store.getOrCreate('d')); // forces an eviction

    expect(store.get('a')).toBeDefined();
    expect(store.get('b')).toBeUndefined();
  });

  it('deletes on request', () => {
    const store = new MemorySessionStore();
    store.save(store.getOrCreate('a'));
    store.delete('a');
    expect(store.get('a')).toBeUndefined();
  });
});
