import { useState, type FormEvent } from "react";
import { FacilitatorView } from "./FacilitatorView";
import { RoomView } from "./RoomView";
import { PlenaryDisplay } from "./plenary-display/PlenaryDisplay";

const BREAKOUTS = [
  { id: "ai-copilot-rollout", label: "AI Co-Pilot Rollout for Customer-Facing Teams" },
];

function Landing() {
  const [err, setErr] = useState<string | null>(null);
  const [pairBreakout, setPairBreakout] = useState(BREAKOUTS[0]!.id);
  const [pairAId, setPairAId] = useState("Meet-20");
  const [pairBId, setPairBId] = useState("Meet-21");
  const [pairing, setPairing] = useState(false);
  const [pairStatus, setPairStatus] = useState<string | null>(null);

  // Create a session pinned to a demo scenario. If a session with this name
  // already exists, we accept it only if it's already pinned to the same
  // scenario — that keeps the pair flow re-runnable with the same names. If
  // it exists with a different scenario (or no scenario), we error so the
  // user picks fresh names rather than getting confused state.
  const ensureSessionWithScenario = async (
    breakoutId: string,
    sessionId: string,
    scenarioId: string,
  ): Promise<void> => {
    const res = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ breakout: breakoutId, sessionId, demo_scenario: scenarioId }),
    });
    if (res.ok) return;
    const body = await res.json().catch(() => ({})) as { error?: string };
    const errMsg = (body.error ?? "").toLowerCase();
    if (errMsg.includes("already exists")) {
      // Verify the existing session is pinned to the same scenario
      const stateRes = await fetch(`/api/session/${encodeURIComponent(sessionId)}`);
      if (!stateRes.ok) throw new Error(body.error ?? "session conflict");
      const state = await stateRes.json() as { demo_scenario_id?: string | null; breakout_id: string };
      if (state.demo_scenario_id === scenarioId && state.breakout_id === breakoutId) {
        return; // truly idempotent — same pair, re-running
      }
      throw new Error(
        `'${sessionId}' already exists with a different scenario (${state.demo_scenario_id ?? "none"}). Pick a different name.`,
      );
    }
    throw new Error(body.error ?? `HTTP ${res.status}`);
  };

  const createPair = async (e: FormEvent) => {
    e.preventDefault();
    const aId = pairAId.trim();
    const bId = pairBId.trim();
    if (!aId || !bId) {
      setErr("Both session names are required.");
      return;
    }
    if (aId === bId) {
      setErr("Room 1 and Room 2 must have different session names.");
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(aId) || !/^[A-Za-z0-9_-]+$/.test(bId)) {
      setErr("Session names must be letters, digits, dash, or underscore only.");
      return;
    }

    // Open both windows synchronously while we still have the user gesture.
    // Browsers block the second popup if window.open is called after `await`,
    // because the gesture has been consumed by then. We open about:blank up
    // front and navigate to the real URLs once the sessions are created.
    // `noopener` is dropped so we keep the window reference — required for
    // the post-await navigation. Both windows are same-origin and ours, so
    // the security trade-off is fine here.
    const aUrl = `${window.location.origin}/?mode=facilitator&session=${encodeURIComponent(aId)}`;
    const bUrl = `${window.location.origin}/?mode=facilitator&session=${encodeURIComponent(bId)}`;
    const winA = window.open("about:blank", `facilitator-${aId}`, "popup,width=1280,height=800");
    const winB = window.open("about:blank", `facilitator-${bId}`, "popup,width=1280,height=800");
    if (!winA || !winB) {
      winA?.close();
      winB?.close();
      setErr(
        "Browser blocked one or both popups. Allow popups for this site (browser settings) and try again.",
      );
      return;
    }
    // Lightweight placeholder so the blank windows don't read as broken
    // during the ~1s session-creation round-trip.
    const placeholder = (label: string) =>
      `<!doctype html><meta charset="utf-8"><title>${label} — loading</title>` +
      `<style>body{font-family:system-ui,sans-serif;color:#9aa2ad;background:#0f1115;` +
      `padding:32px;margin:0}h1{color:#e7e9ec;font-weight:500;font-size:18px;margin:0 0 8px}` +
      `p{font-size:13px;margin:0}</style>` +
      `<h1>${label}</h1><p>Creating session…</p>`;
    try { winA.document.write(placeholder(aId)); winA.document.close(); } catch { /* ignore */ }
    try { winB.document.write(placeholder(bId)); winB.document.close(); } catch { /* ignore */ }

    setPairing(true);
    setErr(null);
    setPairStatus(null);
    try {
      // Resolve scenarios via the registry — never hardcode ids in the UI.
      setPairStatus("Loading demo scenarios…");
      const scenariosRes = await fetch("/api/demo-scenarios");
      if (!scenariosRes.ok) throw new Error(`/demo-scenarios ${scenariosRes.status}`);
      const { scenarios } = (await scenariosRes.json()) as {
        scenarios: { id: string; breakout_id: string; role: "primary" | "cross-pair" }[];
      };
      const forBreakout = scenarios.filter((s) => s.breakout_id === pairBreakout);
      const primary = forBreakout.find((s) => s.role === "primary");
      const crossPair = forBreakout.find((s) => s.role === "cross-pair");
      if (!primary || !crossPair) {
        throw new Error(
          `Breakout '${pairBreakout}' needs both a 'primary' and a 'cross-pair' demo scenario configured. Check config/demo-scenarios.json.`,
        );
      }

      setPairStatus(`Creating ${aId} (${primary.id})…`);
      await ensureSessionWithScenario(pairBreakout, aId, primary.id);
      setPairStatus(`Creating ${bId} (${crossPair.id})…`);
      await ensureSessionWithScenario(pairBreakout, bId, crossPair.id);
      setPairStatus("Opening both rooms…");
      winA.location.href = aUrl;
      winB.location.href = bUrl;
      setPairStatus(`Opened ${aId} and ${bId}. In each room: Stream demo → End demo → End breakout. Once both rooms end, the room closing agent appears.`);
    } catch (e) {
      // Roll back the placeholders so the user isn't left with two stuck windows.
      try { winA.close(); } catch { /* ignore */ }
      try { winB.close(); } catch { /* ignore */ }
      setErr(e instanceof Error ? e.message : String(e));
      setPairStatus(null);
    } finally {
      setPairing(false);
    }
  };

  return (
    <div className="quorum-landing">
      <header className="quorum-landing-header">
        <div className="quorum-landing-header-lead">
<div className="quorum-landing-brand">
            <span className="quorum-landing-brand-name">Quorum</span>
            <span className="quorum-landing-brand-tag">Conversation intelligence</span>
          </div>
        </div>
      </header>

      <main className="quorum-landing-main">
        <div className="quorum-landing-card">
          <div className="quorum-landing-eyebrow">New Session</div>
          <h1 className="quorum-landing-title">Start a parallel-room session</h1>
          <p className="quorum-landing-sub">
            Two breakouts run in parallel. Once both rooms end, Soren and Astrid
            each lead a short in-room closing; then Mira presents the
            categorised plenary input to the reconvened room.
          </p>

          <form className="quorum-landing-form" onSubmit={createPair}>
            <div className="quorum-landing-field">
              <label className="quorum-landing-label" htmlFor="pair-breakout">Breakout</label>
              <select
                id="pair-breakout"
                className="quorum-landing-input"
                value={pairBreakout}
                onChange={(e) => setPairBreakout(e.target.value)}
                disabled={pairing}
              >
                {BREAKOUTS.map((b) => (
                  <option key={b.id} value={b.id}>{b.label}</option>
                ))}
              </select>
            </div>
            <div className="quorum-landing-field-row">
              <div className="quorum-landing-field">
                <label className="quorum-landing-label" htmlFor="pair-a-id">First room (Soren)</label>
                <input
                  id="pair-a-id"
                  type="text"
                  value={pairAId}
                  placeholder="Meet-20"
                  onChange={(e) => setPairAId(e.target.value)}
                  className="quorum-landing-input"
                  pattern="[A-Za-z0-9_-]+"
                  title="Letters, digits, dash, underscore only"
                  disabled={pairing}
                />
              </div>
              <div className="quorum-landing-field">
                <label className="quorum-landing-label" htmlFor="pair-b-id">Second room (Astrid)</label>
                <input
                  id="pair-b-id"
                  type="text"
                  value={pairBId}
                  placeholder="Meet-21"
                  onChange={(e) => setPairBId(e.target.value)}
                  className="quorum-landing-input"
                  pattern="[A-Za-z0-9_-]+"
                  title="Letters, digits, dash, underscore only"
                  disabled={pairing}
                />
              </div>
            </div>
            <button
              type="submit"
              className="quorum-landing-cta"
              disabled={pairing}
            >
              {pairing ? "Working…" : "Open both rooms"}
            </button>
          </form>

          {pairStatus && <p className="quorum-landing-status">{pairStatus}</p>}
          {err && <p className="quorum-landing-error">{err}</p>}
        </div>
      </main>

      <footer className="quorum-landing-footer">
        <span className="quorum-landing-footer-dot" aria-hidden="true" />
        <span className="quorum-landing-footer-label">Local · No auth · Synthetic transcripts</span>
      </footer>
    </div>
  );
}

