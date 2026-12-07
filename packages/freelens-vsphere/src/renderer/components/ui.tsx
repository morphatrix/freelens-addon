import styles from "./ui.module.scss";

import type { ReactNode } from "react";

/** Wraps a subtree whose native buttons, inputs, selects and tables take the kit's look. */
export function UiScope({ children }: { children: ReactNode }) {
  return <div className={styles.scope}>{children}</div>;
}

export interface InfoItem {
  label: string;
  value: ReactNode;
  /** Text shown on hover when the value is cut. */
  title?: string;
  /** Spans both columns. */
  wide?: boolean;
}

/** Two-column compact grid of label and value cells. */
export function InfoGrid({ items }: { items: InfoItem[] }) {
  return (
    <div className={styles.infoGrid}>
      {items.map((i) => (
        <div key={i.label} className={styles.infoCell} style={i.wide ? { gridColumn: "1 / -1" } : undefined}>
          <div className={styles.infoLabel}>{i.label}</div>
          <div className={styles.infoValue} title={i.title ?? (typeof i.value === "string" ? i.value : undefined)}>
            {i.value}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Colored dot and label; the color is any CSS color, the host's variables included. */
export function StatusPill({ label, color }: { label: string; color?: string }) {
  return (
    <span className={styles.pill} title={label}>
      <span className={styles.dot} style={color ? { background: color } : undefined} />
      <span className={styles.pillLabel}>{label}</span>
    </span>
  );
}

const WARN_AT = 75;
const CRIT_AT = 90;

/** Percent of used over total, or null when either is unknown or the total is not positive. */
export function gaugePercent(used: number | undefined, total: number | undefined): number | null {
  if (used === undefined || total === undefined || !(total > 0) || !Number.isFinite(used)) return null;
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

/** Thin usage bar with its percent; renders nothing when the usage is not known. */
export function Gauge({ used, total, label }: { used?: number; total?: number; label?: string }) {
  const pct = gaugePercent(used, total);
  if (pct === null) return null;
  const fill = pct >= CRIT_AT ? styles.gaugeCrit : pct >= WARN_AT ? styles.gaugeWarn : "";
  return (
    <div className={styles.gauge}>
      <div
        className={styles.gaugeTrack}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className={`${styles.gaugeFill} ${fill}`} style={{ width: `${pct}%` }} />
      </div>
      <span className={styles.gaugePercent}>{pct} %</span>
    </div>
  );
}

/** Container of ItemRow. */
export function ItemTable({ children }: { children: ReactNode }) {
  return <div className={styles.itemTable}>{children}</div>;
}

export interface ItemRowProps {
  /** Left cells; text is cut with an ellipsis and `title` shows it whole. */
  main: ReactNode;
  title?: string;
  /** Right-aligned, kept on the row's one line. */
  actions?: ReactNode;
  testId?: string;
  /** Left indent in pixels. */
  indent?: number;
  /** Content under the line: a form, a detail. */
  children?: ReactNode;
}

export function ItemRow({ main, title, actions, testId, indent, children }: ItemRowProps) {
  return (
    <div
      className={styles.itemRow}
      data-testid={testId}
      style={indent === undefined ? undefined : { paddingLeft: 8 + indent }}
    >
      <div className={styles.itemLine}>
        <div className={styles.itemMain}>
          <span className={styles.itemText} title={title}>
            {main}
          </span>
        </div>
        {actions !== undefined && <div className={styles.itemActions}>{actions}</div>}
      </div>
      {children !== undefined && children !== false && <div className={styles.itemExtra}>{children}</div>}
    </div>
  );
}

/** Label above its field; the field is a native control styled by UiScope. */
export function FormRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <label className={styles.formRow}>
      <span className={styles.formLabel}>{label}</span>
      {children}
    </label>
  );
}

/** Valider and Annuler, grouped on the right. */
export function FormActions({ children }: { children: ReactNode }) {
  return <div className={styles.formActions}>{children}</div>;
}
