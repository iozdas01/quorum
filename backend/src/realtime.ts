import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger, requireEnv, narrate } from './utils.js';
import type {
  Combined3,
  FinalOutput,
  Persona,
  PlenaryInput,
} from './agents.js';
import type { TranscriptChunk } from './state.js';

// realtime.ts is at backend/src/realtime.ts → repo root is two levels up
const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../prompts');

// ---------------------------------------------------------------------------
// Realtime — OpenAI Realtime API session minting
// ---------------------------------------------------------------------------
//
// The browser opens a WebRTC peer connection directly to OpenAI's Realtime
// endpoint. To authenticate that connection, we generate a short-lived
// ephemeral key on the backend (using the long-lived OPENAI_API_KEY) and hand
// it to the browser. The ephemeral key carries the full session config —
// instructions (the prompt + injected context as a system message), voice, VAD,
// and tool definitions where applicable.
//
// Three personas, two stages:
//   - Per-room negotiator (Soren in position-A room / Astrid in position-B room). Receives both
//     final_outputs as frozen inputs. Drives 6 → 3 negotiation. Has two tools:
//     propose_combined_3 (soft-commit, multi-call) and finalize_combined_3
//     (commit once at exchange end).
//   - Plenary presenter (Mira). Receives plenary_input.json (already
//     categorised). Pure presentation with controlled position-taking when
//     rooms split. No tools.
// ---------------------------------------------------------------------------

const REALTIME_SESSIONS_URL = 'https://api.openai.com/v1/realtime/sessions';

export interface EphemeralSession {
  client_secret: string;
  expires_at: number;
  model: string;
  voice: string;
}

// ---------------------------------------------------------------------------
// Persona registry — maps persona slug to voice + prompt file + room
// ---------------------------------------------------------------------------

interface PersonaConfig {
  voice: string;
  promptFile: string;
  room?: 'A' | 'B'; // only set for per-room negotiators
}

const PERSONA_CONFIG: Record<Persona, PersonaConfig> = {
  soren: { voice: 'cedar', promptFile: '4a-soren.md', room: 'A' },
  astrid: { voice: 'shimmer', promptFile: '4b-astrid.md', room: 'B' },
  mira: { voice: 'marin', promptFile: '5-mira.md' },
};

// ---------------------------------------------------------------------------
// Tool definitions for the per-room negotiator
// ---------------------------------------------------------------------------
//
// Soft-commit + explicit-finalize pattern. Codex review flagged that GPT-4o
// Realtime fires tool calls early when it hears agreement-shaped noise — a
// single commit tool would lose the room's late refinements. The two-step:
//   propose_combined_3 — agent calls whenever the proposed shape evolves.
//                        Server keeps last value in memory only.
//   finalize_combined_3 — agent calls once at exchange end. Server takes the
//                         last propose payload and writes combined_3.json.

const PROPOSE_TOOL = {
  type: 'function',
  name: 'propose_combined_3',
  description:
    "Soft-commit a proposed combined-3 list. Call this whenever the room's negotiation moves the proposed shape — multiple times is fine. Server keeps the last value in memory and does not write to disk.",
  parameters: {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        items: {
          type: 'object',
          required: ['kind', 'source_room', 'description', 'ref_id_or_label'],
          properties: {
            kind: {
              type: 'string',
              enum: ['idea'],
              description:
                "Always 'idea' — combined-3 items must trace to one of the up-to-6 decided ideas (≤3 per room). Discussion points / open questions / action items are not eligible.",
            },
            source_room: { type: 'string', enum: ['A', 'B', 'both'] },
            description: { type: 'string' },
            ref_id_or_label: { type: 'string' },
            refined_label: {
              type: 'string',
              description: "Present if the room edited the framing.",
            },
          },
        },
      },
    },
  },
} as const;

const FINALIZE_TOOL = {
  type: 'function',
  name: 'finalize_combined_3',
  description:
    'Finalize the proposed combined-3. Call exactly once at the end of the exchange. Server takes the last propose_combined_3 payload, validates against schema, writes combined_3.json. Idempotent: returns 409 if already finalized.',
  parameters: {
    type: 'object',
    properties: {},
  },
} as const;

// ---------------------------------------------------------------------------
// Shared helpers — JSON-block formatters for prompt injection
// ---------------------------------------------------------------------------

function formatFinalOutput(final: FinalOutput): string {
  return '```json\n' + JSON.stringify(final, null, 2) + '\n```';
}

function formatCombined3(combined: Combined3): string {
  return '```json\n' + JSON.stringify(combined, null, 2) + '\n```';
}

function formatPlenaryInput(input: PlenaryInput): string {
  return '```json\n' + JSON.stringify(input, null, 2) + '\n```';
}

function formatTranscript(chunks: TranscriptChunk[]): string {
  return chunks.length
    ? chunks.map((c) => `[${Math.round(c.start_ms / 1000)}s] ${c.text}`).join('\n')
    : '_(no transcript captured)_';
}