function SessionHub({ sessionId }: { sessionId: string }) {
  const [copied, setCopied] = useState(false);

  const copySessionId = async () => {
    try {
      await navigator.clipboard.writeText(sessionId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore — clipboard may be denied in some contexts
    }
  };

  const open = (mode: "facilitator") => {
    const url = `${window.location.origin}/?mode=${mode}&session=${sessionId}`;
    window.location.href = url;
  };

  return (
    <div className="quorum-landing">
      <header className="quorum-landing-header">
        <div className="quorum-landing-header-lead">
<div className="quorum-landing-brand">
            <span className="quorum-landing-brand-name">Quorum</span>
            <span className="quorum-landing-brand-tag">Session Ready</span>
          </div>
        </div>
      </header>

      <main className="quorum-landing-main">
        <div className="quorum-landing-card">
          <div className="quorum-landing-eyebrow">Ready to open</div>
          <h1 className="quorum-landing-title">{sessionId}</h1>
          <button
            type="button"
            className="quorum-landing-copy"
            onClick={() => { void copySessionId(); }}
            title="Copy session id"
          >
            {copied ? "Copied" : "Copy session id"}
          </button>

          <div className="quorum-landing-actions">
            <button
              type="button"
              className="quorum-landing-cta"
              onClick={() => open("facilitator")}
            >
              Open facilitator screen
            </button>
          </div>

          <p className="quorum-landing-hint">
            To stream the demo transcript without a mic, run:
            <code>npm run feed -- --session {sessionId}</code>
          </p>

          <a className="quorum-landing-back" href="/">← back to home</a>
        </div>
      </main>

      <footer className="quorum-landing-footer">
        <span className="quorum-landing-footer-dot" aria-hidden="true" />
        <span className="quorum-landing-footer-label">Local · No auth · Synthetic transcripts</span>
      </footer>
    </div>
  );
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode");
  const session = params.get("session");

  // Plenary display mode — no session param needed; uses pair= instead.
  // URL: ?mode=plenary-display&pair=<sessionA>__<sessionB>
  // If pair is absent, fall through to an error message in the component.
  if (mode === "plenary-display") {
    const pair = params.get("pair") ?? "";
    const [sessionAId, sessionBId] = pair.split("__");
    return (
      <PlenaryDisplay
        sessionAId={sessionAId ?? ""}
        sessionBId={sessionBId ?? ""}
      />
    );
  }

  // No session at all — landing page (start new / resume existing)
  if (!session) return <Landing />;

  // Session given, no mode — show the hub with three big buttons
  if (!mode) return <SessionHub sessionId={session} />;

  if (mode === "facilitator") return <FacilitatorView sessionId={session} />;
  if (mode === "room") return <RoomView sessionId={session} />;

  // Unknown mode — fall back to the hub
  return <SessionHub sessionId={session} />;
}
