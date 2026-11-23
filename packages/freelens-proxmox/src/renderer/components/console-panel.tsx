import { Renderer } from "@freelensapp/extensions";
import { useEffect, useRef, useState } from "react";
import { NodeTerminal } from "./node-terminal";

import type { ReactNode } from "react";

import type { VncKind } from "../../common/types";
import type { IpcLike } from "../store";

const { Icon } = Renderer.Component;

const MIN_HEIGHT = 120;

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
  const stopDrag = useRef<(() => void) | null>(null);

  // A drag in progress when the panel unmounts must not leave document listeners behind.
  useEffect(() => () => stopDrag.current?.(), []);

  if (tabs.length === 0) return null;

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const move = (m: MouseEvent) => {
      const max = Math.round(window.innerHeight * 0.8);
      setHeight(Math.max(MIN_HEIGHT, Math.min(max, startH + startY - m.clientY)));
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
      style={{
        height,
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
