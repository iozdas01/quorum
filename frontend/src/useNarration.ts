import { useEffect, useState } from "react";

// ---------------------------------------------------------------------------
// useNarration — subscribes to the backend's /debug/stream SSE and exposes
// the latest plain-language event plus a set of processing flags so the
// facilitator UI can visibly pulse when an agent is working.
// ---------------------------------------------------------------------------

export interface NarrationEntry {
  ts: string;
  level: "info" | "event" | "warn" | "error";
  msg: string;
  meta?: Record<string, unknown>;
}

export interface ProcessingFlags {
  /** A 5-minute chunk window is being structured into a state patch by the context processor. */
  chunkProcessing: boolean;
  /** Final synthesis is running for this room. */
  finalSynthesis: boolean;
  /** Per-room negotiator (Soren or Astrid) is committing combined_3 via tool call. */
  roomNegotiating: boolean;
  /** Categoriser has just produced plenary_input.json for the breakout pair. */
  categorising: boolean;
  /** Plenary presenter (Mira) is live with the reconvened plenary. */
  plenaryLive: boolean;
}

export interface NarrationState {
  latest: NarrationEntry | null;
  processing: ProcessingFlags;
}

const INITIAL: NarrationState = {
  latest: null,
  processing: {
    chunkProcessing: false,
    finalSynthesis: false,
    roomNegotiating: false,
    categorising: false,
    plenaryLive: false,
  },
};

// Pattern-match narration messages to derive the processing state. The
// alternative (adding a separate "state" message format) would be cleaner
// but doubles the backend churn. Plain string matching is fine for the MVP.
function deriveFlags(prev: ProcessingFlags, entry: NarrationEntry): ProcessingFlags {
  const m = entry.msg;
  const next = { ...prev };

  // Context processor — 5-min chunk window
  if (m.includes("5-minute window full") || m.includes("Periodic 5-min flush")) {
    next.chunkProcessing = true;
  }
  if (m.includes("State updated") || m.includes("Context processor returned no patch")) {
    next.chunkProcessing = false;
  }

  // Final synthesis (per-room, on session end)
  if (m.includes("final_output.json written") || m.includes("synthesize: final")) {
    next.finalSynthesis = false;
  }
  if (m.includes("Running final synthesis") || m.includes("synthesize: started")) {
    next.finalSynthesis = true;
  }

  // Per-room negotiator (Soren / Astrid) — tool-call traffic flips the flag
  if (m.includes("Begin room closing") || m.includes("Soft-commit propose_combined_3")) {
    next.roomNegotiating = true;
  }
  if (m.includes("combined_3.json finalized") || m.includes("combined_3.json auto-synthesised")) {
    next.roomNegotiating = false;
  }

  // Categoriser — pure-function pulse when plenary_input is written. Both
  // events fire from the same /closing/plenary/start request so the
  // "categorising" tag appears momentarily before "plenary live" replaces it.
  if (m.includes("plenary_input.json written")) {
    next.categorising = true;
  }
  if (m.includes("Begin plenary closing") || m.includes("Mira joining the plenary")) {
    next.categorising = false;
    next.plenaryLive = true;
  }

  return next;
}

export function useNarration(): NarrationState {
  const [state, setState] = useState<NarrationState>(INITIAL);

  useEffect(() => {
    const es = new EventSource("/api/debug/stream");
    es.onmessage = (e) => {
      try {
        const entry = JSON.parse(e.data) as NarrationEntry;
        setState((prev) => ({
          latest: entry,
          processing: deriveFlags(prev.processing, entry),
        }));
      } catch {
        // ignore malformed events
      }
    };
    es.onerror = () => {
      // EventSource auto-reconnects; nothing to do here.
    };
    return () => {
      es.close();
    };
  }, []);

  return state;
}
