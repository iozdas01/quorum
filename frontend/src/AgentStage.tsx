import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

// ---------------------------------------------------------------------------
// AgentStage — full-screen takeover for the closing flow agents
// (Soren in position-A room, Astrid in position-B room, Mira at plenary).
// Pure visual shell: renders the ACN/Quorum header, animated waveform disc,
// agent name + role, hero slot (blurb / live utterance / status), CTAs, and
// footer. The roomTag prop overrides the persona default — pass the room's
// session ID (e.g. "Meet-20") so the room sees its own label.
//
// Audio/WebRTC plumbing lives in ClosingPanel — this component just receives
// `amp` (0 idle, 1 live speaking) which drives the waveform amplitude.
// ---------------------------------------------------------------------------

export type AgentPersona = "soren" | "astrid" | "mira";
export type AgentPhase =
  | "idle"
  | "preparing"
  | "connecting"
  | "live"
  | "ending"
  | "ended"
  | "error";

interface AgentStageProps {
  persona: AgentPersona;
  phase: AgentPhase;
  statusLabel: string;
  hero?: ReactNode;
  history?: ReactNode;
  primary?: { label: string; onClick: () => void; disabled?: boolean };
  secondary?: { label: string; onClick: () => void; disabled?: boolean };
  onClose: () => void;
  // Drives waveform amplitude. 0 = idle, 1 = live + speaking.
  // Used when `ampRef` is not supplied.
  amp: number;
  // Optional live amplitude source. When provided, the draw loop reads
  // `ampRef.current` each frame and ignores the `amp` prop — so the strings
  // can track the agent's actual audio output (via AnalyserNode) instead of
  // a binary speaking/not-speaking flag that leads and trails the voice.
  ampRef?: { current: number };
  // Optional override for the header room tag. When omitted, falls back to
  // the persona's default (Meet-20 / Meet-21 / Plenary).
  roomTag?: string;
}

interface AgentDef {
  name: string;
  role: string;
  roomTag: string;
  blurb: string;
  footerWaiting: string;
  palette: { r: number; g: number; b: number; a: number }[];
  isMira: boolean;
}

const AGENTS: Record<AgentPersona, AgentDef> = {
  soren: {
    name: "Soren",
    role: "In-Room Closing",
    roomTag: "Meet-20",
    blurb:
      "I'll walk through both rooms' final 3 with you and we'll commit a combined 3 together. Three turns, no surprises.",
    footerWaiting: "Sync gate cleared",
    palette: [
      { r: 161, g: 0, b: 255, a: 0.55 },
      { r: 194, g: 163, b: 255, a: 0.45 },
      { r: 230, g: 220, b: 255, a: 0.7 },
      { r: 116, g: 0, b: 192, a: 0.4 },
      { r: 255, g: 255, b: 255, a: 0.3 },
    ],
    isMira: false,
  },
  astrid: {
    name: "Astrid",
    role: "In-Room Closing",
    roomTag: "Meet-21",
    blurb:
      "Same as Soren, just from our side. We'll get to a combined 3 over three turns.",
    footerWaiting: "Sync gate cleared",
    palette: [
      { r: 255, g: 80, b: 160, a: 0.55 },
      { r: 255, g: 183, b: 214, a: 0.45 },
      { r: 255, g: 230, b: 240, a: 0.7 },
      { r: 220, g: 40, b: 120, a: 0.4 },
      { r: 255, g: 255, b: 255, a: 0.28 },
    ],
    isMira: false,
  },
  mira: {
    name: "Mira",
    role: "Plenary",
    roomTag: "Plenary",
    blurb:
      "Both rooms have committed. I'll present what we agreed on, where we split, and take questions.",
    footerWaiting: "Both rooms committed",
    palette: [
      { r: 161, g: 0, b: 255, a: 0.5 },
      { r: 255, g: 80, b: 160, a: 0.5 },
      { r: 5, g: 242, b: 219, a: 0.65 },
      { r: 93, g: 247, b: 229, a: 0.45 },
      { r: 255, g: 255, b: 255, a: 0.3 },
    ],
    isMira: true,
  },
};

