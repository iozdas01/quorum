import { useState, useEffect, useRef, useMemo } from "react";
import type { ReactNode } from "react";
import { useSession } from "./useSession";
import { RoomPanel, type RoomPanelItem, type RoomPanelChip } from "./RoomPanel";
import { ItemFocalOverlay } from "./ItemFocalOverlay";
import { AllItemsOverlay } from "./AllItemsOverlay";
import { TranscriptStream } from "./TranscriptStream";
import { PlenaryPanel } from "./PlenaryPanel";
import { writeEndClickAt } from "./TestingStopwatch";
import type {
  DiscussionPoint,
  Idea,
  ActionItem,
} from "./types";

interface FacilitatorViewProps {
  sessionId: string;
}

const VISIBLE_PER_PANEL = 3;
const FRESHNESS_MS = 30_000;

function prettifyBreakoutId(id: string): string {
  return id
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

interface FocalSpec {
  kindLabel: string;
  title: string;
  detail: ReactNode;
}

interface AllSpec {
  label: string;
  items: RoomPanelItem[];
}

function DiscussionPointDetail({ p }: { p: DiscussionPoint }) {
  return (
    <>
      {p.description && <p className="focal-overlay-paragraph">{p.description}</p>}
      {p.opposing_positions && (
        <ul className="focal-overlay-positions">
          <li>— {p.opposing_positions.a_label}</li>
          <li>— {p.opposing_positions.b_label}</li>
        </ul>
      )}
    </>
  );
}

function IdeaDetail({ o }: { o: Idea }) {
  return (
    <>
      <p className="focal-overlay-paragraph">{o.statement}</p>
      {o.basis && (
        <p className="focal-overlay-paragraph focal-overlay-paragraph--muted">
          {o.basis}
        </p>
      )}
    </>
  );
}

function ActionDetail({ a }: { a: ActionItem }) {
  return (
    <>
      <p className="focal-overlay-paragraph">{a.description}</p>
      <dl className="focal-overlay-meta">
        {a.due && (
          <>
            <dt>Due</dt>
            <dd>{a.due}</dd>
          </>
        )}
        <dt>Status</dt>
        <dd>{a.status.replace(/_/g, " ")}</dd>
      </dl>
    </>
  );
}

function actionStatusChip(a: ActionItem): RoomPanelChip | null {
  if (a.status === "in_progress") return { label: "In progress" };
  if (a.status === "accepted") return { label: "Accepted" };
  return null;
}

export function FacilitatorView({ sessionId }: FacilitatorViewProps) {
  const {
    state,
    transcriptChunks,
    livePartialTranscript,
    loading,
    error,
    actions,
  } = useSession(sessionId);

  const [focused, setFocused] = useState<FocalSpec | null>(null);
  const [allOpen, setAllOpen] = useState<AllSpec | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);

  const [micActive, setMicActive] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const stopMicRef = useRef<(() => void) | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [demoActive, setDemoActive] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [endArmed, setEndArmed] = useState(false);

  // Track which item IDs are "new" — added in the most recent state update.
  // 30s window then auto-clears. Drives the purple freshness border.
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const seenIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!state) return;
    const allIds = new Set<string>();
    state.discussion_points.forEach((p) => allIds.add(p.id));
    state.ideas.forEach((o) => allIds.add(o.id));
    state.open_questions.forEach((q) => allIds.add(q.id));
    state.action_items.forEach((a) => allIds.add(a.id));

    const seen = seenIdsRef.current;
    const newlyArrived: string[] = [];
    allIds.forEach((id) => {
      if (!seen.has(id)) newlyArrived.push(id);
    });
    seenIdsRef.current = allIds;

    if (newlyArrived.length === 0) return;

    setFreshIds((prev) => {
      const next = new Set(prev);
      newlyArrived.forEach((id) => next.add(id));
      return next;
    });

    const timeouts = newlyArrived.map((id) =>
      window.setTimeout(() => {
        setFreshIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }, FRESHNESS_MS)
    );

    return () => {
      timeouts.forEach((t) => window.clearTimeout(t));
    };
  }, [state]);

  // ESC closes the transcript panel
  useEffect(() => {
    if (!transcriptOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTranscriptOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [transcriptOpen]);

  const handlePause = async () => {
    setActionError(null);
    try {
      await actions.pause();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResume = async () => {
    setActionError(null);
    try {
      await actions.resume();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEnd = async () => {
    setActionError(null);
    if (demoActive) {
      try {
        await actions.endDemo();
      } catch {
        /* best-effort */
      }
      setDemoActive(false);
    }
    // Stamp the click time before the await so the closing-timeline stopwatch
    // in PlenaryPanel sees the actual click moment, not the request response.
    // Reads it back from localStorage once status flips to ended.
    writeEndClickAt(sessionId, Date.now());
    try {
      await actions.end();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setEndArmed(false);
  };

  const streamDemo = async () => {
    setDemoError(null);
    setDemoActive(true);
    try {
      await actions.streamDemo();
    } catch (err) {
      setDemoError(err instanceof Error ? err.message : String(err));
      setDemoActive(false);
    }
  };

  const endDemo = async () => {
    setDemoError(null);
    try {
      await actions.endDemo();
    } catch (err) {
      setDemoError(err instanceof Error ? err.message : String(err));
    }
    setDemoActive(false);
  };

  const toggleMic = async () => {
    if (micActive) {
      stopMicRef.current?.();
      stopMicRef.current = null;
      setMicActive(false);
      // Force a context-processor pass on the partial window so panels catch
      // up to the moment of the mic-off instead of waiting for the next 60s
      // tick. Fire-and-forget; server returns 202 immediately.
      void actions.flush().catch(() => undefined);
      return;
    }
    setMicError(null);
    try {
      const stop = await actions.startMic();
      stopMicRef.current = stop;
      setMicActive(true);
    } catch (err) {
      setMicError(err instanceof Error ? err.message : String(err));
    }
  };

  // When the breakout ends, scroll the closing flow into view so the
  // facilitator can find the per-room voice agent without hunting for it.
  const closingRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (state?.status === "ended" && closingRef.current) {
      closingRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [state?.status]);

  // Build panel item lists from state. Order: most-recently-added first.
  const discussionItems: RoomPanelItem[] = useMemo(() => {
    if (!state) return [];
    return state.discussion_points
      .filter((p) => p.status === "active")
      .slice()
      .reverse()
      .map((p) => {
        const chips: RoomPanelChip[] = [];
        if (freshIds.has(p.id)) chips.push({ label: "New", kind: "new" });
        if (p.opposing_positions) chips.push({ label: "Tension" });
        return {
          id: p.id,
          headline: p.label,
          detail: <DiscussionPointDetail p={p} />,
          chips,
          isNew: freshIds.has(p.id),
        };
      });
  }, [state, freshIds]);

  const actionItemsList: RoomPanelItem[] = useMemo(() => {
    if (!state) return [];
    return state.action_items
      .filter((a) => a.status !== "done")
      .slice()
      .reverse()
      .map((a) => {
        const chips: RoomPanelChip[] = [];
        if (a.due) chips.push({ label: `Due ${a.due}`, kind: "due" });
        const statusChip = actionStatusChip(a);
        if (statusChip) chips.push(statusChip);
        if (freshIds.has(a.id)) chips.push({ label: "New", kind: "new" });
        return {
          id: a.id,
          headline: a.description,
          detail: <ActionDetail a={a} />,
          chips,
          isNew: freshIds.has(a.id),
        };
      });
  }, [state, freshIds]);

  const questionItems: RoomPanelItem[] = useMemo(() => {
    if (!state) return [];
    return state.open_questions
      .filter((q) => q.status === "open")
      .slice()
      .reverse()
      .map((q) => {
        const chips: RoomPanelChip[] = [];
        if (freshIds.has(q.id)) chips.push({ label: "New", kind: "new" });
        return {
          id: q.id,
          headline: q.question,
          detail: undefined,
          chips,
          isNew: freshIds.has(q.id),
        };
      });
  }, [state, freshIds]);

  const ideaItems: RoomPanelItem[] = useMemo(() => {
    if (!state) return [];
    return state.ideas
      .slice()
      .reverse()
      .map((o) => {
        const chips: RoomPanelChip[] = [];
        if (freshIds.has(o.id)) chips.push({ label: "New", kind: "new" });
        return {
          id: o.id,
          headline: o.statement,
          detail: <IdeaDetail o={o} />,
          chips,
          isNew: freshIds.has(o.id),
        };
      });
  }, [state, freshIds]);

  if (loading) {
    return (
      <div className="loading-screen">
        <p>Loading session…</p>
      </div>
    );
  }

  if (error || !state) {
    return (
      <div className="error-screen">
        <p>Session unavailable: {error ?? "state is null"}</p>
      </div>
    );
  }

  const sessionStatusLabel =
    state.status === "ended" ? "Ended" : state.status === "paused" ? "Paused" : "Live";

  const openItem = (kindLabel: string) => (item: RoomPanelItem) => {
    setFocused({
      kindLabel,
      title: item.headline,
      detail: item.detail ?? null,
    });
  };

  const ideasSubtitle = `${ideaItems.length} of 3 committed`;

  return (
    <div className={`room-stage room-stage--${state.status}`}>
      <header className="room-stage-header">
        <div className="room-stage-header-lead">
<div className="room-stage-brand">
            <span className="room-stage-brand-name">Quorum</span>
            <span className="room-stage-room-tag">{state.session_id}</span>
          </div>
        </div>
        <div className="room-stage-header-actions">
          <div className="room-stage-breakout">
            <div className="room-stage-breakout-label">Breakout</div>
            <div className="room-stage-breakout-name">
              {prettifyBreakoutId(state.breakout_id)}
            </div>
          </div>
          <div className="room-stage-divider" aria-hidden="true" />
          <div
            className={`room-stage-status room-stage-status--${state.status}`}
            title={sessionStatusLabel}
          >
            <span className="room-stage-status-dot" aria-hidden="true" />
            <span>{sessionStatusLabel}</span>
          </div>
        </div>
      </header>

      {(micError || actionError || demoError) && (
        <p className="room-stage-header-error">{micError ?? actionError ?? demoError}</p>
      )}

      {/*
        4-panel grid is always shown — when state.status === "ended" the cards
        freeze with whatever they last contained, and PlenaryPanel renders as
        a modal overlay on top (instead of replacing the grid).
      */}
      <main className="room-stage-grid" ref={closingRef}>
          <RoomPanel
            num="01"
            label="Discussion"
            subtitle={
              discussionItems.length === 1
                ? "1 active point"
                : `${discussionItems.length} active points`
            }
            items={discussionItems}
            visibleCount={VISIBLE_PER_PANEL}
            emptyLabel="The room hasn't surfaced points yet."
            onItemClick={openItem("Discussion point")}
            onShowAll={() =>
              setAllOpen({ label: "Discussion points", items: discussionItems })
            }
          />
          <RoomPanel
            num="02"
            label="Action Items"
            subtitle={
              actionItemsList.length === 1
                ? "1 commitment"
                : `${actionItemsList.length} commitments`
            }
            items={actionItemsList}
            visibleCount={VISIBLE_PER_PANEL}
            emptyLabel="No action items yet."
            onItemClick={openItem("Action item")}
            onShowAll={() =>
              setAllOpen({ label: "Action items", items: actionItemsList })
            }
          />
          <RoomPanel
            num="03"
            label="Open Questions"
            subtitle={
              questionItems.length === 1
                ? "1 unresolved"
                : `${questionItems.length} unresolved`
            }
            items={questionItems}
            visibleCount={VISIBLE_PER_PANEL}
            emptyLabel="No open questions."
            onItemClick={openItem("Open question")}
            onShowAll={() =>
              setAllOpen({ label: "Open questions", items: questionItems })
            }
          />
          <RoomPanel
            num="04"
            label="Ideas"
            subtitle={ideasSubtitle}
            items={ideaItems}
            visibleCount={VISIBLE_PER_PANEL}
            emptyLabel="No ideas committed yet."
            onItemClick={openItem("Idea")}
            onShowAll={() => setAllOpen({ label: "Ideas", items: ideaItems })}
          />
      </main>

      {state.status === "ended" && (
        <PlenaryPanel
          currentSessionId={state.session_id}
          currentBreakoutId={state.breakout_id}
        />
      )}

      {/*
        5-min nudge is intentionally NOT rendered. The facilitator and room
        share one screen — any visible system reminder breaks the Golden Rule
        (no operational chatter to the room). Backend scheduler keeps running
        but its output is dropped here.
      */}

{state.status !== "ended" && (
        <footer className="room-stage-footer">
          <div className="room-stage-listening">
            <span className="room-stage-listening-dot" aria-hidden="true" />
            <span className="room-stage-listening-label">Listening</span>
          </div>
          <div className="room-stage-controls">
            <button
              className={`btn btn--mic ${micActive ? "btn--mic--on" : ""}`}
              onClick={() => {
                void toggleMic();
              }}
            >
              {micActive ? "Mic on" : "Mic off"}
            </button>
            {state.status === "active" ? (
              <button className="btn btn--secondary" onClick={() => void handlePause()}>
                Pause
              </button>
            ) : (
              <button className="btn btn--secondary" onClick={() => void handleResume()}>
                Resume
              </button>
            )}
            <button
              className={`btn ${transcriptOpen ? "btn--primary" : "btn--secondary"}`}
              onClick={() => setTranscriptOpen((v) => !v)}
              aria-expanded={transcriptOpen}
              aria-controls="transcript-panel"
            >
              <span className="transcript-toggle-icon">
                <span className="transcript-toggle-glyph" aria-hidden="true">
                  <span /><span /><span />
                </span>
                Transcript
              </span>
            </button>
            <button
              className={`btn ${demoActive ? "btn--warning" : "btn--secondary"}`}
              onClick={() => {
                void (demoActive ? endDemo() : streamDemo());
              }}
            >
              {demoActive ? "End demo" : "Stream demo"}
            </button>
            {endArmed ? (
              <>
                <button className="btn btn--danger" onClick={() => void handleEnd()}>
                  Confirm end
                </button>
                <button className="btn btn--ghost btn--small" onClick={() => setEndArmed(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button className="btn btn--danger" onClick={() => setEndArmed(true)}>
                End breakout
              </button>
            )}
          </div>
        </footer>
      )}

      <div
        className={`transcript-panel-backdrop${transcriptOpen ? " open" : ""}`}
        onClick={() => setTranscriptOpen(false)}
        aria-hidden={!transcriptOpen}
      />
      <aside
        id="transcript-panel"
        className={`transcript-panel${transcriptOpen ? " open" : ""}`}
        aria-hidden={!transcriptOpen}
        aria-label="Transcript"
      >
        <header className="transcript-panel-header">
          <div>
            <div className="transcript-panel-title">Transcript</div>
            <div className="transcript-panel-sub">Live · Whisper</div>
          </div>
          <button
            className="transcript-panel-close"
            onClick={() => setTranscriptOpen(false)}
            aria-label="Close transcript"
          >
            ×
          </button>
        </header>
        <TranscriptStream
          chunks={transcriptChunks}
          livePartial={micActive ? livePartialTranscript : ""}
        />
      </aside>

      {focused && (
        <ItemFocalOverlay
          kindLabel={focused.kindLabel}
          title={focused.title}
          detail={focused.detail}
          onClose={() => setFocused(null)}
        />
      )}

      {allOpen && (
        <AllItemsOverlay
          label={allOpen.label}
          items={allOpen.items}
          onItemClick={(item) => {
            setAllOpen(null);
            setFocused({
              kindLabel: allOpen.label.replace(/s$/, ""),
              title: item.headline,
              detail: item.detail ?? null,
            });
          }}
          onClose={() => setAllOpen(null)}
        />
      )}
    </div>
  );
}
