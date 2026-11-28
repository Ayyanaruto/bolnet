import { describe, expect, it } from 'vitest';
import { BreakerOpenError, CircuitBreaker } from './breaker.js';
import { fakeClock } from '../../test/helpers.js';

const fail = () => Promise.reject(new Error('upstream down'));
const succeed = () => Promise.resolve('price');

describe('CircuitBreaker', () => {
  it('passes calls through while closed', async () => {
    const breaker = new CircuitBreaker();
    await expect(breaker.run(succeed)).resolves.toBe('price');
    expect(breaker.state).toBe('closed');
  });

  it('opens after three consecutive failures', async () => {
    const breaker = new CircuitBreaker({ threshold: 3 });

    for (let i = 0; i < 2; i += 1) {
      await expect(breaker.run(fail)).rejects.toThrow('upstream down');
      expect(breaker.state, `after ${i + 1} failures`).toBe('closed');
    }

    await expect(breaker.run(fail)).rejects.toThrow('upstream down');
    expect(breaker.state).toBe('open');
  });

  it('refuses calls while open without touching upstream', async () => {
    const breaker = new CircuitBreaker({ threshold: 1 });
    await expect(breaker.run(fail)).rejects.toThrow();

    let called = false;
    await expect(
      breaker.run(async () => {
        called = true;
        return 'should not run';
      }),
    ).rejects.toBeInstanceOf(BreakerOpenError);
    expect(called).toBe(false);
  });

  it('a success resets the failure streak', async () => {
    const breaker = new CircuitBreaker({ threshold: 3 });
    await expect(breaker.run(fail)).rejects.toThrow();
    await expect(breaker.run(fail)).rejects.toThrow();
    await breaker.run(succeed);
    expect(breaker.consecutiveFailures).toBe(0);

    // Two more failures must not be enough, because the streak restarted.
    await expect(breaker.run(fail)).rejects.toThrow();
    await expect(breaker.run(fail)).rejects.toThrow();
    expect(breaker.state).toBe('closed');
  });

  it('becomes half-open after 60s and closes on a successful trial', async () => {
    const clock = fakeClock();
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000, now: clock.now });

    await expect(breaker.run(fail)).rejects.toThrow();
    expect(breaker.state).toBe('open');

    clock.advance(59_999);
    expect(breaker.state).toBe('open');

    clock.advance(1);
    expect(breaker.state).toBe('half-open');

    await expect(breaker.run(succeed)).resolves.toBe('price');
    expect(breaker.state).toBe('closed');
  });

  it('a failed trial starts a fresh cool-off instead of admitting more calls', async () => {
    const clock = fakeClock();
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000, now: clock.now });

    await expect(breaker.run(fail)).rejects.toThrow();
    clock.advance(60_000);
    expect(breaker.state).toBe('half-open');

    await expect(breaker.run(fail)).rejects.toThrow('upstream down');
    expect(breaker.state).toBe('open');

    clock.advance(59_999);
    expect(breaker.state).toBe('open');
  });

  it('admits only one trial call when several arrive together', async () => {
    const clock = fakeClock();
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000, now: clock.now });
    await expect(breaker.run(fail)).rejects.toThrow();
    clock.advance(60_000);

    let attempts = 0;
    const slowTrial = async () => {
      attempts += 1;
      await new Promise((r) => setTimeout(r, 10));
      return 'price';
    };

    const results = await Promise.allSettled([
      breaker.run(slowTrial),
      breaker.run(slowTrial),
      breaker.run(slowTrial),
    ]);

    // Exactly one reached upstream; a recovering service must not be stampeded.
    expect(attempts).toBe(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('reports isOpen so callers can skip work entirely', async () => {
    const breaker = new CircuitBreaker({ threshold: 1 });
    expect(breaker.isOpen).toBe(false);
    await expect(breaker.run(fail)).rejects.toThrow();
    expect(breaker.isOpen).toBe(true);
  });
});
