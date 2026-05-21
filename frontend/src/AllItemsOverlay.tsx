import { useEffect } from "react";
import type { RoomPanelItem } from "./RoomPanel";

interface Props {
  label: string;
  items: RoomPanelItem[];
  onItemClick: (item: RoomPanelItem) => void;
  onClose: () => void;
}

export function AllItemsOverlay({ label, items, onItemClick, onClose }: Props) {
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
      aria-label={`All ${label}`}
      onClick={onClose}
    >
      <div
        className="focal-overlay-card focal-overlay-card--list"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="focal-overlay-kind">{label}</div>
        <ul className="all-items-list">
          {items.map((item) => (
            <li key={item.id} className="all-items-item">
              <button
                type="button"
                className="all-items-item-button"
                onClick={() => onItemClick(item)}
              >
                {item.headline}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="focal-overlay-dismiss">tap anywhere to close</div>
    </div>
  );
}
