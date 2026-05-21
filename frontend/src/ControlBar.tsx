import type { SessionState } from "./types";

interface ControlBarProps {
  state: SessionState;
  onPause: () => void;
  onResume: () => void;
  onEnd: () => void;
  disabled?: boolean;
}

export function ControlBar({
  state,
  onPause,
  onResume,
  onEnd,
  disabled,
}: ControlBarProps) {
  const isPaused = state.status === "paused";
  const isEnded = state.status === "ended";

  return (
    <aside className="control-bar">
      <div className="control-bar-section control-bar-actions">
        {isPaused ? (
          <button
            className="btn btn--secondary"
            onClick={onResume}
            disabled={disabled || isEnded}
          >
            Resume
          </button>
        ) : (
          <button
            className="btn btn--secondary"
            onClick={onPause}
            disabled={disabled || isEnded}
          >
            Pause
          </button>
        )}

        <button
          className="btn btn--danger"
          onClick={onEnd}
          disabled={disabled || isEnded}
        >
          End session
        </button>
      </div>
    </aside>
  );
}
