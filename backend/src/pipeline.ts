import { validateStatePatch, coerceStatePatch, type TranscriptChunk, type StatePatch, type SessionStore, type BreakoutConfig } from './state.js';
import { loadPrompt, callJsonLlm } from './openrouter.js';
import { logger } from './utils.js';

// ---------------------------------------------------------------------------
// ChunkWindow — output of the chunker
// ---------------------------------------------------------------------------

export interface ChunkWindow {
  session_id: string;
  start_ms: number;
  end_ms: number;
  chunks: TranscriptChunk[];
  text_concat: string;
}

// ---------------------------------------------------------------------------
// Chunker — batches individual transcript chunks into sliding windows
// ---------------------------------------------------------------------------

export interface Chunker {
  add(chunk: TranscriptChunk): ChunkWindow | null;
  flush(): ChunkWindow | null;
}

export function createChunker(windowMs = 60000): Chunker {
  let buffer: TranscriptChunk[] = [];

  function buildWindow(): ChunkWindow {
    const start_ms = buffer[0]!.start_ms;
    const end_ms = buffer[buffer.length - 1]!.end_ms;
    const session_id = buffer[0]!.session_id;
    const text_concat = buffer.map((c) => c.text).join(' ');
    return { session_id, start_ms, end_ms, chunks: [...buffer], text_concat };
  }

  return {
    add(chunk: TranscriptChunk): ChunkWindow | null {
      buffer.push(chunk);
      const duration = chunk.end_ms - buffer[0]!.start_ms;
      if (duration >= windowMs) {
        const window = buildWindow();
        buffer = [];
        return window;
      }
      return null;
    },

    flush(): ChunkWindow | null {
      if (buffer.length === 0) return null;
      const window = buildWindow();
      buffer = [];
      return window;
    },
  };
}

// ---------------------------------------------------------------------------
// ContextProcessor — runs the LLM on a ChunkWindow and applies the patch
// ---------------------------------------------------------------------------

interface ContextProcessorArgs {
  store: SessionStore;
  breakout: BreakoutConfig;
  model: string;
}

interface ProcessWindowResult {
  ok: boolean;
  patch?: StatePatch;
  error?: string;
}

export function createContextProcessor(args: ContextProcessorArgs) {
  const { store, breakout, model } = args;

  return {
    async processWindow(sessionId: string, window: ChunkWindow): Promise<ProcessWindowResult> {
      const state = await store.get(sessionId);

      // Build a concise state projection — only what the prompt needs
      const stateProjection = {
        session_id: state.session_id,
        discussion_points: state.discussion_points,
        ideas: state.ideas,
        open_questions: state.open_questions,
        action_items: state.action_items,
      };

      const userMessage = JSON.stringify({
        current_state: stateProjection,
        chunk_window: {
          start_ms: window.start_ms,
          end_ms: window.end_ms,
          text: window.text_concat,
          chunk_ids: window.chunks.map((c) => c.id),
        },
        topic_prior: {
          topic: breakout.topic,
          objective: breakout.objective,
          outcome: breakout.outcome,
          discussion_questions: breakout.discussion_questions,
        },
      });

      const prompt = loadPrompt('1-context-processor');

      const result = await callJsonLlm<StatePatch>({
        prompt,
        user: userMessage,
        model,
        validator: validateStatePatch,
        coerce: coerceStatePatch,
        logContext: { agent: 'context-processor', sessionId },
      });

      if (!result.ok) {
        logger.warn('createContextProcessor: LLM returned invalid patch', {
          sessionId,
          error: result.error,
        });
        return { ok: false, error: result.error };
      }

      const patch = result.value;

      // applyValidatedPatch is serialised inside the store via per-session lock
      await store.applyValidatedPatch(sessionId, patch);

      return { ok: true, patch };
    },
  };
}
