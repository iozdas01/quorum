import type { TranscriptChunk } from "./types";

interface TranscriptStreamProps {
  chunks: TranscriptChunk[];
  // What the speaker is saying right now, before STT marks it final. Rendered
  // dimmed at the top of the list and never sent to the LLM — it's a UI hint,
  // not a committed chunk.
  livePartial?: string;
}

function formatMs(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function TranscriptStream({ chunks, livePartial }: TranscriptStreamProps) {
  // Newest first
  const sorted = [...chunks].sort((a, b) => b.start_ms - a.start_ms);
  const hasContent = livePartial || sorted.length > 0;

  return (
    <div className="transcript-stream">
      <h4 className="transcript-stream-heading">Transcript</h4>
      {!hasContent ? (
        <p className="transcript-empty">No transcript yet.</p>
      ) : (
        <ul className="transcript-list">
          {livePartial && (
            <li className="transcript-chunk transcript-chunk--live">
              <span className="transcript-time">live</span>
              <span className="transcript-text">{livePartial}</span>
            </li>
          )}
          {sorted.map((chunk) => (
            <li key={chunk.id} className="transcript-chunk">
              <span className="transcript-time">{formatMs(chunk.start_ms)}</span>
              <span className="transcript-text">{chunk.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
