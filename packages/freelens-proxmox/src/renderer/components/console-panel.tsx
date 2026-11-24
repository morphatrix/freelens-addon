import { Renderer } from "@freelensapp/extensions";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NodeTerminal } from "./node-terminal";

import type { ReactNode } from "react";

import type { VncKind } from "../../common/types";
import type { IpcLike } from "../store";

const { Icon } = Renderer.Component;

const MIN_HEIGHT = 120;
const MAX_RATIO = 0.6;
const MIN_LIST_HEIGHT = 160;

/**
 * Height of the bottom panel: at most 60 % of the main zone, and always leaving 160 px (plus what
 * the other fixed panels take, reserved) to the resources list. MIN_HEIGHT wins on a tiny window.
 */
export function clampPanelHeight(requested: number, available: number, reserved = 0): number {
  const max = Math.min(Math.floor(available * MAX_RATIO), available - reserved - MIN_LIST_HEIGHT);
  return Math.max(MIN_HEIGHT, Math.min(max, requested));
}

/** gen changes when an ended tab is restarted: it remounts the view and so opens a new session. */
export type ConsoleTab = { key: string; hostId: string; node: string; title: string; gen: number } & (
  | { kind: "term" }
  | { kind: "vnc"; vmKind: VncKind; vmid: number }
);

/**
 * Bottom panel of the page: one tab per console, a drag handle on its top edge. Every tab stays
 * mounted, so its session lives until the tab is closed. VNC tabs are rendered by renderVnc.
 */
export function ConsolePanel({
  ipc,
  tabs,
  activeKey,
  onSelect,
  onClose,
  onEnd,
  renderVnc,
}: {
  ipc: IpcLike;
  tabs: ConsoleTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onEnd?: (key: string) => void;
  renderVnc?: (tab: ConsoleTab & { kind: "vnc" }, active: boolean) => ReactNode;
}) {
  const [height, setHeight] = useState(320);
  const [zone, setZone] = useState<{ available: number; reserved: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const hasTabs = tabs.length > 0;

  // Main zone = parent column; reserved = siblings other than the first (the list) and this panel.
  useLayoutEffect(() => {
    const parent = root.current?.parentElement;
    if (!hasTabs || !parent) return;
    const measure = () => {
      let reserved = 0;
      Array.from(parent.children).forEach((c, i) => {
        if (i > 0 && c !== root.current) reserved += (c as HTMLElement).offsetHeight;
      });
      setZone({ available: parent.clientHeight, reserved });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    for (const c of Array.from(parent.children)) if (c !== root.current) ro.observe(c);
    return () => ro.disconnect();
  }, [hasTabs]);

  // A drag in progress when the panel unmounts must not leave document listeners behind.
  useEffect(() => () => stopDrag.current?.(), []);

  if (!hasTabs) return null;

  const clamp = (h: number) => (zone ? clampPanelHeight(h, zone.available, zone.reserved) : h);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const move = (m: MouseEvent) => {
      setHeight(clamp(startH + startY - m.clientY));
    };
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
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        borderTop: "1px solid var(--borderColor)",
        background: "var(--terminalBackground, var(--mainBackground))",
      }}
    >
      <div onMouseDown={startDrag} style={{ height: 5, marginTop: -3, cursor: "row-resize", flexShrink: 0 }} />
      <div style={{ display: "flex", alignItems: "center", flexShrink: 0, overflowX: "auto" }}>
        {tabs.map((t) => (
          <div
            key={t.key}
            onClick={() => onSelect(t.key)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "4px 10px",
              cursor: "pointer",
              whiteSpace: "nowrap",
              color: t.key === activeKey ? "var(--textColorAccent)" : "var(--textColorTertiary)",
              borderBottom: t.key === activeKey ? "2px solid var(--blue)" : "2px solid transparent",
            }}
          >
            <span>{t.title}</span>
            <Icon
              material="close"
              small
              interactive
              tooltip="Fermer"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                onClose(t.key);
              }}
            />
          </div>
        ))}
      </div>
      {tabs.map((t) =>
        t.kind === "vnc" ? (
          <div key={`${t.key}#${t.gen}`} style={{ display: "contents" }}>
            {renderVnc?.(t, t.key === activeKey)}
          </div>
        ) : (
          <NodeTerminal
            key={`${t.key}#${t.gen}`}
            onEnd={onEnd}
            ipc={ipc}
            hostId={t.hostId}
            node={t.node}
            tabKey={t.key}
            active={t.key === activeKey}
          />
        ),
      )}
    </div>
  );
}
