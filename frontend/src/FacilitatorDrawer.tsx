import { useEffect } from "react";
import type { ReactNode } from "react";

interface Props {
  open: boolean;
  pendingNudge: boolean;
  onToggle: () => void;
  children: ReactNode;
}

export function FacilitatorDrawer({ open, pendingNudge, onToggle, children }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onToggle]);

  return (
    <>
      <button
        type="button"
        className={`facilitator-fab ${open ? "facilitator-fab--open" : ""} ${
          pendingNudge ? "facilitator-fab--alert" : ""
        }`}
        aria-label={open ? "Close facilitator drawer" : "Open facilitator drawer"}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="facilitator-fab-glyph" aria-hidden="true">
          {open ? "×" : "⊞"}
        </span>
        {pendingNudge && !open && (
          <span className="facilitator-fab-dot" aria-hidden="true" />
        )}
      </button>
      <aside
        className={`facilitator-drawer ${open ? "facilitator-drawer--open" : ""}`}
        aria-hidden={!open}
      >
        <div className="facilitator-drawer-inner">{children}</div>
      </aside>
    </>
  );
}
