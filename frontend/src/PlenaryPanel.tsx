import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "./types";
import { ClosingPanel } from "./ClosingPanel";
import { TestingStopwatch } from "./TestingStopwatch";

// ---------------------------------------------------------------------------
// PlenaryPanel — post-breakout closing flow.
//
// Drives all three closing agents:
//   1. Per-room closing (Soren in A or Astrid in B). Sync-gated on the partner
//      room's final_output.json. Writes combined_3.json. Or skip via the
//      facilitator affordance.
//   2. Plenary closing (Mira). Gated on both rooms' combined_3.json. Reads
//      categorised plenary_input.json.
//
// Visual: when not in an active closing, renders as a centered modal overlay
// with a translucent backdrop on top of the (frozen) 4-panel facilitator
// surface. When the facilitator clicks "Begin closing", returns ClosingPanel
// directly (full-screen takeover via AgentStage).
// ---------------------------------------------------------------------------

interface Props {
  currentSessionId: string;
  currentBreakoutId: string;
}

interface RoomReadiness {
  sessionId: string;
  hasFinalOutput: boolean;
  hasCombined3: boolean;
  status: "active" | "paused" | "ended" | "unknown";
}

type ClosingMode = "room" | "plenary";

// Pre-minted ephemeral key shape mirrors backend POST /closing/{room,plenary}/start.
// OpenAI Realtime keys have a short TTL; we keep `expires_at` so consumers can
// fall back to a fresh mint if the cached key is stale on click.
interface PreMintedSession {
  ephemeral_key: string;
  expires_at: number;
  model: string;
  voice: string;
  // mintedFor: which mode this key was minted for. A "room" key won't work for
  // "plenary" and vice versa.
  mintedFor: ClosingMode;
}

