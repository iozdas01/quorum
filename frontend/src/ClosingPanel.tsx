import { useEffect, useRef, useState, useCallback } from "react";
import { AgentStage, type AgentPersona } from "./AgentStage";

// ---------------------------------------------------------------------------
// ClosingPanel — live conversation between the agent and the room.
// Backend mints an OpenAI Realtime ephemeral key carrying the closing brief
// (plus the pre-closing transcript as fallback reference) as session
// instructions. Browser opens a WebRTC peer connection directly to OpenAI;
// backend is not in the audio path. The live agent has no tools — every
// cited fact lives in the brief's external_evidence.
// ---------------------------------------------------------------------------

const REALTIME_URL_BASE = "https://api.openai.com/v1/realtime";

// Whisper-1 hallucinates short non-content phrases when fed silence, breath,
// or speaker-tail echo. These are the highest-confidence patterns to drop;
// real exec turns are longer and more substantive than this list.
const HALLUCINATION_PATTERNS: RegExp[] = [
  /^thanks?\s+(for\s+)?(watching|listening)[!.]*$/i,
  /^please\s+(subscribe|like|share)[!.]*$/i,
  /^subscribe[!.]*$/i,
  /^bye[!.]*$/i,
  /^you[.]?$/i,
  /^[.,!?…\s\-]+$/,  // pure punctuation/whitespace
];

function isHallucinatedRoomTurn(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return true;
  return HALLUCINATION_PATTERNS.some((p) => p.test(trimmed));
}

// Subtitle rendering — chunked by sentence so the screen never carries the
// agent's full turn at once. The visible line is whatever's been streamed
// since the last sentence terminator (.!?). When a sentence completes, the
// React key (subtitleKey below) advances and the next chunk crossfades in.
function rollingSubtitle(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  // Strip a trailing terminator so we use the sentence-end before it
  const stripped = trimmed.replace(/[.!?]+\s*$/, "");
  const lastTerm = Math.max(
    stripped.lastIndexOf("."),
    stripped.lastIndexOf("!"),
    stripped.lastIndexOf("?"),
  );
  let current = lastTerm < 0 ? trimmed : trimmed.slice(lastTerm + 1).trim();
  // Belt: a single sentence longer than 200 chars rolls a tail with ellipsis
  // so it can never blanket the screen on its own.
  if (current.length > 200) {
    const tail = current.slice(-200);
    const sp = tail.indexOf(" ");
    current = sp >= 0 ? "… " + tail.slice(sp + 1) : "… " + tail;
  }
  return current;
}

// Stable key per sentence — increments when a new terminator arrives, which
// re-mounts the subtitle <p> and replays the crossfade animation.
function subtitleKey(text: string): number {
  return (text.match(/[.!?]/g) || []).length;
}

type Phase = "idle" | "preparing" | "connecting" | "live" | "ending" | "ended" | "error";

interface AgentTurn {
  id: string;
  text: string;
  done: boolean;
}

interface UserTurn {
  id: string;
  text: string;
}

type TranscriptEntry =
  | { kind: "agent"; turn: AgentTurn }
  | { kind: "user"; turn: UserTurn };

interface ClosingPanelProps {
  sessionId: string;
  onClose: () => void;
  // partnerSessionId — the other room in the breakout pair.
  // - In "room" mode: this is the partner room's session id (Soren in A
  //   negotiates against B's final_output and vice versa). Required.
  // - In "plenary" mode: the second of the two sessions whose combined_3.json
  //   files are categorised into plenary_input.json. Required.
  partnerSessionId: string;
  // mode picks the agent + endpoint set:
  // - "room": per-room negotiator (Soren or Astrid), tool calls for
  //   propose_combined_3 and finalize_combined_3.
  // - "plenary": Mira the presenter, no tools, reads plenary_input.json.
  mode: "room" | "plenary";
  // persona — only used in "room" mode. Picks Soren (position-A room, voice
  // cedar) or Astrid (position-B room, voice coral). In "plenary" mode,
  // persona is always "mira" — supplied implicitly by mode.
  persona?: "soren" | "astrid";
  // Pre-minted Realtime session, handed down from PlenaryPanel when it pre-fired
  // /closing/{room,plenary}/start the moment the gate opened. Lets the
  // click-to-talk path skip the ~1-3s mint round-trip. If null/stale, we mint
  // fresh exactly as before — so this is a strict zero-risk shortcut.
  preMintedSession?: StartResponse | null;
}

