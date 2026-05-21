import { useState, useEffect, useRef, useCallback } from "react";
import type {
  SessionState,
  Nudge,
  TranscriptChunk,
  Capabilities,
} from "./types";

const POLL_INTERVAL_MS = 2500;
const NUDGE_OFFSET_MS = 1250;

async function apiFetch<T>(
  url: string,
  options?: RequestInit
): Promise<T> {
  const res = await fetch(url, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText })) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export interface SessionActions {
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  flush: () => Promise<void>;
  end: () => Promise<void>;
  ingest: (chunk: TranscriptChunk) => Promise<void>;
  startMic: () => Promise<() => void>;
  streamDemo: (speed?: number) => Promise<{ lines: number }>;
  endDemo: () => Promise<void>;
}

// Browser-built-in fallbacks. Detected at module load — if the host browser
// supports them, the system can run end-to-end without OpenAI keys, useful
// for solo testing today (Jack delivers the OpenAI key for production-grade
// voices later).
type SpeechRecognitionConstructor = new () => {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  onresult: ((e: { resultIndex: number; results: { isFinal: boolean; 0: { transcript: string } }[] & { length: number } }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
const BROWSER_STT_CTOR: SpeechRecognitionConstructor | undefined =
  typeof window !== "undefined"
    ? ((window as unknown as { SpeechRecognition?: SpeechRecognitionConstructor; webkitSpeechRecognition?: SpeechRecognitionConstructor })
        .SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: SpeechRecognitionConstructor }).webkitSpeechRecognition)
    : undefined;
const BROWSER_STT_AVAILABLE = BROWSER_STT_CTOR !== undefined;

export interface UseSessionResult {
  state: SessionState | null;
  nudges: Nudge[];
  transcriptChunks: TranscriptChunk[];
  /**
   * Partial transcription from the browser SpeechRecognition API while the
   * speaker is still mid-sentence. NOT a committed chunk — the LLM does not
   * see this. Becomes a real chunk via /ingest when STT marks the result
   * isFinal (typically after ~1s of silence or punctuation).
   */
  livePartialTranscript: string;
  capabilities: Capabilities;
  loading: boolean;
  error: string | null;
  actions: SessionActions;
  dismissNudge: (id: string) => void;
}

export function useSession(sessionId: string): UseSessionResult {
  const [state, setState] = useState<SessionState | null>(null);
  const [nudges, setNudges] = useState<Nudge[]>([]);
  const [transcriptChunks, setTranscriptChunks] = useState<TranscriptChunk[]>([]);
  const [livePartialTranscript, setLivePartialTranscript] = useState("");
  // What the BACKEND reports (i.e. is OPENAI_API_KEY set there). Defaults
  // false until the probe lands. Used internally to route between the
  // Whisper path and the browser fallback.
  const [backendCapabilities, setBackendCapabilities] = useState<Capabilities>({ tts: false, whisper: false, realtime: false });
  // What the UI cares about: "is mic available at all" — true when
  // either the backend supports it OR the browser does.
  const capabilities: Capabilities = {
    tts: backendCapabilities.tts,
    whisper: backendCapabilities.whisper || BROWSER_STT_AVAILABLE,
    realtime: Boolean(backendCapabilities.realtime),
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Keep nudges stable across renders for action callbacks
  const nudgesRef = useRef<Nudge[]>([]);
  nudgesRef.current = nudges;

  // Polling state
  const stateTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const nudgeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const transcriptTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Active-time stopwatch for browser-STT chunk timestamps. Counts only while
  // the mic is actually on; freezes during mic-off windows; resumes from the
  // frozen value on the next mic-on. Keeps start_ms monotonic AND honest:
  // pausing the mic for 5 minutes does not jump the next chunk forward by 5
  // minutes. Without this, a chunk spoken right after a long pause displays
  // a timestamp anchored to first-ever mic-on, not to time actually recorded.
  //   activeAccumMs   — total active milliseconds at the last freeze
  //   activeSinceMs   — wall-clock Date.now() when the current mic-on started,
  //                     or null when the mic is off.
  const micActiveAccumMsRef = useRef<number>(0);
  const micActiveSinceMsRef = useRef<number | null>(null);

  const pollState = useCallback(async () => {
    try {
      const s = await apiFetch<SessionState>(`/api/session/${sessionId}`);
      setState(s);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  const pollNudges = useCallback(async () => {
    try {
      const incoming = await apiFetch<Nudge[]>(`/api/session/${sessionId}/nudges`);
      if (incoming.length > 0) {
        setNudges((prev) => [...prev, ...incoming]);
      }
    } catch {
      // nudge poll failure is non-fatal
    }
  }, [sessionId]);

  const pollTranscript = useCallback(async () => {
    try {
      const data = await apiFetch<{ chunks: TranscriptChunk[] }>(
        `/api/session/${sessionId}/transcript?limit=10`
      );
      setTranscriptChunks(data.chunks);
    } catch {
      // transcript tail is best-effort — silently ignore if endpoint not present
    }
  }, [sessionId]);

  useEffect(() => {
    // One-shot capability probe — backend reports tts/whisper based on whether
    // OPENAI_API_KEY is present at request time. Adding the key + restarting
    // backend flips features on without a rebuild.
    void apiFetch<Capabilities>("/api/capabilities")
      .then(setBackendCapabilities)
      .catch(() => {
        // Probe failure: stay with the conservative default (backend off).
      });

    void pollState();
    void pollTranscript();

    stateTimerRef.current = setInterval(() => { void pollState(); }, POLL_INTERVAL_MS);

    // Offset nudge poll to avoid simultaneous requests
    const nudgeDelay = setTimeout(() => {
      void pollNudges();
      nudgeTimerRef.current = setInterval(() => { void pollNudges(); }, POLL_INTERVAL_MS);
    }, NUDGE_OFFSET_MS);

    // Transcript poll offset further
    const transcriptDelay = setTimeout(() => {
      transcriptTimerRef.current = setInterval(() => { void pollTranscript(); }, POLL_INTERVAL_MS);
    }, NUDGE_OFFSET_MS * 2);

    return () => {
      if (stateTimerRef.current) clearInterval(stateTimerRef.current);
      if (nudgeTimerRef.current) clearInterval(nudgeTimerRef.current);
      if (transcriptTimerRef.current) clearInterval(transcriptTimerRef.current);
      clearTimeout(nudgeDelay);
      clearTimeout(transcriptDelay);
    };
  }, [sessionId, pollState, pollNudges, pollTranscript]);

  const dismissNudge = useCallback((id: string) => {
    setNudges((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const actions: SessionActions = {
    pause: () =>
      apiFetch<unknown>(`/api/session/${sessionId}/pause`, { method: "POST" }).then(() => undefined),

    resume: () =>
      apiFetch<unknown>(`/api/session/${sessionId}/resume`, { method: "POST" }).then(() => undefined),

    // Force a context-processor pass on the partial window. Fire-and-forget on
    // the server (returns 202). Used by Mic-off so the panels don't lag the
    // 60s window boundary.
    flush: () =>
      apiFetch<unknown>(`/api/session/${sessionId}/flush`, { method: "POST" }).then(() => undefined),

    end: async () => {
      // Stay on the facilitator view after end — the closing flow (Soren /
      // Astrid → Mira) lives in PlenaryPanel below the panels and only
      // reaches the user if we DON'T navigate away. The review website
      // (?mode=plenary-display) is opened from the PlenaryPanel CTA after
      // both rooms finalise their combined-3.
      await apiFetch<unknown>(`/api/session/${sessionId}/end`, { method: "POST" });
    },

    ingest: (chunk: TranscriptChunk) =>
      apiFetch<unknown>(`/api/session/${sessionId}/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(chunk),
      }).then(() => undefined),

    streamDemo: async (speed = 10): Promise<{ lines: number }> => {
      // Variant resolution lives entirely in the backend now: the session was
      // pinned to a demo_scenario at creation, and the demo-feed endpoint
      // resolves the transcript via the registry. Frontend just kicks it off.
      const res = await fetch(`/api/session/${sessionId}/demo-feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ speed }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `demo-feed ${res.status}`);
      }
      return (await res.json()) as { lines: number };
    },

    endDemo: async (): Promise<void> => {
      // Aborts the in-flight demo-feed loop on the server. The loop checks
      // its abort flag between lines, so the stream stops within at most one
      // line's delay. Idempotent — safe to call when no demo is running.
      await apiFetch<unknown>(`/api/session/${sessionId}/demo-stop`, {
        method: "POST",
      });
    },

    startMic: async (): Promise<() => void> => {
      // Browser SpeechRecognition is preferred when available — its
      // interimResults give word-by-word live display, where the backend
      // Whisper path can only deliver finalised chunks every ~3 seconds.
      // The OpenAI key is reserved for the closing-agent Realtime path.
      // Backend Whisper is the fallback for browsers without Web Speech API
      // (Safari, Firefox).
      if (BROWSER_STT_AVAILABLE && BROWSER_STT_CTOR) {
        const recognition = new BROWSER_STT_CTOR();
        recognition.continuous = true;
        // interimResults: true lets us SHOW the user what's being heard while
        // they're still speaking. The interim text never reaches the backend —
        // we only POST when isFinal flips, which is the LLM-ingest cutoff.
        recognition.interimResults = true;
        recognition.lang = "en-US";

        // Start (or resume) the active-time stopwatch on mic-on. The
        // accumulator holds time from prior mic-on windows; we add (Date.now()
        // - activeSince) to it whenever we need the current elapsed.
        if (micActiveSinceMsRef.current === null) {
          micActiveSinceMsRef.current = Date.now();
        }
        // Toggle-scoped run id keeps chunk IDs unique across mic toggles.
        // Without this, chunkIndex resets on every startMic and new chunks
        // collide with prior ids (chunk-browser-000…), which breaks React
        // list rendering via duplicate keys.
        const runId = Date.now().toString(36);
        let chunkIndex = 0;

        const activeElapsedMs = (): number => {
          const since = micActiveSinceMsRef.current;
          const live = since === null ? 0 : Date.now() - since;
          return micActiveAccumMsRef.current + live;
        };

        recognition.onresult = (event) => {
          let interimBuffer = "";
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i]!;
            const text = result[0].transcript.trim();
            if (!text) continue;
            if (result.isFinal) {
              const elapsed = activeElapsedMs();
              const chunk: TranscriptChunk = {
                id: `chunk-browser-${runId}-${chunkIndex.toString().padStart(3, "0")}`,
                session_id: sessionId,
                start_ms: Math.max(0, elapsed - 3000),
                end_ms: elapsed,
                text,
                source: "browser",
                created_at: new Date().toISOString(),
              };
              chunkIndex++;
              void actions.ingest(chunk);
            } else {
              // Accumulate interim text for live UI display
              interimBuffer = interimBuffer ? `${interimBuffer} ${text}` : text;
            }
          }
          // Replace the partial each tick — STT sends progressively-refined
          // transcripts for the same in-progress utterance.
          setLivePartialTranscript(interimBuffer);
          // When all results are final, clear the live partial.
          if (interimBuffer === "" && event.resultIndex < event.results.length) {
            setLivePartialTranscript("");
          }
        };

        recognition.onerror = (e) => {
          // eslint-disable-next-line no-console
          console.warn(`SpeechRecognition error: ${e.error}`);
        };

        recognition.onend = () => {
          // Auto-restart for continuous capture (Chrome stops every ~60s)
          try {
            recognition.start();
          } catch {
            // ignore — already stopped
          }
        };

        recognition.start();

        return () => {
          recognition.onend = null;
          recognition.stop();
          setLivePartialTranscript("");
          // Freeze the stopwatch: fold the just-finished mic-on window into
          // the accumulator so the next mic-on resumes from this exact mark.
          if (micActiveSinceMsRef.current !== null) {
            micActiveAccumMsRef.current += Date.now() - micActiveSinceMsRef.current;
            micActiveSinceMsRef.current = null;
          }
        };
      }

      // Path 1: Whisper via backend WebSocket (production / when OPENAI_API_KEY is set)
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        throw new Error(
          `Microphone permission denied: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // Connect to backend WS
      const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws/session/${sessionId}/mic`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        stream.getTracks().forEach((t) => t.stop());
        return () => undefined;
      }

      let recorder: MediaRecorder | null = null;

      ws.addEventListener("open", () => {
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "";

        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);

        recorder.addEventListener("dataavailable", (e) => {
          if (e.data.size > 0 && ws.readyState === WebSocket.OPEN) {
            e.data.arrayBuffer().then((buf) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(buf);
            }).catch(() => undefined);
          }
        });

        // Emit chunks every 1.5 seconds for low latency
        recorder.start(1500);
      });

      ws.addEventListener("error", () => {
        recorder?.stop();
        stream.getTracks().forEach((t) => t.stop());
      });

      ws.addEventListener("close", () => {
        recorder?.stop();
        stream.getTracks().forEach((t) => t.stop());
      });

      return () => {
        recorder?.stop();
        stream.getTracks().forEach((t) => t.stop());
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      };
    },
  };

  return { state, nudges, transcriptChunks, livePartialTranscript, capabilities, loading, error, actions, dismissNudge };
}
