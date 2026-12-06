import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { VncView } from "./vnc-view";

import type { ConsoleTab, IpcLike } from "../store";

const MIN_HEIGHT = 120;
const MAX_RATIO = 0.6;
const MIN_LIST_HEIGHT = 160;
/** Height the tab bar of the bottom panel takes above the consoles, kept out of the zone. */
const TAB_BAR = 48;

/** Attribute of the element whose height the console area is measured against (the page's right column). */
export const CONSOLE_ZONE_ATTR = "data-console-zone";

/**
 * Height of the console area: at most 60 % of the zone, and always leaving 160 px (plus what the other fixed parts
 * take, reserved) to the resources list. MIN_HEIGHT wins on a tiny window.
 */
export function clampPanelHeight(requested: number, available: number, reserved = 0): number {
  const max = Math.min(Math.floor(available * MAX_RATIO), available - reserved - MIN_LIST_HEIGHT);
  return Math.max(MIN_HEIGHT, Math.min(max, requested));
}

/**
 * The consoles of the bottom panel, under its tab bar, with a drag handle on the top edge. Every console stays
 * mounted, so its session lives until its tab is closed; the area is hidden while no console tab is active.
 */
export function ConsolePanel({
  ipc,
  tabs,
  activeKey,
  onEnd,
  onDetached,
}: {
  ipc: IpcLike;
  tabs: ConsoleTab[];
  activeKey: string | null;
  onEnd?: (key: string, reason: string | null) => void;
  onDetached?: (key: string) => void;
}) {
  const [height, setHeight] = useState(420);
  const [zone, setZone] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const shown = activeKey !== null && tabs.some((t) => t.key === activeKey);

  useLayoutEffect(() => {
    const el = root.current?.closest<HTMLElement>(`[${CONSOLE_ZONE_ATTR}]`);
    if (!shown || !el) return;
    const measure = () => setZone(el.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  // A drag in progress when the panel unmounts must not leave document listeners behind.
  useEffect(() => () => stopDrag.current?.(), []);

  if (tabs.length === 0) return null;

  const clamp = (h: number) => (zone ? clampPanelHeight(h, zone, TAB_BAR) : h);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const move = (m: MouseEvent) => setHeight(clamp(startH + startY - m.clientY));
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      stopDrag.current = null;
    };
    stopDrag.current = up;
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };

  return (
    <div
      ref={root}
      style={{
        height: clamp(height),
        display: shown ? "flex" : "none",
        flexDirection: "column",
        marginTop: 8,
        background: "var(--terminalBackground, var(--mainBackground))",
      }}
    >
      <div onMouseDown={startDrag} style={{ height: 5, cursor: "row-resize", flexShrink: 0 }} />
      {tabs.map((t) => (
        <VncView
          key={`${t.key}#${t.gen}`}
          ipc={ipc}
          tab={t}
          active={t.key === activeKey}
          onEnd={onEnd}
          onDetached={onDetached}
        />
      ))}
    </div>
  );
}
