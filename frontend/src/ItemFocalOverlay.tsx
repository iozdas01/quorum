import { useEffect } from "react";
import type { ReactNode } from "react";

interface Props {
  kindLabel: string;
  title: string;
  detail: ReactNode;
  onClose: () => void;
}

export function ItemFocalOverlay({ kindLabel, title, detail, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="focal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${kindLabel}: ${title}`}
      onClick={onClose}
    >
      <div className="focal-overlay-card" onClick={(e) => e.stopPropagation()}>
        <div className="focal-overlay-kind">{kindLabel}</div>
        <h2 className="focal-overlay-title">{title}</h2>
        {detail !== null && detail !== undefined && (
          <div className="focal-overlay-detail">{detail}</div>
        )}
      </div>
      <div className="focal-overlay-dismiss">tap anywhere to close</div>
    </div>
  );
}