// ---------------------------------------------------------------------------
// renderRoomNegotiatorAsInstructions — Soren or Astrid
// ---------------------------------------------------------------------------

export function renderRoomNegotiatorAsInstructions(args: {
  persona: 'soren' | 'astrid';
  finalA: FinalOutput;
  finalB: FinalOutput;
  ownTranscript: TranscriptChunk[];
  partnerTranscript: TranscriptChunk[];
  roomALabel: string;
  roomBLabel: string;
}): string {
  const { persona, finalA, finalB, ownTranscript, partnerTranscript, roomALabel, roomBLabel } = args;
  const config = PERSONA_CONFIG[persona];
  const template = readFileSync(join(PROMPTS_DIR, config.promptFile), 'utf-8');

  return template
    .replaceAll('{{room_a_label}}', roomALabel)
    .replaceAll('{{room_b_label}}', roomBLabel)
    .replaceAll('{{final_output_a}}', formatFinalOutput(finalA))
    .replaceAll('{{final_output_b}}', formatFinalOutput(finalB))
    .replaceAll('{{own_transcript}}', formatTranscript(ownTranscript))
    .replaceAll('{{partner_transcript}}', formatTranscript(partnerTranscript));
}

// ---------------------------------------------------------------------------
// createRoomNegotiatorRealtimeSession — Soren or Astrid
// ---------------------------------------------------------------------------

export async function createRoomNegotiatorRealtimeSession(args: {
  persona: 'soren' | 'astrid';
  finalA: FinalOutput;
  finalB: FinalOutput;
  ownTranscript: TranscriptChunk[];
  partnerTranscript: TranscriptChunk[];
  sessionId: string;
  roomALabel: string;
  roomBLabel: string;
}): Promise<{ ok: true; session: EphemeralSession } | { ok: false; error: string }> {
  const { persona, finalA, finalB, ownTranscript, partnerTranscript, sessionId, roomALabel, roomBLabel } = args;

  const apiKey = requireEnv('OPENAI_API_KEY');
  const model = process.env['OPENAI_REALTIME_MODEL'] ?? 'gpt-realtime';
  const voice = process.env['OPENAI_REALTIME_VOICE'] ?? PERSONA_CONFIG[persona].voice;

  const instructions = renderRoomNegotiatorAsInstructions({ persona, finalA, finalB, ownTranscript, partnerTranscript, roomALabel, roomBLabel });

  const body = {
    model,
    voice,
    instructions,
    modalities: ['audio', 'text'],
    input_audio_transcription: { model: 'whisper-1', language: 'en' },
    // Far-field noise reduction at the API edge — exec breakout has ~6 people
    // around a table, ~3-10ft from the mic. Drops keyboard, paper, chair noise
    // before VAD or Whisper see it. Cuts feedback from agent voice through
    // laptop speakers when AEC misses.
    input_audio_noise_reduction: { type: 'far_field' },
    turn_detection: {
      type: 'server_vad',
      // Threshold raised from 0.65: noisy room kept tripping VAD on background
      // chatter and on the agent's own voice leaking back through speakers.
      threshold: 0.85,
      prefix_padding_ms: 300,
      // Longer silence window: exec turns pause mid-thought; 1000ms was
      // splitting one thought into multiple "user said X / Y" events.
      silence_duration_ms: 1400,
      create_response: false,
    },
    tools: [PROPOSE_TOOL, FINALIZE_TOOL],
    tool_choice: 'auto',
  };

  return mintEphemeralKey({
    apiKey,
    body,
    model,
    voice,
    logContext: { persona, sessionId, transcript_chunks: ownTranscript.length, partner_transcript_chunks: partnerTranscript.length },
    eventLabel: `Room-negotiator live (${persona}, voice "${voice}") — joining ${persona === 'soren' ? roomALabel : roomBLabel}`,
    sessionIdForNarration: sessionId,
  });
}

// ---------------------------------------------------------------------------
// renderPlenaryPresenterAsInstructions — Mira
// ---------------------------------------------------------------------------

export function renderPlenaryPresenterAsInstructions(args: {
  plenaryInput: PlenaryInput;
  finalA: FinalOutput;
  finalB: FinalOutput;
  combined3A: Combined3;
  combined3B: Combined3;
  transcriptA: TranscriptChunk[];
  transcriptB: TranscriptChunk[];
  roomALabel: string;
  roomBLabel: string;
}): string {
  const { plenaryInput, finalA, finalB, combined3A, combined3B, transcriptA, transcriptB, roomALabel, roomBLabel } = args;
  const template = readFileSync(join(PROMPTS_DIR, PERSONA_CONFIG.mira.promptFile), 'utf-8');

  return template
    .replaceAll('{{room_a_label}}', roomALabel)
    .replaceAll('{{room_b_label}}', roomBLabel)
    .replaceAll('{{plenary_input}}', formatPlenaryInput(plenaryInput))
    .replaceAll('{{final_output_a}}', formatFinalOutput(finalA))
    .replaceAll('{{final_output_b}}', formatFinalOutput(finalB))
    .replaceAll('{{combined_3_a}}', formatCombined3(combined3A))
    .replaceAll('{{combined_3_b}}', formatCombined3(combined3B))
    .replaceAll('{{transcript_a}}', formatTranscript(transcriptA))
    .replaceAll('{{transcript_b}}', formatTranscript(transcriptB));
}