interface StartResponse {
  ephemeral_key: string;
  expires_at: number;
  model: string;
  voice: string;
}

export function ClosingPanel({ sessionId, onClose, partnerSessionId, mode, persona, preMintedSession }: ClosingPanelProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [agentSpeaking, setAgentSpeaking] = useState(false);
  // Facilitator-controlled mic gate. When true, the room mic is muted at the
  // track level so the agent doesn't pick up cross-talk and (a) interrupt
  // itself mid-thought or (b) get derailed by ambient room conversation.
  // Independent of agentSpeaking — mute happens if either is true.
  const [paused, setPaused] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  // Live amplitude of the agent's remote audio stream (0..1). Updated every
  // frame from the AnalyserNode tick below; read every frame by AgentStage's
  // draw loop. Refs both sides → no React re-renders, perfect lip-sync.
  const liveAmpRef = useRef(0);
  // Response gate. With turn_detection.create_response=false on the backend,
  // every response.create comes from this component — but we must not fire
  // one while a response is already in flight (OpenAI returns
  // "already an active response" and the agent goes silent). responseActive
  // tracks in-flight state; pendingTrigger queues a deferred fire.
  const responseActiveRef = useRef(false);
  const pendingTriggerRef = useRef(false);
  // Watchdog: response.create is fired optimistically (we flip the gate true
  // before the server confirms). If the server errors out before
  // response.created arrives, the gate would stay stuck forever and the
  // agent would go silent for the rest of the session. Timer fires if no
  // response.created lands within the window, resets the gate.
  const watchdogTimerRef = useRef<number | null>(null);
  // Tracks whether the current response produced any audible audio output.
  // GPT-4o Realtime can return responses that are tool-call-only or text-only
  // — `response.created` fires (UI flips to "Speaking") but no audio plays.
  // Without this, the mic stays muted for the post-response hold-off and the
  // room thinks the agent ignored them. We use this on `response.done` to
  // decide whether to keep the 900ms tail mute (audio was real, may still be
  // playing) or unmute immediately (response was silent, mic free now).
  const responseAudioSeenRef = useRef(false);
  const [elapsed, setElapsed] = useState(0);

  // ---------------------------------------------------------------------------
  // postUtterance — fire-and-forget write of a single agent or room turn to
  // the backend, which appends to closing_dialogue.jsonl.
  // ---------------------------------------------------------------------------
  const postUtterance = useCallback(
    (kind: "agent" | "room", turnId: string, text: string) => {
      if (!text.trim()) return;
      void fetch(`/api/session/${sessionId}/closing/utterance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind,
          turn_id: turnId,
          text,
          timestamp: new Date().toISOString(),
        }),
      }).catch(() => undefined);
    },
    [sessionId]
  );

  // ---------------------------------------------------------------------------
  // Start the closing — generate brief + ephemeral key, then WebRTC to OpenAI
  // ---------------------------------------------------------------------------
  const startClosing = useCallback(async () => {
    setPhase("preparing");
    setErrorMsg(null);
    setTranscript([]);

    try {
      // Use the pre-minted session if PlenaryPanel handed one down and it's
      // still fresh (>10s of TTL left). Otherwise mint fresh exactly as before.
      // Both branches converge on `startData` of the same shape.
      let startData: StartResponse;
      const preMintFresh =
        preMintedSession && preMintedSession.expires_at * 1000 - Date.now() > 10_000;
      if (preMintFresh && preMintedSession) {
        startData = preMintedSession;
      } else {
        // Mode picks the start endpoint and request body shape.
        // - room: /closing/room/start { session_id, persona, partner_session_id }
        // - plenary: /closing/plenary/start { session_a_id, session_b_id }
        const startUrl = mode === "room" ? `/api/closing/room/start` : `/api/closing/plenary/start`;
        const startBody = mode === "room"
          ? { session_id: sessionId, persona, partner_session_id: partnerSessionId }
          : { session_a_id: sessionId, session_b_id: partnerSessionId };
        const startRes = await fetch(startUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(startBody),
        });
        if (!startRes.ok) {
          const body = (await startRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `closing/start ${startRes.status}`);
        }
        startData = (await startRes.json()) as StartResponse;
      }

      setPhase("connecting");

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      micStreamRef.current = stream;

      const pc = new RTCPeerConnection();
      pcRef.current = pc;

      const audioEl = document.createElement("audio");
      audioEl.autoplay = true;
      audioElRef.current = audioEl;
      pc.ontrack = (e) => {
        const stream = e.streams[0];
        if (!stream) return;
        audioEl.srcObject = stream;

        // Wire a Web Audio AnalyserNode to the remote stream so the orb can
        // breathe with the agent's actual amplitude rather than a guessed
        // animation. The audio element keeps playing through default output;
        // the analyser just observes a tap.
        try {
          const AudioCtxCtor =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioCtxCtor) return;
          const ctx = new AudioCtxCtor();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.7;
          source.connect(analyser);
          analyserRef.current = analyser;

          const buf = new Uint8Array(analyser.frequencyBinCount);
          const tick = () => {
            analyser.getByteFrequencyData(buf);
            // Weight low-mid frequencies more — voice energy lives there.
            let sum = 0;
            const usable = Math.min(buf.length, 48);
            for (let i = 0; i < usable; i++) sum += buf[i] ?? 0;
            const avg = sum / usable / 255;
            // Soft compress + clamp so big spikes don't snap the strings
            const amp = Math.min(1, Math.pow(avg, 0.7) * 1.4);
            liveAmpRef.current = amp;
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        } catch {
          // Web Audio not available — fall back to CSS-only animation
        }
      };

      stream.getAudioTracks().forEach((t) => pc.addTrack(t, stream));

      const dc = pc.createDataChannel("oai-events");
      dcRef.current = dc;

      // ---------------------------------------------------------------------
      // Watchdog helpers — close the optimistic-flag-stuck failure mode where
      // response.create lands in a void (server error before response.created)
      // and leaves the gate true forever. Arm after every response.create
      // send; clear on response.created or response.done.
      // ---------------------------------------------------------------------
      const clearWatchdog = () => {
        if (watchdogTimerRef.current !== null) {
          window.clearTimeout(watchdogTimerRef.current);
          watchdogTimerRef.current = null;
        }
      };
      const armWatchdog = () => {
        clearWatchdog();
        watchdogTimerRef.current = window.setTimeout(() => {
          watchdogTimerRef.current = null;
          // No response.created arrived — server never started this response.
          // Reset the gate so the next user turn can fire, and surface a soft
          // error so the facilitator can hit Stop if it persists.
          if (responseActiveRef.current) {
            responseActiveRef.current = false;
            setAgentSpeaking(false);
            setErrorMsg("Realtime response timed out — recovered.");
            if (pendingTriggerRef.current) {
              pendingTriggerRef.current = false;
              responseActiveRef.current = true;
              try {
                dcRef.current?.send(JSON.stringify({ type: "response.create" }));
                armWatchdog();
              } catch {
                responseActiveRef.current = false;
              }
            }
          }
        }, 5000);
      };

      dc.onmessage = (e) => {
        let evt: { type?: string; [k: string]: unknown };
        try {
          evt = JSON.parse(e.data as string) as typeof evt;
        } catch {
          return;
        }
        const type = evt.type;
        if (!type) return;

        if (type === "response.audio_transcript.delta") {
          // First sign of actual audio output for this response — mark it so
          // response.done knows to preserve the 900ms tail mute.
          responseAudioSeenRef.current = true;
          const delta = (evt["delta"] as string) ?? "";
          const itemId = (evt["item_id"] as string) ?? "agent";
          setTranscript((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.kind === "agent" && last.turn.id === itemId && !last.turn.done) {
              const updatedTurn = { ...last.turn, text: last.turn.text + delta };
              return [...prev.slice(0, -1), { kind: "agent", turn: updatedTurn }];
            }
            return [...prev, { kind: "agent", turn: { id: itemId, text: delta, done: false } }];
          });
        } else if (type === "response.audio_transcript.done") {
          const itemId = (evt["item_id"] as string) ?? "agent";
          // Use the authoritative full text from the event, not state — and
          // post OUTSIDE the setter. React 18 StrictMode invokes state updaters
          // twice in dev to surface impure-updater bugs; a side effect inside
          // the updater would fire twice and double-write the dialogue log.
          const fullText = (evt["transcript"] as string) ?? "";
          if (fullText.trim()) {
            postUtterance("agent", itemId, fullText);
          }
          setTranscript((prev) =>
            prev.map((e) =>
              e.kind === "agent" && e.turn.id === itemId
                ? { kind: "agent", turn: { ...e.turn, text: fullText || e.turn.text, done: true } }
                : e
            )
          );
        } else if (type === "response.created") {
          responseActiveRef.current = true;
          responseAudioSeenRef.current = false;
          clearWatchdog();
          // Mute the mic AT response.created — earlier than first transcript
          // delta. The audio_transcript event lags actual audio output, and
          // any window where the agent's voice plays while mic is hot lets
          // it round-trip back as a phantom "user" turn. Clear the input
          // buffer at the same moment to purge any noise picked up just
          // before the agent started.
          setAgentSpeaking(true);
          try {
            dcRef.current?.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
          } catch {
            // ignore — channel may be closing
          }
        } else if (type === "response.done") {
          responseActiveRef.current = false;
          clearWatchdog();
          // Belt: clear any audio VAD already buffered during the agent's
          // turn so it doesn't transcribe as a phantom user line.
          try {
            dcRef.current?.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
          } catch {
            // ignore — channel may be closing
          }
          // Fire any deferred response that was queued while we were busy.
          // When pending fires, keep agentSpeaking=true — the agent is about
          // to talk again immediately; dropping the mute would expose the
          // mic during the response.create → response.created gap.
          if (pendingTriggerRef.current) {
            pendingTriggerRef.current = false;
            responseActiveRef.current = true;
            try {
              dcRef.current?.send(JSON.stringify({ type: "response.create" }));
              armWatchdog();
            } catch {
              responseActiveRef.current = false;
              setTimeout(() => setAgentSpeaking(false), 900);
            }
          } else if (!responseAudioSeenRef.current) {
            // Silent response — tool-call-only or text-only output. No audio
            // ever played, so the 900ms speaker-tail hold is pointless. Unmute
            // immediately so the room can re-engage instead of staring at a
            // "Speaking" badge that never produced sound.
            console.warn("[ClosingPanel] silent response (no audio) — unmuting mic immediately");
            setAgentSpeaking(false);
          } else {
            // Hold mic gate ~900ms after the response is done — gives the
            // speaker hardware time to fully release before AEC has to
            // handle the mic input again.
            setTimeout(() => setAgentSpeaking(false), 900);
          }
        } else if (type === "conversation.item.input_audio_transcription.completed") {
          const text = ((evt["transcript"] as string) ?? "").trim();
          const itemId = (evt["item_id"] as string) ?? `user-${Date.now()}`;
          if (!text || isHallucinatedRoomTurn(text)) {
            // Drop and clear the input buffer so the next turn starts clean.
            try {
              dcRef.current?.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
            } catch {
              // ignore
            }
            return;
          }
          setTranscript((prev) => [...prev, { kind: "user", turn: { id: itemId, text } }]);
          postUtterance("room", itemId, text);
          // Gate response triggering. If a response is already in flight
          // (the agent is mid-turn), queue this one for response.done.
          if (responseActiveRef.current) {
            pendingTriggerRef.current = true;
          } else {
            responseActiveRef.current = true;
            // Proactive mute: the agent is about to speak. Don't wait for
            // response.created — that's ~200ms later, and any sound captured
            // in that window comes back as a phantom user turn.
            setAgentSpeaking(true);
            try {
              dcRef.current?.send(JSON.stringify({ type: "response.create" }));
              armWatchdog();
            } catch {
              responseActiveRef.current = false;
              setAgentSpeaking(false);
            }
          }
        } else if (type === "response.function_call_arguments.done") {
          // Tool call from the realtime agent. Only fires in "room" mode —
          // Mira (plenary) has no tools.
          const name = (evt["name"] as string) ?? "";
          const argsRaw = (evt["arguments"] as string) ?? "{}";
          const callId = (evt["call_id"] as string) ?? "";
          if (name === "propose_combined_3") {
            try {
              const parsed = JSON.parse(argsRaw) as { items?: unknown };
              void fetch(`/api/closing/room/propose`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ session_id: sessionId, items: parsed.items }),
              })
                .then((r) => r.json().catch(() => ({})))
                .then((body) => {
                  // Acknowledge to the agent so it can continue the turn.
                  try {
                    dcRef.current?.send(
                      JSON.stringify({
                        type: "conversation.item.create",
                        item: {
                          type: "function_call_output",
                          call_id: callId,
                          output: JSON.stringify(body),
                        },
                      })
                    );
                  } catch {
                    /* ignore */
                  }
                })
                .catch(() => undefined);
            } catch {
              setErrorMsg("propose_combined_3: invalid arguments");
            }
          } else if (name === "finalize_combined_3") {
            void fetch(`/api/closing/room/finalize`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ session_id: sessionId }),
            })
              .then((r) => r.json().catch(() => ({})))
              .then((body) => {
                try {
                  dcRef.current?.send(
                    JSON.stringify({
                      type: "conversation.item.create",
                      item: {
                        type: "function_call_output",
                        call_id: callId,
                        output: JSON.stringify(body),
                      },
                    })
                  );
                } catch {
                  /* ignore */
                }
              })
              .catch(() => undefined);
          }
        } else if (type === "error") {
          const message = ((evt["error"] as { message?: string } | undefined)?.message) ?? "Realtime error";
          setErrorMsg(message);
          // If the error landed mid-response (or before response.created
          // arrived), the gate would stay stuck true and every subsequent
          // user turn would queue forever. Reset and fire the queue.
          if (responseActiveRef.current) {
            responseActiveRef.current = false;
            clearWatchdog();
            setAgentSpeaking(false);
            if (pendingTriggerRef.current) {
              pendingTriggerRef.current = false;
              responseActiveRef.current = true;
              try {
                dcRef.current?.send(JSON.stringify({ type: "response.create" }));
                armWatchdog();
              } catch {
                responseActiveRef.current = false;
              }
            }
          }
        }
      };

      const dcReady = new Promise<void>((resolve) => {
        dc.onopen = () => resolve();
      });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const sdpRes = await fetch(`${REALTIME_URL_BASE}?model=${encodeURIComponent(startData.model)}`, {
        method: "POST",
        body: offer.sdp,
        headers: {
          Authorization: `Bearer ${startData.ephemeral_key}`,
          "Content-Type": "application/sdp",
        },
      });

      if (!sdpRes.ok) {
        const body = await sdpRes.text();
        throw new Error(`Realtime SDP exchange ${sdpRes.status}: ${body.slice(0, 200)}`);
      }

      const answerSdp = await sdpRes.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

      await dcReady;

      startedAtRef.current = Date.now();
      setPhase("live");

      // Kick off the agent's opening (intro + summary) the moment the
      // channel is ready. Manual fire because turn_detection.create_response
      // is false; we own every response.create from here on.
      responseActiveRef.current = true;
      // Proactive mute — mic stays off from the instant we ask for the
      // opener, so no room noise leaks into the start of the agent's turn.
      setAgentSpeaking(true);
      try {
        dc.send(JSON.stringify({ type: "response.create" }));
        armWatchdog();
      } catch {
        responseActiveRef.current = false;
        setAgentSpeaking(false);
        // If the channel closed between dcReady and here, the error path
        // below will surface it via the next event.
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setPhase("error");
      cleanup();
    }
  }, [sessionId, postUtterance, mode, persona, partnerSessionId]);

  // ---------------------------------------------------------------------------
  // Cleanup — close everything
  // ---------------------------------------------------------------------------
  const cleanup = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (watchdogTimerRef.current !== null) {
      window.clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
    responseActiveRef.current = false;
    pendingTriggerRef.current = false;
    try {
      analyserRef.current?.disconnect();
    } catch {
      // ignore
    }
    try {
      void audioCtxRef.current?.close();
    } catch {
      // ignore
    }
    try {
      dcRef.current?.close();
    } catch {
      // ignore
    }
    try {
      pcRef.current?.getSenders().forEach((s) => s.track?.stop());
      pcRef.current?.close();
    } catch {
      // ignore
    }
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    if (audioElRef.current) {
      audioElRef.current.srcObject = null;
    }
    analyserRef.current = null;
    audioCtxRef.current = null;
    dcRef.current = null;
    pcRef.current = null;
    micStreamRef.current = null;
    audioElRef.current = null;
    startedAtRef.current = null;
    liveAmpRef.current = 0;
    setAgentSpeaking(false);
  }, []);

  // ---------------------------------------------------------------------------
  // Stop closing — manual stop button
  // ---------------------------------------------------------------------------
  // In "room" mode this is the facilitator saying "Soren/Astrid is done." We
  // must guarantee combined_3.json lands on disk before unmount — otherwise
  // PlenaryPanel's Mira gate stays closed forever and the facilitator is stuck.
  // Order:
  //   1. POST /closing/room/finalize — commits the last propose payload the
  //      agent sent. 200 on first call, 409 if already finalized (treat as ok).
  //   2. If finalize 409s with "no propose payload" (agent never fired the tool),
  //      fall back to POST /closing/room/skip — server runs the deterministic
  //      auto-synth from final_outputs.
  //   3. Cleanup the WebRTC peer, flip phase to "ended".
  // Plenary mode skips all this — Mira has no tools, no artefact to commit.
  const stopClosing = useCallback(async () => {
    if (mode !== "room") {
      cleanup();
      setPhase("ended");
      return;
    }

    setPhase("ending");
    setErrorMsg(null);

    const isOk = (status: number, body: { error?: string }): boolean => {
      if (status === 200) return true;
      // Already finalized — fine, combined_3.json exists.
      if (status === 409 && body.error?.toLowerCase().includes("already finalized")) return true;
      // Already exists from a prior run — also fine.
      if (status === 409 && body.error?.toLowerCase().includes("already exists")) return true;
      return false;
    };

    try {
      // Try the agent-driven finalize first. Picks up the last propose payload.
      const finalizeRes = await fetch(`/api/closing/room/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const finalizeBody = await finalizeRes.json().catch(() => ({})) as { error?: string };

      if (!isOk(finalizeRes.status, finalizeBody)) {
        // Most likely "no propose payload received" — agent never called the
        // tool. Fall back to deterministic auto-synth.
        const room: "A" | "B" = persona === "astrid" ? "B" : "A";
        const skipRes = await fetch(`/api/closing/room/skip`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session_id: sessionId,
            partner_session_id: partnerSessionId,
            room,
          }),
        });
        const skipBody = await skipRes.json().catch(() => ({})) as { error?: string };
        if (!isOk(skipRes.status, skipBody)) {
          throw new Error(skipBody.error ?? `auto-synth failed (HTTP ${skipRes.status})`);
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      // Don't return — still flip to ended + cleanup so the facilitator isn't
      // trapped. PlenaryPanel will keep showing "waiting for other room" and
      // surface the missing combined_3.json on next refresh.
    }

    cleanup();
    setPhase("ended");
  }, [cleanup, mode, sessionId, partnerSessionId, persona]);

  // ---------------------------------------------------------------------------
  // Elapsed time tick
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (phase !== "live") return;
    const id = setInterval(() => {
      if (startedAtRef.current) {
        setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
      }
    }, 250);
    return () => clearInterval(id);
  }, [phase]);

  // Mute the mic while the agent is speaking OR the facilitator has paused.
  // Browser AEC handles most self-feedback, but laptop speakers + laptop mic
  // still leak enough audio for OpenAI's server VAD + Whisper to transcribe
  // the agent's own voice as if the room said it. Gating the track at the
  // source cuts the loop. The agents are designed to speak uninterrupted —
  // barge-in is not supported. The facilitator pause toggle adds a manual
  // gate on top, for noisy rooms / private chatter while the agent waits.
  useEffect(() => {
    const stream = micStreamRef.current;
    if (!stream) return;
    stream.getAudioTracks().forEach((t) => {
      t.enabled = !agentSpeaking && !paused;
    });
  }, [agentSpeaking, paused]);

  // VAD config — must match the backend's body in
  // backend/src/realtime.ts createRoomNegotiatorRealtimeSession / Mira
  // counterpart. Used to restore turn detection on resume after pause sets
  // it to null. If you tune VAD on the backend, mirror it here.
  const VAD_CONFIG = {
    type: "server_vad",
    threshold: 0.85,
    prefix_padding_ms: 300,
    silence_duration_ms: 1400,
    create_response: false,
  };

  // Toggle the facilitator pause. Three things happen on pause:
  //   1. session.update turn_detection: null — server stops auto-triggering
  //      responses even if stray audio leaks through.
  //   2. input_audio_buffer.clear — any captured-but-uncommitted audio is
  //      dropped.
  //   3. (mic mute is handled by the useEffect that watches `paused`.)
  // Three things on resume:
  //   1. session.update turn_detection: VAD_CONFIG — server VAD back on.
  //   2. input_audio_buffer.clear — fresh start, no half-utterances.
  //   3. conversation.item.create with role:system — grounds the agent that
  //      time passed and the next audio is a fresh address, not continuation.
  //   (mic re-enable handled by the same useEffect.)
  // Neither side fires response.create — the agent stays silent until the
  // room speaks, then normal VAD-driven response.create kicks in.
  const togglePause = useCallback(() => {
    setPaused((prev) => {
      const next = !prev;
      const dc = dcRef.current;
      const send = (msg: object) => {
        try { dc?.send(JSON.stringify(msg)); } catch { /* channel closing */ }
      };

      if (!prev && next) {
        // Pausing.
        send({ type: "session.update", session: { turn_detection: null } });
        send({ type: "input_audio_buffer.clear" });
      } else {
        // Resuming.
        send({ type: "session.update", session: { turn_detection: VAD_CONFIG } });
        send({ type: "input_audio_buffer.clear" });
        send({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "system",
            content: [
              {
                type: "input_text",
                text: "The room was discussing privately. You may now continue when they address you.",
              },
            ],
          },
        });
      }
      return next;
    });
  }, []);

  // Cleanup on unmount
  useEffect(() => () => cleanup(), [cleanup]);

  const fmt = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  };

  const agentName =
    mode === "plenary" ? "Mira" : persona === "astrid" ? "Astrid" : "Soren";
  const closingLabel = mode === "plenary" ? "plenary closing" : "room closing";

  const statusLabel =
    phase === "idle"
      ? "Ready"
      : phase === "preparing"
      ? `Preparing ${closingLabel}…`
      : phase === "connecting"
      ? "Connecting…"
      : phase === "live"
      ? agentSpeaking
        ? "Speaking"
        : paused
        ? "Mic paused"
        : "Listening"
      : phase === "ending"
      ? "Finalising combined-3…"
      : phase === "ended"
      ? "Ended"
      : "Error";

  const stagePersona: AgentPersona =
    mode === "plenary" ? "mira" : persona === "astrid" ? "astrid" : "soren";

  // Hero slot — NO live subtitles. The room hears the agent's voice; piping
  // the rolling transcript on screen reads as system chatter and clutters the
  // takeover. Only phase-level status copy here (preparing / connecting /
  // error). When live, the AgentStage's default persona blurb stays visible.
  const hero =
    phase === "preparing" || phase === "connecting" || phase === "ending" ? (
      <p className="agent-stage-blurb">{statusLabel}</p>
    ) : phase === "error" ? (
      <p className="agent-stage-error">{errorMsg ?? "Something went wrong."}</p>
    ) : undefined;

  // Primary CTA — phase-driven.
  // Room mode after end: "Return to plenary" routes back to PlenaryPanel where
  // the Mira gate lives. Plenary mode keeps "Restart" — there's nowhere else
  // to go from here.
  const endedRoomLabel = mode === "room" ? "Return to plenary" : "Restart closing";
  const endedRoomAction = mode === "room"
    ? onClose
    : () => { void startClosing(); };

  const primary =
    phase === "idle" || phase === "error"
      ? {
          label: `Begin ${closingLabel}`,
          onClick: () => { void startClosing(); },
        }
      : phase === "ended"
      ? { label: endedRoomLabel, onClick: endedRoomAction }
      : phase === "preparing" || phase === "connecting"
      ? { label: statusLabel, onClick: () => undefined, disabled: true }
      : phase === "ending"
      ? { label: statusLabel, onClick: () => undefined, disabled: true }
      : phase === "live"
      ? {
          label: mode === "room" ? "End closing remarks" : `Stop ${closingLabel}`,
          onClick: () => { void stopClosing(); },
        }
      : undefined;

  // Pause/Resume — only live. Lets the facilitator mute the mic while the
  // room talks among themselves, then re-arm before addressing the agent.
  const secondary =
    phase === "live"
      ? {
          label: paused ? "Resume listening" : "Pause listening",
          onClick: togglePause,
        }
      : undefined;

  // The room sees its own session ID as the header tag. Mira is "Plenary".
  const roomTag = mode === "plenary" ? "Plenary" : sessionId;

  return (
    <AgentStage
      persona={stagePersona}
      phase={phase}
      statusLabel={phase === "live" ? `${statusLabel} · ${fmt(elapsed)}` : statusLabel}
      hero={hero}
      primary={primary}
      secondary={secondary}
      onClose={onClose}
      amp={phase === "live" && agentSpeaking ? 1 : 0}
      ampRef={liveAmpRef}
      roomTag={roomTag}
    />
  );
}
