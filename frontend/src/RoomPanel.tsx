import type { ReactNode } from "react";

export type RoomPanelChipKind = "new" | "due" | "default";

export interface RoomPanelChip {
  label: string;
  kind?: RoomPanelChipKind;
}

export interface RoomPanelItem {
  id: string;
  headline: string;
  detail?: ReactNode;
  chips?: RoomPanelChip[];
  isNew?: boolean;
}

interface RoomPanelProps {
  num: string;
  label: string;
  subtitle: string;
  items: RoomPanelItem[];
  visibleCount: number;
  emptyLabel: string;
  onItemClick: (item: RoomPanelItem) => void;
  onShowAll: () => void;
}

function chipClass(kind?: RoomPanelChipKind): string {
  if (kind === "new") return "room-panel-chip room-panel-chip--new";
  if (kind === "due") return "room-panel-chip room-panel-chip--due";
  return "room-panel-chip";
}

export function RoomPanel({
  num,
  label,
  subtitle,
  items,
  visibleCount,
  emptyLabel,
  onItemClick,
  onShowAll,
}: RoomPanelProps) {
  const visible = items.slice(0, visibleCount);
  const remaining = items.length - visible.length;

  return (
    <section className="room-panel" aria-label={label}>
      <div className="room-panel-num" aria-hidden="true">{num}</div>
      <header>
        <div className="room-panel-title">{label}</div>
        <div className="room-panel-sub">{subtitle}</div>
      </header>
      <div className="room-panel-divider" aria-hidden="true" />
      {items.length === 0 ? (
        <p className="room-panel-empty">{emptyLabel}</p>
      ) : (
        <ul className="room-panel-list">
          {visible.map((item) => (
            <li
              key={item.id}
              className={
                "room-panel-item" + (item.isNew ? " room-panel-item--new" : "")
              }
            >
              <button
                type="button"
                className="room-panel-item-button"
                onClick={() => onItemClick(item)}
              >
                <span className="room-panel-item-headline">{item.headline}</span>
                {item.chips && item.chips.length > 0 && (
                  <span className="room-panel-item-chips">
                    {item.chips.map((c, i) => (
                      <span key={i} className={chipClass(c.kind)}>{c.label}</span>
                    ))}
                  </span>
                )}
              </button>
            </li>
          ))}
          {remaining > 0 && (
            <li className="room-panel-more">
              <button
                type="button"
                className="room-panel-more-button"
                onClick={onShowAll}
              >
                + {remaining} more
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
