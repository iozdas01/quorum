import { requireEnv } from './utils.js';
import {
  validateFinalOutput,
  type SessionState,
  type BreakoutConfig,
  type TranscriptChunk,
} from './state.js';
import { loadPrompt, callJsonLlm } from './openrouter.js';

// ---------------------------------------------------------------------------
// Types (re-exported for server.ts / index.ts / realtime.ts to consume)
// ---------------------------------------------------------------------------

export interface FinalOutput {
  session_id: string;
  breakout_id: string;
  started_at: string;
  ended_at: string;
  summary: string;
  key_discussion_points: {
    label: string;
    description: string;
    opposing_positions?: { a_label: string; b_label: string };
  }[];
  ideas: { statement: string; basis: string }[];
  open_questions: { question: string }[];
  action_items: { owner?: string | null; description: string; due?: string | null; status: string }[];
}

// ---------------------------------------------------------------------------
// Closing-flow types — used by the per-room negotiators (Soren / Astrid),
// the deterministic categoriser, and the plenary presenter (Mira).
// ---------------------------------------------------------------------------

export type Persona = 'soren' | 'astrid' | 'mira';
export type ItemKind = 'idea';
export type SourceRoom = 'A' | 'B' | 'both';
export type EndorsementSource = 'room_exchange' | 'auto_synth';

export interface Combined3Item {
  kind: ItemKind;
  source_room: SourceRoom;
  description: string;
  ref_id_or_label: string;
  refined_label?: string;
}

export interface Combined3 {
  session_id: string;
  breakout_id: string;
  room: 'A' | 'B';
  endorsement_source: EndorsementSource;
  items: Combined3Item[];
  generated_at: string;
}

export interface PlenaryInputAgreedItem {
  kind: ItemKind;
  description: string;
  room_a_description: string;
  room_b_description: string;
}

export interface PlenaryInputOnlyItem {
  kind: ItemKind;
  description: string;
  ref_id_or_label: string;
}

export interface PlenaryInput {
  session_a_id: string;
  session_b_id: string;
  breakout_id: string;
  agreed: PlenaryInputAgreedItem[];
  room_a_only: PlenaryInputOnlyItem[];
  room_b_only: PlenaryInputOnlyItem[];
  any_room_auto_synth: boolean;
  auto_synth_rooms: ('A' | 'B')[];
  generated_at: string;
}

// ---------------------------------------------------------------------------
// runFinalSynthesis
// ---------------------------------------------------------------------------

function buildFinalSynthesisUserMessage(args: {
  state: SessionState;
  fullTranscript: TranscriptChunk[];
  breakout: BreakoutConfig;
}): string {
  const { state, fullTranscript, breakout } = args;

  return JSON.stringify({
    session_state: state,
    full_transcript: fullTranscript.map((c) => `[${c.start_ms}ms] ${c.text}`).join('\n'),
    topic_prior: {
      topic: breakout.topic,
      objective: breakout.objective,
      outcome: breakout.outcome,
      discussion_questions: breakout.discussion_questions,
    },
  });
}

export async function runFinalSynthesis(args: {
  state: SessionState;
  fullTranscript: TranscriptChunk[];
  breakout: BreakoutConfig;
}): Promise<{ ok: true; output: FinalOutput } | { ok: false; error: string }> {
  const { state, fullTranscript, breakout } = args;

  const reasoningModel = requireEnv('REASONING_MODEL');
  const prompt = loadPrompt('2-final-synthesis');
  const user = buildFinalSynthesisUserMessage({ state, fullTranscript, breakout });

  const result = await callJsonLlm<FinalOutput>({
    prompt,
    user,
    model: reasoningModel,
    validator: validateFinalOutput,
    logContext: { agent: 'final-synthesis', sessionId: state.session_id },
  });

  if (!result.ok) {
    return { ok: false, error: result.error };
  }

  // session_id, breakout_id, started_at, ended_at are server-authoritative facts
  // from state, not LLM judgements. Override with state values. The LLM owns:
  // summary, key_discussion_points, ideas, open_questions, action_items.
  const output: FinalOutput = {
    ...result.value,
    session_id: state.session_id,
    breakout_id: state.breakout_id,
    started_at: state.started_at,
    ended_at: state.ended_at ?? new Date().toISOString(),
  };

  return { ok: true, output };
}

// ---------------------------------------------------------------------------
// synthesizeCombined3FromFinals — deterministic skip-path helper
// ---------------------------------------------------------------------------
//
// When a facilitator hits "Skip closing exchange", the per-room negotiator
// (Soren or Astrid) never connects. The server runs this helper instead:
// pick up to 3 ideas from the 6 (≤3 per room), mark
// `endorsement_source: "auto_synth"`, hand to combiner.
//
// Source of truth: each room's `ideas[]` field — the room's decided answer
// to the breakout's deliverable. Discussion points / open questions / action
// items are NOT eligible — they describe the room's thinking, not its commit.
// If a room ended with 0 ideas, its contribution is empty; if both rooms
// are empty, the result has 0 items (1..3 schema range; 0 stays valid because
// minItems is 1 — so we always pick at least one if any room has any idea).
//
// Selection rule:
//   1. Prefer the target room's own ideas (its own framing wins ties).
//   2. Then the partner room's ideas.
//   3. Within each side, preserve the order ideas appear in final_output
//      (final synthesis already ranked them by load-bearing value).
//
// Pure function. No I/O. No LLM.

interface CandidateOutcome {
  source_room: 'A' | 'B';
  description: string;
  ref_id_or_label: string;
}

export function synthesizeCombined3FromFinals(args: {
  finalA: FinalOutput;
  finalB: FinalOutput;
  room: 'A' | 'B';
}): Combined3 {
  const { finalA, finalB, room } = args;
  const target = room === 'A' ? finalA : finalB;

  const ownOutcomes: CandidateOutcome[] = (room === 'A' ? finalA.ideas : finalB.ideas).map(
    (o) => ({
      source_room: room,
      description: o.statement,
      ref_id_or_label: o.statement,
    }),
  );
  const partnerOutcomes: CandidateOutcome[] = (room === 'A' ? finalB.ideas : finalA.ideas).map(
    (o) => ({
      source_room: room === 'A' ? 'B' : 'A',
      description: o.statement,
      ref_id_or_label: o.statement,
    }),
  );

  // Pool: own first (target-room framing wins), then partner. Cap at 3.
  const picked = [...ownOutcomes, ...partnerOutcomes].slice(0, 3);

  return {
    session_id: target.session_id,
    breakout_id: target.breakout_id,
    room,
    endorsement_source: 'auto_synth',
    items: picked.map((c) => ({
      kind: 'idea',
      source_room: c.source_room,
      description:
        c.description.length > 280 ? c.description.slice(0, 279).trimEnd() + '…' : c.description,
      ref_id_or_label:
        c.ref_id_or_label.length > 280
          ? c.ref_id_or_label.slice(0, 279).trimEnd() + '…'
          : c.ref_id_or_label,
    })),
    generated_at: new Date().toISOString(),
  };
}
