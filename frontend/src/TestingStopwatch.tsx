import { useEffect, useRef, useState } from "react";

// ---------------------------------------------------------------------------
// TestingStopwatch — measures agent warm-up latency in testing mode
// ---------------------------------------------------------------------------
//
// Mounts inside the PlenaryPanel modal when the facilitator URL carries
// ?testing=1. Records the time the End-breakout button was clicked (read from
// localStorage, written by FacilitatorView.handleEnd), then polls the
// closing-artefact endpoints every 500ms and stamps each milestone with its
// elapsed time from t0. Closes the clock once this room's combined_3.json
// lands. Read-only — never mutates state.

interface Props {
  sessionId: string;
  partnerSessionId: string;
}

interface Milestone {
  key: string;
  label: string;
  elapsedMs: number | null;
}

const STORAGE_KEY = (id: string) => `testing:endClickAt:${id}`;

export function readEndClickAt(sessionId: string): number | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY(sessionId));
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function writeEndClickAt(sessionId: string, t: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY(sessionId), String(t));
  } catch {
    // ignore — quota / private mode
  }
}

export function clearEndClickAt(sessionId: string): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY(sessionId));
  } catch {
    // ignore
  }
}

export function TestingStopwatch({ sessionId, partnerSessionId }: Props) {
  // t0 — fixed at mount. Read from localStorage so we capture the actual click
  // time, not when this component happened to mount. Falls back to "now" if
  // the click pre-dated testing mode being installed.
  const t0Ref = useRef<number>(readEndClickAt(sessionId) ?? Date.now());

  // Live tick for the "elapsed" display until all milestones are stamped.
  const [nowMs, setNowMs] = useState<number>(Date.now());

  // Milestone timestamps, written once and frozen.
  const [stamps, setStamps] = useState<Record<string, number>>({});

  // Poll for file existence. Stops once this room's combined_3.json is in.
  useEffect(() => {
    let cancelled = false;
    const ownDone = () => stamps["own_combined_3"] != null;

    async function checkFile(url: string): Promise<boolean> {
      try {
        const res = await fetch(url, { method: "GET" });
        return res.ok;
      } catch {
        return false;
      }
    }

    async function tick() {
      setNowMs(Date.now());
      if (ownDone()) return;
      const [ownFinal, partnerFinal, ownC3, partnerC3] = await Promise.all([
        checkFile(`/api/session/${encodeURIComponent(sessionId)}/final`),
        checkFile(`/api/session/${encodeURIComponent(partnerSessionId)}/final`),
        checkFile(`/api/session/${encodeURIComponent(sessionId)}/combined-3`),
        checkFile(`/api/session/${encodeURIComponent(partnerSessionId)}/combined-3`),
      ]);
      if (cancelled) return;
      const t = Date.now();
      setStamps((prev) => {
        const next = { ...prev };
        if (ownFinal && next["own_final"] == null) next["own_final"] = t;
        if (partnerFinal && next["partner_final"] == null) next["partner_final"] = t;
        if (ownFinal && partnerFinal && next["both_finals"] == null) next["both_finals"] = t;
        if (ownC3 && next["own_combined_3"] == null) next["own_combined_3"] = t;
        if (partnerC3 && next["partner_combined_3"] == null) next["partner_combined_3"] = t;
        if (ownC3 && partnerC3 && next["both_combined_3"] == null) next["both_combined_3"] = t;
        return next;
      });
    }

    void tick();
    const id = window.setInterval(() => { void tick(); }, 500);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [sessionId, partnerSessionId, stamps]);

  const t0 = t0Ref.current;
  const finalStamp = stamps["own_combined_3"] ?? null;
  const liveElapsed = (finalStamp ?? nowMs) - t0;

  const milestones: Milestone[] = [
    { key: "click", label: "Breakout closed", elapsedMs: 0 },
    {
      key: "own_final",
      label: "This room's summary ready",
      elapsedMs: stamps["own_final"] != null ? stamps["own_final"]! - t0 : null,
    },
    {
      key: "partner_final",
      label: "Other room's summary ready",
      elapsedMs: stamps["partner_final"] != null ? stamps["partner_final"]! - t0 : null,
    },
    {
      key: "both_finals",
      label: "Both rooms ready for in-room close",
      elapsedMs: stamps["both_finals"] != null ? stamps["both_finals"]! - t0 : null,
    },
    {
      key: "own_combined_3",
      label: "This room's three locked in",
      elapsedMs: stamps["own_combined_3"] != null ? stamps["own_combined_3"]! - t0 : null,
    },
    {
      key: "partner_combined_3",
      label: "Other room's three locked in",
      elapsedMs: stamps["partner_combined_3"] != null ? stamps["partner_combined_3"]! - t0 : null,
    },
    {
      key: "both_combined_3",
      label: "Plenary ready",
      elapsedMs: stamps["both_combined_3"] != null ? stamps["both_combined_3"]! - t0 : null,
    },
  ];

  return (
    <div className="testing-stopwatch" role="status" aria-live="polite">
      <div className="testing-stopwatch-header">
        <span className="testing-stopwatch-eyebrow">Closing timeline</span>
        <span className="testing-stopwatch-elapsed">{fmt(liveElapsed)}</span>
      </div>
      <ul className="testing-stopwatch-list">
        {milestones.map((m) => (
          <li
            key={m.key}
            className={`testing-stopwatch-row${m.elapsedMs != null ? " testing-stopwatch-row--done" : ""}`}
          >
            <span className="testing-stopwatch-row-marker" aria-hidden="true">
              {m.elapsedMs != null ? "✓" : "·"}
            </span>
            <span className="testing-stopwatch-row-label">{m.label}</span>
            <span className="testing-stopwatch-row-time">
              {m.elapsedMs != null ? fmt(m.elapsedMs) : "—"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function fmt(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (ms < 0) return "0.0s";
  return `${(ms / 1000).toFixed(1)}s`;
}
