/**
 * Sarvam voice from the browser.
 *
 * Recording goes through `MediaRecorder` and the bytes are transcribed on the
 * server, so the API key never reaches the browser.
 *
 * Every function here degrades rather than fails. If the server answers 501
 * (no key), 502 (upstream trouble) or the network drops, the caller falls back
 * to the browser's own speech — a worse voice is far better than a dead
 * button, and the caption carries the exact text either way.
 */

/** Longest recording accepted upstream. */
const MAX_RECORDING_MS = 30_000;

/** Stop automatically after this much silence, so the caller need not press again. */
const SILENCE_STOP_MS = 1_800;

export function isRecordingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof MediaRecorder !== 'undefined' &&
    navigator.mediaDevices !== undefined
  );
}

/** Picks a container the browser can actually produce. */
function pickMimeType(): string | undefined {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return undefined;
}

export interface Recording {
  blob: Blob;
  mimeType: string;
}

/**
 * Records until the caller stops speaking, then resolves with the audio.
 *
 * Silence detection runs off an `AnalyserNode` rather than a fixed timer, so a
 * caller who thinks for a moment is not cut off mid-question.
 */
export class VoiceRecorder {
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  async start(onSilence: () => void): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.stream = stream;

    const mimeType = pickMimeType();
    const recorder = new MediaRecorder(stream, mimeType === undefined ? {} : { mimeType });
    this.recorder = recorder;
    recorder.start();

    // Hard ceiling, since upstream refuses anything longer.
    const maxTimer = window.setTimeout(onSilence, MAX_RECORDING_MS);

    try {
      const context = new AudioContext();
      this.audioContext = context;
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaStreamSource(stream).connect(analyser);

      const samples = new Uint8Array(analyser.frequencyBinCount);
      let quietSince: number | null = null;
      let heardAnything = false;

      const tick = (): void => {
        if (this.recorder === null || this.recorder.state !== 'recording') return;

        analyser.getByteTimeDomainData(samples);
        // Deviation from the 128 midpoint is loudness; the threshold is low
        // enough to count a quiet speaker on a noisy line.
        let peak = 0;
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128));

        const speaking = peak > 6;
        if (speaking) {
          heardAnything = true;
          quietSince = null;
        } else if (heardAnything) {
          quietSince ??= Date.now();
          if (Date.now() - quietSince > SILENCE_STOP_MS) {
            window.clearTimeout(maxTimer);
            onSilence();
            return;
          }
        }

        window.requestAnimationFrame(tick);
      };
      window.requestAnimationFrame(tick);
    } catch {
      // No AudioContext: the hard ceiling still stops the recording.
    }
  }

  /** Stops and returns what was recorded. */
  async stop(): Promise<Recording | null> {
    const recorder = this.recorder;
    if (recorder === null) return null;

    const chunks: Blob[] = [];
    const finished = new Promise<void>((resolve) => {
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => resolve();
    });

    if (recorder.state !== 'inactive') recorder.stop();
    await finished;
    this.cleanup();

    if (chunks.length === 0) return null;
    const mimeType = recorder.mimeType === '' ? 'audio/webm' : recorder.mimeType;
    return { blob: new Blob(chunks, { type: mimeType }), mimeType };
  }

  /** Abandons the recording without returning audio. */
  cancel(): void {
    if (this.recorder !== null && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.recorder = null;
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
  }
}

/** Sends audio for transcription. Returns null when the server cannot help. */
export async function transcribeViaServer(recording: Recording): Promise<string | null> {
  const form = new FormData();
  form.append('file', recording.blob, 'audio.webm');

  try {
    const response = await fetch('/api/stt', { method: 'POST', body: form });
    // 501 means no key is configured; anything else failed for its own reason.
    if (!response.ok) return null;

    const body = (await response.json()) as { transcript?: string };
    const transcript = body.transcript?.trim() ?? '';
    return transcript === '' ? null : transcript;
  } catch {
    return null;
  }
}

/**
 * Plays a Hindi sentence using Sarvam's voice.
 *
 * Resolves false when the server could not produce audio, so the caller can
 * fall back to browser synthesis instead of leaving the line silent.
 */
export async function speakViaServer(text: string): Promise<boolean> {
  let url: string | null = null;
  try {
    const response = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) return false;

    const blob = await response.blob();
    url = URL.createObjectURL(blob);
    const audio = new Audio(url);

    await new Promise<void>((resolve, reject) => {
      audio.onended = () => resolve();
      audio.onerror = () => reject(new Error('playback failed'));
      void audio.play().catch(reject);
    });
    return true;
  } catch {
    return false;
  } finally {
    if (url !== null) URL.revokeObjectURL(url);
  }
}
