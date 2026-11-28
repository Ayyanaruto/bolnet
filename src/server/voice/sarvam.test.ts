/**
 * Sarvam adapter tests.
 *
 * The shapes asserted here were read off live responses on 2026-11-28, not
 * from documentation — including the header name, which is
 * `api-subscription-key` rather than an Authorization bearer token.
 */

import { describe, expect, it } from 'vitest';
import { SarvamVoice } from './sarvam.js';
import { silentLogger } from '../../test/helpers.js';

/** A stub that records what was sent and replies with a chosen body. */
function stub(body: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Headers; body: BodyInit | null }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: (init?.body ?? null) as BodyInit | null,
    });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;

  return { impl, calls };
}

function voice(fetchImpl: typeof fetch): SarvamVoice {
  return new SarvamVoice({ apiKey: 'test-key', logger: silentLogger(), fetchImpl });
}

describe('transcribe', () => {
  it('reads the transcript from the real response shape', async () => {
    const { impl } = stub({
      request_id: '20261128_abc',
      transcript: 'लासलगाँव में प्याज़ का भाव',
      language_code: 'hi-IN',
    });

    const result = await voice(impl).transcribe(new Uint8Array([1, 2, 3]));
    expect(result).toBe('लासलगाँव में प्याज़ का भाव');
  });

  it('authenticates with api-subscription-key, not a bearer token', async () => {
    const { impl, calls } = stub({ transcript: 'x' });
    await voice(impl).transcribe(new Uint8Array([1]));

    expect(calls[0]?.headers.get('api-subscription-key')).toBe('test-key');
    expect(calls[0]?.headers.get('authorization')).toBeNull();
  });

  it('posts to the speech-to-text endpoint as multipart', async () => {
    const { impl, calls } = stub({ transcript: 'x' });
    await voice(impl).transcribe(new Uint8Array([1]));

    expect(calls[0]?.url).toContain('/speech-to-text');
    expect(calls[0]?.body).toBeInstanceOf(FormData);
  });

  it('throws on an unexpected shape rather than returning an empty transcript', async () => {
    // A silent empty string would be sent to the parser as a real utterance.
    const { impl } = stub({ unexpected: true });
    await expect(voice(impl).transcribe(new Uint8Array([1]))).rejects.toThrow(/unexpected shape/);
  });

  it('surfaces an upstream failure so the caller can fall back', async () => {
    const { impl } = stub('rate limited', 429);
    await expect(voice(impl).transcribe(new Uint8Array([1]))).rejects.toThrow(/HTTP 429/);
  });

  it('never puts the key in the error message', async () => {
    const { impl } = stub('denied', 403);
    await expect(voice(impl).transcribe(new Uint8Array([1]))).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('test-key') }) as Error,
    );
  });
});

describe('speak', () => {
  it('decodes the base64 WAV from audios[0]', async () => {
    const wav = Buffer.from('RIFF....WAVEfmt ');
    const { impl } = stub({ request_id: 'r', audios: [wav.toString('base64')] });

    const audio = await voice(impl).speak('नमस्ते');
    expect(Buffer.from(audio).subarray(0, 4).toString()).toBe('RIFF');
  });

  it('sends the documented JSON body', async () => {
    const { impl, calls } = stub({ audios: [Buffer.from('x').toString('base64')] });
    await voice(impl).speak('नमस्ते');

    const sent = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>;
    expect(calls[0]?.url).toContain('/text-to-speech');
    expect(sent.language_code).toBe('hi-IN');
    expect(sent.text).toBe('नमस्ते');
    expect(String(sent.model)).toContain('bulbul');
  });

  it('truncates past the documented 2,500 character ceiling', async () => {
    const { impl, calls } = stub({ audios: [Buffer.from('x').toString('base64')] });
    await voice(impl).speak('क'.repeat(5_000));

    const sent = JSON.parse(String(calls[0]?.body)) as { text: string };
    expect(sent.text.length).toBeLessThanOrEqual(2_500);
  });

  it('throws when no audio comes back', async () => {
    const { impl } = stub({ request_id: 'r', audios: [] });
    await expect(voice(impl).speak('नमस्ते')).rejects.toThrow(/unexpected shape/);
  });
});