// ---------------------------------------------------------------------------
// createPlenaryPresenterRealtimeSession — Mira
// ---------------------------------------------------------------------------

export async function createPlenaryPresenterRealtimeSession(args: {
  plenaryInput: PlenaryInput;
  finalA: FinalOutput;
  finalB: FinalOutput;
  combined3A: Combined3;
  combined3B: Combined3;
  transcriptA: TranscriptChunk[];
  transcriptB: TranscriptChunk[];
  sessionAId: string;
  sessionBId: string;
  roomALabel: string;
  roomBLabel: string;
}): Promise<{ ok: true; session: EphemeralSession } | { ok: false; error: string }> {
  const { plenaryInput, finalA, finalB, combined3A, combined3B, transcriptA, transcriptB, sessionAId, sessionBId, roomALabel, roomBLabel } = args;

  const apiKey = requireEnv('OPENAI_API_KEY');
  const model = process.env['OPENAI_REALTIME_MODEL'] ?? 'gpt-realtime';
  const voice = process.env['OPENAI_REALTIME_VOICE'] ?? PERSONA_CONFIG.mira.voice;

  const instructions = renderPlenaryPresenterAsInstructions({
    plenaryInput,
    finalA,
    finalB,
    combined3A,
    combined3B,
    transcriptA,
    transcriptB,
    roomALabel,
    roomBLabel,
  });

  const body = {
    model,
    voice,
    instructions,
    modalities: ['audio', 'text'],
    input_audio_transcription: { model: 'whisper-1', language: 'en' },
    // Far-field noise reduction at the API edge — exec breakout has ~6 people
    // around a table, ~3-10ft from the mic. Drops keyboard, paper, chair noise
    // before VAD or Whisper see it. Cuts feedback from agent voice through
    // laptop speakers when AEC misses.
    input_audio_noise_reduction: { type: 'far_field' },
    turn_detection: {
      type: 'server_vad',
      // Threshold raised from 0.65: noisy room kept tripping VAD on background
      // chatter and on the agent's own voice leaking back through speakers.
      threshold: 0.85,
      prefix_padding_ms: 300,
      // Longer silence window: exec turns pause mid-thought; 1000ms was
      // splitting one thought into multiple "user said X / Y" events.
      silence_duration_ms: 1400,
      create_response: false,
    },
    tools: [],
    tool_choice: 'none',
  };

  return mintEphemeralKey({
    apiKey,
    body,
    model,
    voice,
    logContext: {
      sessionAId,
      sessionBId,
      transcript_a_chunks: transcriptA.length,
      transcript_b_chunks: transcriptB.length,
    },
    eventLabel: `Plenary-presenter live (Mira, voice "${voice}") — joining the reconvened plenary`,
    sessionIdForNarration: sessionAId,
  });
}

// ---------------------------------------------------------------------------
// mintEphemeralKey — shared OpenAI Realtime sessions API caller
// ---------------------------------------------------------------------------

async function mintEphemeralKey(args: {
  apiKey: string;
  body: object;
  model: string;
  voice: string;
  logContext: Record<string, unknown>;
  eventLabel: string;
  sessionIdForNarration: string;
}): Promise<{ ok: true; session: EphemeralSession } | { ok: false; error: string }> {
  const { apiKey, body, model, voice, logContext, eventLabel, sessionIdForNarration } = args;

  try {
    const response = await fetch(REALTIME_SESSIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errBody = await response.text();
      narrate('error', `OpenAI Realtime ${response.status}: ${errBody.slice(0, 200)}`, {
        sessionId: sessionIdForNarration,
      });
      logger.warn('mintEphemeralKey: OpenAI error', {
        ...logContext,
        status: response.status,
        body: errBody.slice(0, 500),
      });
      return { ok: false, error: `OpenAI ${response.status}: ${errBody.slice(0, 300)}` };
    }

    const data = (await response.json()) as { client_secret?: { value?: string; expires_at?: number } };
    const secret = data.client_secret?.value;
    const expiresAt = data.client_secret?.expires_at;

    if (!secret || !expiresAt) {
      narrate('error', 'OpenAI returned no ephemeral key', { sessionId: sessionIdForNarration });
      return { ok: false, error: 'Realtime session response missing client_secret' };
    }

    narrate('event', eventLabel, { sessionId: sessionIdForNarration });
    logger.info('mintEphemeralKey: ok', { ...logContext, model, voice, expiresAt });

    return {
      ok: true,
      session: { client_secret: secret, expires_at: expiresAt, model, voice },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    narrate('error', `Realtime mint failed (network/fetch): ${msg}`, {
      sessionId: sessionIdForNarration,
    });
    return { ok: false, error: `Network error: ${msg}` };
  }
}
