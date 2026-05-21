import { useState, useEffect } from "react";

interface RoomViewProps {
  sessionId: string;
}

function prettifyBreakoutId(id: string): string {
  return id
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function RoomView({ sessionId }: RoomViewProps) {
  const [breakoutId, setBreakoutId] = useState<string | null>(null);

  useEffect(() => {
    fetch(`/api/session/${sessionId}`)
      .then((r) => r.json())
      .then((s: { breakout_id?: string }) => {
        if (s.breakout_id) setBreakoutId(s.breakout_id);
      })
      .catch(() => undefined);
  }, [sessionId]);

  return (
    <div className="room-view room-view--placeholder">
      <div className="room-placeholder">
        <p className="room-placeholder-title">
          {breakoutId ? prettifyBreakoutId(breakoutId) : "Executive Reflection Layer"}
        </p>
        <p className="room-placeholder-subtitle">Discussion in progress</p>
      </div>
    </div>
  );
}