// Wave definitions — frequency multiplier, phase offset, amplitude fraction,
// vertical offset fraction. Five overlapping strings with screen-blend bleed.
const WAVE_DEFS = [
  { f: 1.0, ph: 0.0, ampFrac: 1.0, yFrac: 0.0 },
  { f: 1.55, ph: 1.1, ampFrac: 0.75, yFrac: -0.08 },
  { f: 0.72, ph: 2.4, ampFrac: 0.85, yFrac: 0.08 },
  { f: 2.1, ph: 0.65, ampFrac: 0.55, yFrac: -0.15 },
  { f: 1.3, ph: 3.2, ampFrac: 0.65, yFrac: 0.15 },
];

export function AgentStage({
  persona,
  phase,
  statusLabel,
  hero,
  history,
  primary,
  secondary,
  onClose,
  amp,
  ampRef,
  roomTag,
}: AgentStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const smoothedAmpRef = useRef(0);
  const targetAmpRef = useRef(0);
  const personaRef = useRef<AgentPersona>(persona);
  const rafRef = useRef<number | null>(null);
  // Hold the external amp source in a ref so the draw loop (closed over the
  // initial render) always reads the latest one.
  const externalAmpRef = useRef<{ current: number } | undefined>(ampRef);
  useEffect(() => {
    externalAmpRef.current = ampRef;
  }, [ampRef]);

  // Push the latest target amp into a ref the rAF loop reads.
  useEffect(() => {
    targetAmpRef.current = amp;
  }, [amp]);

  useEffect(() => {
    personaRef.current = persona;
  }, [persona]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let W = 0;
    let H = 0;

    const resize = () => {
      const r = wrap.getBoundingClientRect();
      W = r.width;
      H = r.height;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    const t0 = performance.now();

    const draw = (now: number) => {
      const t = (now - t0) / 1000;

      // Smooth amplitude. Prefer the external live-amp ref (real audio
      // analyser) when present; fall back to the prop-driven target otherwise.
      const live = externalAmpRef.current;
      const target = live ? live.current : targetAmpRef.current;
      const speed = target > smoothedAmpRef.current ? 0.04 : 0.025;
      smoothedAmpRef.current += (target - smoothedAmpRef.current) * speed;
      const displayAmp = smoothedAmpRef.current;

      const speakEnv =
        displayAmp > 0.05
          ? displayAmp *
            (0.6 +
              0.22 * Math.sin(t * 8.3) +
              0.12 * Math.sin(t * 15.7 + 0.8) +
              0.06 * Math.sin(t * 23.1 + 1.4))
          : 0;
      const idleEnv = (1 - displayAmp) * (0.38 + 0.12 * Math.sin(t * 0.9));
      const totalEnv = speakEnv + idleEnv;

      ctx.clearRect(0, 0, W, H);

      // Clip to disc
      ctx.save();
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, W / 2 - 1, 0, Math.PI * 2);
      ctx.clip();

      const def = AGENTS[personaRef.current];
      const palette = def.palette;
      const isMira = def.isMira;

      // Ambient inner glow
      ctx.globalCompositeOperation = "source-over";
      if (isMira) {
        const gA = ctx.createRadialGradient(W * 0.34, H * 0.5, 0, W * 0.34, H * 0.5, W * 0.38);
        gA.addColorStop(0, "rgba(161,0,255,0.18)");
        gA.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = gA;
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
        ctx.fill();
        const gB = ctx.createRadialGradient(W * 0.66, H * 0.5, 0, W * 0.66, H * 0.5, W * 0.38);
        gB.addColorStop(0, "rgba(255,80,160,0.18)");
        gB.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = gB;
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
        ctx.fill();
        const gC = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.24);
        gC.addColorStop(0, "rgba(5,242,219,0.14)");
        gC.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = gC;
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const ambient = ctx.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H / 2, W * 0.48);
        const c0 = palette[0]!;
        ambient.addColorStop(0, `rgba(${c0.r},${c0.g},${c0.b},0.12)`);
        ambient.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = ambient;
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, W / 2, 0, Math.PI * 2);
        ctx.fill();
      }

      // Strings
      ctx.globalCompositeOperation = "screen";

      WAVE_DEFS.forEach((w, i) => {
        const col = palette[i % palette.length]!;
        const ampPx = H * 0.22 * w.ampFrac * totalEnv;
        const pad = W * 0.07;
        const xStart = pad;
        const xEnd = W - pad;
        const steps = 220;
        const step = (xEnd - xStart) / steps;
        const cy = H / 2 + w.yFrac * H * 0.28;

        ctx.beginPath();
        for (let s = 0; s <= steps; s++) {
          const x = xStart + s * step;
          const nx = s / steps;
          const edgeFade = Math.sin(nx * Math.PI);
          const y =
            cy +
            Math.sin(nx * Math.PI * 3.6 * w.f + t * (2.2 + w.f * 0.8) + w.ph) *
              ampPx *
              edgeFade;
          if (s === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }

        const alpha = col.a * (0.75 + 0.25 * displayAmp);
        ctx.strokeStyle = `rgba(${col.r},${col.g},${col.b},${alpha})`;
        ctx.lineWidth = 2.6 - i * 0.12;
        ctx.shadowColor = `rgba(${col.r},${col.g},${col.b},${Math.min(alpha * 0.9, 0.75)})`;
        ctx.shadowBlur = 16 + 14 * displayAmp;
        ctx.stroke();
        ctx.shadowBlur = 0;
      });

      // Centre bloom when speaking
      if (displayAmp > 0.1) {
        const bloom = ctx.createRadialGradient(
          W / 2,
          H / 2,
          0,
          W / 2,
          H / 2,
          W * 0.22 * displayAmp,
        );
        const peak = palette[2]!;
        bloom.addColorStop(0, `rgba(${peak.r},${peak.g},${peak.b},${0.22 * displayAmp})`);
        bloom.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = bloom;
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, W * 0.45, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalCompositeOperation = "source-over";
      ctx.restore();

      rafRef.current = requestAnimationFrame(draw);
    };
    rafRef.current = requestAnimationFrame(draw);

    return () => {
      ro.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const def = AGENTS[persona];
  const isLive = phase === "live";
  const footerLabel = isLive ? statusLabel : def.footerWaiting;

  return (
    <div className={`agent-stage agent-stage--${persona} agent-stage--phase-${phase}`}>
      <header className="agent-stage-header">
        <div className="agent-stage-header-lead">
<div className="agent-stage-brand">
            <span className="agent-stage-brand-name">Quorum</span>
            <span className="agent-stage-room-tag">{roomTag ?? def.roomTag}</span>
          </div>
        </div>
        <div className="agent-stage-header-right">
          <div className="agent-stage-phase">
            <div className="agent-stage-phase-label">Phase</div>
            <div className="agent-stage-phase-name">{def.role}</div>
          </div>
          <div className="agent-stage-vdiv" aria-hidden="true" />
          <div className="agent-stage-status">
            <span className="agent-stage-status-dot" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
          <button
            type="button"
            className="agent-stage-close"
            onClick={onClose}
            aria-label="Close agent stage"
            title="Close"
          >
            ×
          </button>
        </div>
      </header>

      <main className="agent-stage-main">
        <div className="agent-stage-disc-wrap" ref={wrapRef}>
          {def.isMira && (
            <div className="agent-stage-mira-rings" aria-hidden="true">
              <div className="agent-stage-mira-ring agent-stage-mira-ring--a" />
              <div className="agent-stage-mira-ring agent-stage-mira-ring--b" />
            </div>
          )}
          <canvas className="agent-stage-canvas" ref={canvasRef} />
        </div>

        <div className="agent-stage-name">{def.name}</div>
        <div className="agent-stage-role">{def.role}</div>

        {/* Hero slot. Live phase shows no text — the agent is speaking; no
            subtitles, no static blurb. Other phases fall back to the persona's
            intro blurb so the room knows who's about to speak. */}
        <div className="agent-stage-hero">
          {hero ?? (isLive ? null : <p className="agent-stage-blurb">{def.blurb}</p>)}
        </div>

        {(primary || secondary) && (
          <div className="agent-stage-cta-row">
            {primary && (
              <button
                type="button"
                className="agent-stage-cta-primary"
                onClick={primary.onClick}
                disabled={primary.disabled}
              >
                {primary.label}
              </button>
            )}
            {secondary && (
              <button
                type="button"
                className="agent-stage-cta-ghost"
                onClick={secondary.onClick}
                disabled={secondary.disabled}
              >
                {secondary.label}
              </button>
            )}
          </div>
        )}

        {history && <div className="agent-stage-history">{history}</div>}
      </main>

      <footer className="agent-stage-footer">
        <div className="agent-stage-footer-left">
          <span
            className={`agent-stage-footer-dot${isLive ? " agent-stage-footer-dot--pulse" : ""}`}
            aria-hidden="true"
          />
          <span className="agent-stage-footer-label">{footerLabel}</span>
        </div>
      </footer>
    </div>
  );
}
