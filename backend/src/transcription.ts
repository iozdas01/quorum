import { readFile } from 'node:fs/promises';
import { newId, logger } from './utils.js';
import type { TranscriptChunk } from './state.js';

// ---------------------------------------------------------------------------
// TranscriptSource interface
// ---------------------------------------------------------------------------

export interface TranscriptSource {
  onChunk(handler: (chunk: TranscriptChunk) => void): void;
  start(sessionId: string): Promise<void>;
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// DemoLine — shape of each entry in a demo transcript JSON file
// ---------------------------------------------------------------------------

interface DemoLine {
  t_ms: number;
  speaker: string;
  text: string;
}

interface DemoTranscript {
  breakout_id: string;
  lines: DemoLine[];
}

// ---------------------------------------------------------------------------
// MockTranscriptSource — replays a demo transcript at configurable speed
// ---------------------------------------------------------------------------

export class MockTranscriptSource implements TranscriptSource {
  private readonly path: string;
  private readonly speedMultiplier: number;
  private handler: ((chunk: TranscriptChunk) => void) | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private sessionId = '';

  constructor(
    path: string,
    options: { speedMultiplier?: number; onError?: (err: Error) => void } = {},
  ) {
    this.path = path;
    // speedMultiplier: 0 means emit all chunks immediately (used in tests)
    this.speedMultiplier = options.speedMultiplier ?? 1.0;
  }

  onChunk(handler: (chunk: TranscriptChunk) => void): void {
    this.handler = handler;
  }

  async start(sessionId: string): Promise<void> {
    this.sessionId = sessionId;
    const raw = await readFile(this.path, 'utf-8');
    const demo = JSON.parse(raw) as DemoTranscript;

    const startedAt = Date.now();

    for (const line of demo.lines) {
      const delayMs = this.speedMultiplier === 0 ? 0 : line.t_ms / this.speedMultiplier;

      const timer = setTimeout(() => {
        if (!this.handler) return;
        const now = Date.now();
        const chunk: TranscriptChunk = {
          id: newId('chunk'),
          session_id: this.sessionId,
          start_ms: line.t_ms,
          end_ms: line.t_ms + 3000, // approximate — each line ~3s
          text: line.text,
          source: 'mock',
          speakers: [line.speaker],
          created_at: new Date(startedAt + delayMs).toISOString(),
        };
        this.handler(chunk);
      }, delayMs);

      this.timers.push(timer);
    }
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers = [];
  }
}

// ---------------------------------------------------------------------------
// WhisperTranscriptSource — live mic audio → Whisper STT → TranscriptChunk
// ---------------------------------------------------------------------------

export class WhisperTranscriptSource implements TranscriptSource {
  private handler: ((chunk: TranscriptChunk) => void) | null = null;
  private sessionId = '';
  private audioBuffer: Buffer[] = [];
  private started = false;

  // Lazy — OpenAI client is not created until start() is called so module
  // load never crashes when OPENAI_API_KEY is absent.
  private client: import('openai').default | null = null;

  constructor(options: { onError?: (err: Error) => void } = {}) {
    // onError stored for future use; kept in signature for API compatibility
    void options;
  }

  onChunk(handler: (chunk: TranscriptChunk) => void): void {
    this.handler = handler;
  }

  async start(sessionId: string): Promise<void> {
    const key = process.env['OPENAI_API_KEY'];
    if (!key) {
      throw new Error('OPENAI_API_KEY not set — Whisper source unavailable');
    }

    this.sessionId = sessionId;
    this.started = true;

    // Create client lazily here, not at module load
    const OpenAI = (await import('openai')).default;
    this.client = new OpenAI({ apiKey: key });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.audioBuffer = [];
    this.client = null;
  }

  // Called by the WebSocket handler with each audio frame
  pushAudio(frame: Buffer): void {
    if (!this.started) return;
    this.audioBuffer.push(frame);
  }

  // Flush accumulated audio to Whisper. Called periodically (~every 3s) or on
  // disconnect. Returns silently on Whisper error — does not crash the session.
  async flush(): Promise<void> {
    if (!this.client || this.audioBuffer.length === 0) return;

    const combined = Buffer.concat(this.audioBuffer);
    this.audioBuffer = [];

    const startMs = Date.now();

    try {
      // Build a Blob-like object that the openai SDK can pass to the Whisper endpoint.
      // Using a plain object with name + arrayBuffer satisfies the SDK's File duck-type.
      const audioFile = new File([combined], 'audio.webm', { type: 'audio/webm' });

      const result = await this.client.audio.transcriptions.create({
        model: 'whisper-1',
        file: audioFile,
        response_format: 'verbose_json',
      });

      const text = result.text?.trim() ?? '';
      if (!text || !this.handler) return;

      const endMs = Date.now();
      const chunk: TranscriptChunk = {
        id: newId('chunk'),
        session_id: this.sessionId,
        start_ms: startMs,
        end_ms: endMs,
        text,
        source: 'whisper',
        created_at: new Date().toISOString(),
      };

      this.handler(chunk);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('WhisperTranscriptSource: Whisper error', { error: msg, sessionId: this.sessionId });
      // Do not rethrow — session must continue
    }
  }
}
