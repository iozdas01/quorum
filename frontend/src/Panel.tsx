import type { ReactNode } from "react";

export interface PanelItem {
  id: string;
  primary: string;
  secondary?: string;
  badge?: string;
}

interface PanelProps {
  title: string;
  items: PanelItem[];
  emptyLabel: string;
  children?: ReactNode;
}

export function Panel({ title, items, emptyLabel }: PanelProps) {
  return (
    <div className="panel">
      <h3 className="panel-title">{title}</h3>
      {items.length === 0 ? (
        <p className="panel-empty">{emptyLabel}</p>
      ) : (
        <ul className="panel-list">
          {items.map((item) => (
            <li key={item.id} className="panel-item">
              <div className="panel-item-row">
                <span className="panel-item-primary">{item.primary}</span>
                {item.badge && (
                  <span className={`panel-badge panel-badge--${item.badge}`}>
                    {item.badge}
                  </span>
                )}
              </div>
              {item.secondary && (
                <span className="panel-item-secondary">{item.secondary}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