export function PlenaryPanel({ currentSessionId, currentBreakoutId }: Props) {
  const [partners, setPartners] = useState<SessionSummary[]>([]);
  const [partnerId, setPartnerId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [thisRoom, setThisRoom] = useState<RoomReadiness | null>(null);
  const [partnerRoom, setPartnerRoom] = useState<RoomReadiness | null>(null);
  const [closingActive, setClosingActive] = useState<ClosingMode | null>(null);
  const [skipBusy, setSkipBusy] = useState(false);
  const [skipArmed, setSkipArmed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusBySession, setStatusBySession] = useState<Record<string, RoomReadiness["status"]>>({});
  // Pre-minted ephemeral key cache. Filled the moment the relevant gate
  // (bothFinalsReady for room closing, bothCombinedReady for plenary) opens.
  // Consumed by ClosingPanel as initialStartData prop. Stale or missing →
  // ClosingPanel falls back to a fresh mint, so this is best-effort.
  const [preMintedRoom, setPreMintedRoom] = useState<PreMintedSession | null>(null);
  const [preMintedPlenary, setPreMintedPlenary] = useState<PreMintedSession | null>(null);
  const preMintInFlightRef = useRef<{ room: boolean; plenary: boolean }>({ room: false, plenary: false });

  // Discover partner sessions in the same breakout. The pair flow normally
  // produces exactly one — auto-select it. If somehow more than one matches,
  // prefer the most recent ended room.
  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const res = await fetch("/api/sessions");
        if (!res.ok) throw new Error(`GET /sessions ${res.status}`);
        const data = (await res.json()) as { sessions: SessionSummary[] };
        if (cancelled) return;
        const sameBreakout = data.sessions.filter(
          (s) => s.session_id !== currentSessionId && s.breakout_id === currentBreakoutId,
        );
        const map: Record<string, RoomReadiness["status"]> = {};
        for (const s of data.sessions) {
          if (s.breakout_id === currentBreakoutId) map[s.session_id] = s.status;
        }
        setStatusBySession(map);

        const ended = sameBreakout.filter((s) => s.status === "ended");
        const active = sameBreakout.filter((s) => s.status !== "ended");
        const merged = [...ended, ...active];
        setPartners(merged);
        if (merged.length > 0 && !partnerId) {
          setPartnerId(merged[0]!.session_id);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void poll();
    const id = window.setInterval(poll, 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [currentSessionId, currentBreakoutId, partnerId]);

  // Poll readiness — both rooms' final_output and combined_3.
  useEffect(() => {
    if (!partnerId) return;
    let cancelled = false;
    async function check(sessionId: string): Promise<RoomReadiness> {
      const finalRes = await fetch(`/api/session/${sessionId}/final`).catch(() => null);
      const hasFinalOutput = finalRes?.ok ?? false;
      const combinedRes = await fetch(`/api/session/${sessionId}/combined-3`).catch(() => null);
      const hasCombined3 = combinedRes?.ok ?? false;
      return {
        sessionId,
        hasFinalOutput,
        hasCombined3,
        status: statusBySession[sessionId] ?? "unknown",
      };
    }
    async function poll() {
      const [a, b] = await Promise.all([check(currentSessionId), check(partnerId)]);
      if (cancelled) return;
      setThisRoom(a);
      setPartnerRoom(b);
    }
    void poll();
    const id = window.setInterval(poll, 1_500);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [currentSessionId, partnerId, statusBySession]);

  // Position is determined by lexical sort of session IDs (matches the
  // server-side ordering used to write plenary_input.json).
  function thisRoomPosition(): "A" | "B" {
    if (!partnerId) return "A";
    return [currentSessionId, partnerId].sort()[0] === currentSessionId ? "A" : "B";
  }
  function thisRoomPersona(): "soren" | "astrid" {
    return thisRoomPosition() === "A" ? "soren" : "astrid";
  }
  // Display labels are just the session IDs — what the facilitator typed on
  // landing (e.g. "Meet-20", "Meet-21").
  const thisRoomLabel = currentSessionId;
  const partnerRoomLabel = partnerId || "the other room";

  const bothFinalsReady = thisRoom?.hasFinalOutput && partnerRoom?.hasFinalOutput;
  const bothCombinedReady = thisRoom?.hasCombined3 && partnerRoom?.hasCombined3;
  const thisRoomDone = thisRoom?.hasCombined3 ?? false;
  const partnerRoomDone = partnerRoom?.hasCombined3 ?? false;
  // PlenaryPanel only mounts once *this* room has ended, so the breakout-side
  // wait is always on the partner. "active" or "paused" = still talking.
  const partnerInBreakout =
    partnerRoom != null && partnerRoom.status !== "ended" && partnerRoom.status !== "unknown";

  // ---------------------------------------------------------------------------
  // Pre-mint the OpenAI Realtime ephemeral key the moment the relevant gate
  // opens. This shaves the ~1-3s mint round-trip off click-to-talk latency —
  // by the time the facilitator's finger reaches "Begin Closing", the key
  // is already in memory. The key has a short TTL (~60s), so we re-mint
  // automatically if the cached one staled out before the click.
  //
  // Zero-accuracy-risk: failure (or staleness) is invisible — ClosingPanel
  // falls back to a fresh mint on click, which is exactly today's behaviour.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!partnerId) return;
    if (closingActive) return;
    // Room negotiator pre-mint: gated on both finals existing, no combined-3
    // for this room yet, and no fresh cached key.
    const roomGateOpen = Boolean(bothFinalsReady) && !thisRoomDone && !bothCombinedReady;
    const roomCacheStale =
      !preMintedRoom || preMintedRoom.expires_at * 1000 - Date.now() < 10_000;
    if (roomGateOpen && roomCacheStale && !preMintInFlightRef.current.room) {
      preMintInFlightRef.current.room = true;
      void (async () => {
        try {
          const res = await fetch("/api/closing/room/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session_id: currentSessionId,
              persona: thisRoomPersona(),
              partner_session_id: partnerId,
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as Omit<PreMintedSession, "mintedFor">;
            setPreMintedRoom({ ...data, mintedFor: "room" });
          }
          // Non-ok responses are intentionally swallowed — ClosingPanel will
          // mint fresh on click and surface any error there.
        } catch {
          // Network error → also handled by ClosingPanel's fresh mint.
        } finally {
          preMintInFlightRef.current.room = false;
        }
      })();
    }

    // Plenary pre-mint: gated on both combined-3 existing.
    const plenaryGateOpen = Boolean(bothCombinedReady);
    const plenaryCacheStale =
      !preMintedPlenary || preMintedPlenary.expires_at * 1000 - Date.now() < 10_000;
    if (plenaryGateOpen && plenaryCacheStale && !preMintInFlightRef.current.plenary) {
      preMintInFlightRef.current.plenary = true;
      void (async () => {
        try {
          const res = await fetch("/api/closing/plenary/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session_a_id: currentSessionId,
              session_b_id: partnerId,
            }),
          });
          if (res.ok) {
            const data = (await res.json()) as Omit<PreMintedSession, "mintedFor">;
            setPreMintedPlenary({ ...data, mintedFor: "plenary" });
          }
        } catch {
          // ignore — fresh mint on click
        } finally {
          preMintInFlightRef.current.plenary = false;
        }
      })();
    }
  }, [
    partnerId,
    closingActive,
    bothFinalsReady,
    bothCombinedReady,
    thisRoomDone,
    preMintedRoom,
    preMintedPlenary,
    currentSessionId,
  ]);

  async function handleSkip() {
    if (!partnerId || !thisRoom?.hasFinalOutput || !partnerRoom?.hasFinalOutput) return;
    setSkipBusy(true);
    setActionError(null);
    try {
      const res = await fetch("/api/closing/room/skip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: currentSessionId,
          partner_session_id: partnerId,
          room: thisRoomPosition(),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `skip ${res.status}`);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSkipBusy(false);
      setSkipArmed(false);
    }
  }

  // Active closing takes over the surface — render only the ClosingPanel.
  if (closingActive && partnerId) {
    // Hand the pre-minted key down only if it matches the active mode AND is
    // still fresh (>10s of TTL left). Anything else, ClosingPanel mints fresh.
    const cached = closingActive === "room" ? preMintedRoom : preMintedPlenary;
    const cachedFresh =
      cached &&
      cached.mintedFor === closingActive &&
      cached.expires_at * 1000 - Date.now() > 10_000
        ? cached
        : null;
    return (
      <ClosingPanel
        sessionId={currentSessionId}
        partnerSessionId={partnerId}
        mode={closingActive}
        persona={closingActive === "room" ? thisRoomPersona() : undefined}
        onClose={() => setClosingActive(null)}
        preMintedSession={cachedFresh}
      />
    );
  }

  // Decide which modal state to show.
  // - bothCombinedReady: Mira ready (plenary)
  // - bothFinalsReady && !thisRoomDone: this room's agent ready (Soren or Astrid)
  // - thisRoomDone && !partnerRoomDone: waiting on the other room
  // - default: waiting on both
  const persona: "soren" | "astrid" | "mira" = bothCombinedReady
    ? "mira"
    : thisRoomPersona();

  let modalEyebrow = "Hold";
  let modalTitle = "Preparing the plenary view";
  let modalRoomTag = "Both rooms must finish before closing";
  let modalCta: { label: string; onClick: () => void } | null = null;
  let modalSkip: { label: string; onClick: () => void } | null = null;

  if (bothCombinedReady) {
    modalEyebrow = "Ready";
    modalTitle = "Mira is ready";
    modalRoomTag = "Plenary";
    modalCta = { label: "Begin Plenary", onClick: () => setClosingActive("plenary") };
  } else if (bothFinalsReady && !thisRoomDone) {
    modalEyebrow = "Ready";
    modalTitle = `${persona === "soren" ? "Soren" : "Astrid"} is ready`;
    modalRoomTag = `${thisRoomLabel} · In-Room Closing`;
    modalCta = { label: "Begin Closing", onClick: () => setClosingActive("room") };
  } else if (thisRoomDone && !partnerRoomDone) {
    modalEyebrow = "Hold";
    modalTitle = "Waiting for the other room";
    modalRoomTag = `${partnerRoomLabel} is finishing their three`;
  } else if (partnerInBreakout) {
    modalEyebrow = "Hold";
    modalTitle = `${partnerRoomLabel} is still in breakout`;
    modalRoomTag = "We'll move on once they wrap";
  } else {
    // Both rooms have ended their breakout, but at least one final_output.json
    // is still being written by the synthesis pass. Surface the warm-up so the
    // facilitator (and the room) know something is actually happening.
    const personaName = persona === "soren" ? "Soren" : "Astrid";
    const thisFinalReady = thisRoom?.hasFinalOutput ?? false;
    const partnerFinalReady = partnerRoom?.hasFinalOutput ?? false;
    modalEyebrow = "Warming up";
    modalTitle = `${personaName} is warming up`;
    modalRoomTag = !thisFinalReady && !partnerFinalReady
      ? "Synthesising both rooms' discussions"
      : !thisFinalReady
        ? "Synthesising this room's discussion"
        : "Reading the other room's synthesis";
  }

  const showSkipAffordance = bothFinalsReady && !thisRoomDone && !bothCombinedReady;
  if (showSkipAffordance) {
    modalSkip = skipArmed
      ? {
          label: skipBusy ? "Skipping…" : "Confirm skip",
          onClick: () => {
            void handleSkip();
          },
        }
      : { label: "Skip — auto-synth", onClick: () => setSkipArmed(true) };
  }

  return (
    <div className={`plenary-modal-backdrop plenary-modal-backdrop--${persona}`}>
      <div className="plenary-modal" role="dialog" aria-modal="true" aria-labelledby="plenary-modal-title">
        <div className="plenary-modal-eyebrow">
          <span className="plenary-modal-eyebrow-dot" aria-hidden="true" />
          <span>{modalEyebrow}</span>
        </div>
        <div className="plenary-modal-title" id="plenary-modal-title">
          {modalTitle}
        </div>
        <div className="plenary-modal-room-tag">{modalRoomTag}</div>

        {modalCta && (
          <button className="plenary-modal-cta" onClick={modalCta.onClick}>
            {modalCta.label}
          </button>
        )}

        {bothCombinedReady && partnerId && (
          <button
            type="button"
            className="plenary-modal-review"
            onClick={() => {
              const pair = [currentSessionId, partnerId].sort().join("__");
              const url = `${window.location.origin}/?mode=plenary-display&pair=${encodeURIComponent(pair)}`;
              window.open(url, `plenary-display-${pair}`, "popup,width=1280,height=900");
            }}
          >
            Open review website
          </button>
        )}

        {modalSkip && (
          <div className="plenary-modal-skip-row">
            {skipArmed && (
              <button
                type="button"
                className="plenary-modal-skip-cancel"
                onClick={() => setSkipArmed(false)}
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              className={`plenary-modal-skip${skipArmed ? " plenary-modal-skip--armed" : ""}`}
              onClick={modalSkip.onClick}
              disabled={skipBusy}
            >
              {modalSkip.label}
            </button>
          </div>
        )}

        {(error || actionError) && (
          <p className="plenary-modal-error">{error ?? actionError}</p>
        )}

        {partners.length === 0 && (
          <p className="plenary-modal-error">
            Waiting for the partner room to join this breakout.
          </p>
        )}

        {partnerId && (
          <TestingStopwatch
            sessionId={currentSessionId}
            partnerSessionId={partnerId}
          />
        )}
      </div>
    </div>
  );
}
