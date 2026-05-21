// ---------------------------------------------------------------------------
// categoriser — pure-function deterministic categorisation of two rooms'
// combined-3 outputs into agreed / room_a_only / room_b_only buckets.
//
// Pairing primitive: kind + Jaccard similarity of stemmed-keyword sets >= 0.5.
// Cheaper than embeddings and less prone to false-positive merges than
// Levenshtein on free text.
//
// No LLM calls. Fully testable.
// ---------------------------------------------------------------------------

import type {
  Combined3,
  Combined3Item,
  PlenaryInput,
  PlenaryInputAgreedItem,
  PlenaryInputOnlyItem,
} from './agents.js';

export type { Combined3, PlenaryInput };

// ---------------------------------------------------------------------------
// Keyword extraction + Jaccard similarity
// ---------------------------------------------------------------------------

// Minimal English stop-word set. Kept small intentionally — we want to keep
// content words like "we", "should", "must" that may carry signal in a
// breakout idea.
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'this',
  'to', 'was', 'were', 'will', 'with', 'would',
]);

/**
 * Extract a normalised keyword set from a description.
 * - Lowercase.
 * - Strip punctuation.
 * - Split on whitespace.
 * - Drop tokens shorter than 3 chars (catches "I", "we", "to" — most signal-carrying
 *   short tokens are stop-words anyway).
 * - Drop stop-words.
 * - Stem trivially: strip plural -s and gerund/past-tense -ing/-ed suffixes.
 *   Naive but cheap; matches "training" / "trained" / "trains".
 */
export function extractKeywords(description: string): Set<string> {
  const normalised = description
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' '); // keep word chars, digits, hyphens
  const tokens = normalised.split(/\s+/).filter(Boolean);
  const out = new Set<string>();
  for (const tok of tokens) {
    if (tok.length < 3) continue;
    if (STOP_WORDS.has(tok)) continue;
    out.add(stem(tok));
  }
  return out;
}

function stem(token: string): string {
  // Order matters: longer suffixes first, then shorter
  if (token.length > 5 && token.endsWith('ment')) return token.slice(0, -4);
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

/**
 * Jaccard similarity of two keyword sets: |A ∩ B| / |A ∪ B|.
 * Returns 0 when either set is empty.
 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const k of a) {
    if (b.has(k)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return intersection / union;
}

// ---------------------------------------------------------------------------
// Pairing logic
// ---------------------------------------------------------------------------

const SIMILARITY_THRESHOLD = 0.5;

interface ScoredPair {
  aIndex: number;
  bIndex: number;
  score: number;
}

/**
 * For each pair (a-item, b-item) where kinds match, compute Jaccard. Take the
 * highest-scoring pairing greedy from the top: assign the best pair, remove
 * those items from contention, repeat. Items remaining in either side at the
 * end are room-A-only or room-B-only.
 *
 * Greedy from highest score is sufficient here — combined-3 inputs have at
 * most 3 items per side, so 9 candidate pairs max. The exact assignment is
 * trivial at this scale.
 */
function pairItems(
  aItems: Combined3Item[],
  bItems: Combined3Item[],
): { agreedPairs: { a: Combined3Item; b: Combined3Item }[]; aOnly: Combined3Item[]; bOnly: Combined3Item[] } {
  const aKeywords = aItems.map((it) => extractKeywords(it.description));
  const bKeywords = bItems.map((it) => extractKeywords(it.description));

  const candidates: ScoredPair[] = [];
  for (let i = 0; i < aItems.length; i++) {
    for (let j = 0; j < bItems.length; j++) {
      if (aItems[i]!.kind !== bItems[j]!.kind) continue;
      const score = jaccard(aKeywords[i]!, bKeywords[j]!);
      if (score >= SIMILARITY_THRESHOLD) {
        candidates.push({ aIndex: i, bIndex: j, score });
      }
    }
  }

  candidates.sort((x, y) => y.score - x.score);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const agreedPairs: { a: Combined3Item; b: Combined3Item }[] = [];

  for (const cand of candidates) {
    if (usedA.has(cand.aIndex) || usedB.has(cand.bIndex)) continue;
    usedA.add(cand.aIndex);
    usedB.add(cand.bIndex);
    agreedPairs.push({ a: aItems[cand.aIndex]!, b: bItems[cand.bIndex]! });
  }

  const aOnly = aItems.filter((_, i) => !usedA.has(i));
  const bOnly = bItems.filter((_, i) => !usedB.has(i));

  return { agreedPairs, aOnly, bOnly };
}

// ---------------------------------------------------------------------------
// Public: categoriseCombined3s
// ---------------------------------------------------------------------------

/**
 * Categorise two rooms' combined-3 outputs into agreed / room_a_only /
 * room_b_only buckets. Pure function; no I/O.
 *
 * Caller is responsible for ensuring combinedA.room === 'A' and
 * combinedB.room === 'B'. We don't reorder here; the canonical (A, B) pair
 * ordering is the caller's job (matches the existing cross-synthesis
 * convention of sorting session ids alphabetically for canonical pairing).
 */
export function categoriseCombined3s(
  combinedA: Combined3,
  combinedB: Combined3,
): PlenaryInput {
  if (combinedA.breakout_id !== combinedB.breakout_id) {
    throw new Error(
      `breakout mismatch: A is '${combinedA.breakout_id}', B is '${combinedB.breakout_id}'`,
    );
  }

  const { agreedPairs, aOnly, bOnly } = pairItems(combinedA.items, combinedB.items);

  // Canonical description for an agreed pair: pick whichever room's framing
  // is shorter — proxy for closer-to-the-room's-own-words and avoids
  // hand-waving long. Tie goes to A.
  const agreed: PlenaryInputAgreedItem[] = agreedPairs.map(({ a, b }) => ({
    kind: a.kind,
    description: a.description.length <= b.description.length ? a.description : b.description,
    room_a_description: a.description,
    room_b_description: b.description,
  }));

  const room_a_only: PlenaryInputOnlyItem[] = aOnly.map((it) => ({
    kind: it.kind,
    description: it.description,
    ref_id_or_label: it.ref_id_or_label,
  }));

  const room_b_only: PlenaryInputOnlyItem[] = bOnly.map((it) => ({
    kind: it.kind,
    description: it.description,
    ref_id_or_label: it.ref_id_or_label,
  }));

  const auto_synth_rooms: ('A' | 'B')[] = [];
  if (combinedA.endorsement_source === 'auto_synth') auto_synth_rooms.push('A');
  if (combinedB.endorsement_source === 'auto_synth') auto_synth_rooms.push('B');

  return {
    session_a_id: combinedA.session_id,
    session_b_id: combinedB.session_id,
    breakout_id: combinedA.breakout_id,
    agreed,
    room_a_only,
    room_b_only,
    any_room_auto_synth: auto_synth_rooms.length > 0,
    auto_synth_rooms,
    generated_at: new Date().toISOString(),
  };
}
