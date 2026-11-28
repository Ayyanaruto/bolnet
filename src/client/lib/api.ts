/**
 * The server, from the browser's point of view.
 */

import type { Capabilities, Step, TurnResult } from '../../shared/types.js';

/**
 * A session id per browser tab, kept in sessionStorage so a reload continues
 * the same conversation while a second tab starts a fresh one.
 *
 * It is a random string and nothing else — no caller identity is involved.
 */
export function getSessionId(): string {
  const key = 'bolnet.sessionId';
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing !== null && existing !== '') return existing;
    const created = `web-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    window.sessionStorage.setItem(key, created);
    return created;
  } catch {
    // Private mode or blocked storage: an in-memory id still works for this
    // page view, which is all a conversation needs.
    return `web-${Math.random().toString(36).slice(2, 12)}`;
  }
}

export class ApiError extends Error {}

export async function postTurn(
  sessionId: string,
  input: { text?: string; keypad?: string },
): Promise<TurnResult> {
  const response = await fetch('/api/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...input }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new ApiError(`turn failed (${response.status}) ${detail}`.trim());
  }

  return (await response.json()) as TurnResult;
}

export async function getCapabilities(): Promise<Capabilities> {
  const response = await fetch('/api/capabilities');
  if (!response.ok) throw new ApiError(`capabilities failed (${response.status})`);
  return (await response.json()) as Capabilities;
}

/**
 * Subscribes to the step log. Returns a function that closes the stream.
 *
 * `EventSource` reconnects on its own, which is the main reason it is used
 * here rather than a hand-rolled fetch stream.
 */
export function subscribeToSteps(
  sessionId: string,
  onStep: (step: Step) => void,
): () => void {
  const source = new EventSource(`/api/events?sessionId=${encodeURIComponent(sessionId)}`);

  source.addEventListener('step', (event) => {
    try {
      onStep(JSON.parse((event as MessageEvent<string>).data) as Step);
    } catch {
      // A malformed frame is not worth breaking the panel over.
    }
  });

  return () => source.close();
}
