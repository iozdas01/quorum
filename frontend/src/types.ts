// Mirror of backend types — keeps frontend independent of backend's TypeScript
// source (which uses Node.js imports the browser cannot resolve).

export type SessionStatus = "active" | "paused" | "ended";
export type Confidence = "low" | "medium" | "high";
export type DiscussionPointStatus = "active" | "resolved";
export type QuestionStatus = "open" | "resolved";
export type ActionItemStatus = "proposed" | "accepted" | "in_progress" | "done";

export interface OpposingPositions {
  a_label: string;
  b_label: string;
}

export interface DiscussionPoint {
  id: string;
  label: string;
  description: string;
  confidence: Confidence;
  status: DiscussionPointStatus;
  opposing_positions?: OpposingPositions;
  origin_chunk_ids: string[];
}

export interface Idea {
  id: string;
  statement: string;
  basis: string;
  origin_chunk_ids: string[];
}

/**
 * Hard cap on ideas per room. Mirrors backend MAX_IDEAS.
 * The schema enforces it; UI uses this for "X / 3 decided" indicators.
 */
export const MAX_IDEAS = 3;

export interface OpenQuestion {
  id: string;
  question: string;
  status: QuestionStatus;
  origin_chunk_ids: string[];
}

export interface ActionItem {
  id: string;
  description: string;
  status: ActionItemStatus;
  owner?: string | null;
  due?: string | null;
}

export interface SessionState {
  session_id: string;
  breakout_id: string;
  started_at: string;
  status: SessionStatus;
  discussion_points: DiscussionPoint[];
  ideas: Idea[];
  open_questions: OpenQuestion[];
  action_items: ActionItem[];
  ended_at?: string | null;
}

export interface TranscriptChunk {
  id: string;
  session_id: string;
  start_ms: number;
  end_ms: number;
  text: string;
  source: "whisper" | "mock" | "browser";
  created_at: string;
  speakers?: string[];
}

export interface Nudge {
  id: string;
  timestamp: string;
  kind: "timer_floor";
  message: string;
}

export interface FinalOutput {
  session_id: string;
  breakout_id: string;
  started_at: string;
  ended_at: string;
  summary: string;
  key_discussion_points: {
    label: string;
    description: string;
    opposing_positions?: OpposingPositions;
  }[];
  ideas: { statement: string; basis: string }[];
  open_questions: { question: string }[];
  action_items: {
    owner?: string | null;
    description: string;
    due?: string | null;
    status: string;
  }[];
}

export class TtsUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsUnavailable";
  }
}

export interface Capabilities {
  tts: boolean;
  whisper: boolean;
  realtime?: boolean;
}

export interface SessionSummary {
  session_id: string;
  breakout_id: string;
  status: SessionStatus;
  started_at: string;
  ended_at: string | null;
}

export interface CrossSynthesisOutput {
  pair: {
    session_a_id: string;
    session_b_id: string;
    breakout_id: string;
    generated_at: string;
  };
  shared_discussion_points: {
    label: string;
    room_a_description: string;
    room_b_description: string;
  }[];
  divergent_discussion_points: {
    room: "A" | "B";
    label: string;
    description: string;
  }[];
  convergent_decisions: { statement: string }[];
  divergent_decisions: { room: "A" | "B"; statement: string; basis: string }[];
  shared_open_questions: { question: string }[];
  plenary_questions: {
    question: string;
    grounding: string;
    room_a_anchor: string;
    room_b_anchor: string;
  }[];
}
