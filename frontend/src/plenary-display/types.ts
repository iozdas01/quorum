// Types mirroring the three artefact JSONs served to the plenary-display mode.
// No imports from backend — this is a browser module.

export interface FinalOutput {
  session_id: string;
  breakout_id: string;
  started_at: string;
  ended_at: string;
  summary: string;
  key_discussion_points: {
    id?: string;
    label: string;
    description: string;
    opposing_positions?: {
      a_label: string;
      b_label: string;
    };
  }[];
  ideas: {
    id?: string;
    statement: string;
    basis: string;
  }[];
  open_questions: {
    id?: string;
    question: string;
  }[];
  action_items: {
    id?: string;
    owner: null;
    description: string;
    due?: string | null;
    status: string;
  }[];
}

export interface Combined3Item {
  kind: 'idea';
  source_room: 'A' | 'B' | 'both';
  description: string;
  ref_id_or_label: string;
  refined_label?: string;
}

export interface Combined3 {
  session_id: string;
  breakout_id: string;
  room: 'A' | 'B';
  endorsement_source: 'room_exchange' | 'auto_synth';
  items: Combined3Item[];
  generated_at: string;
}

export interface PlenaryInputAgreedItem {
  kind: 'idea';
  description: string;
  room_a_description: string;
  room_b_description: string;
}

export interface PlenaryInputOnlyItem {
  kind: 'idea';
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

export type SectionId = 'hero' | 'room-a' | 'room-b' | 'commitments' | 'combined';
