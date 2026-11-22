import { Renderer } from "@freelensapp/extensions";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { ExecSession } from "./exec-session";
import { currentTerminalTheme } from "./terminal-theme";
import "@xterm/xterm/css/xterm.css";

import type { ExecOptions } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, Dialog, Icon, Input, Notifications } = Renderer.Component;

const RESIZE_DEBOUNCE_MS = 100;
const MIN_HEIGHT = 120;

export interface ExecTarget {
  hostId: string;
  containerId: string;
  containerName: string;
}

export interface ExecChoice {
  shell: string;
  user?: string;
}

export interface ExecTabInfo extends ExecTarget, ExecChoice {
  key: string;
}

/** Choice of the shell (sh by default, bash, or free text) and of the optional user. */
export function ExecForm({
  target,
  onSubmit,
  onCancel,
}: {
  target: ExecTarget | null;
  onSubmit: (target: ExecTarget, choice: ExecChoice) => void;
  onCancel: () => void;
}) {
  const [preset, setPreset] = useState<"sh" | "bash" | "other">("sh");
  const [custom, setCustom] = useState("");
  const [user, setUser] = useState("");
  const shell = preset === "other" ? custom.trim() : preset;

  const submit = () => {
    if (!target || shell === "") return;
    onSubmit(target, { shell, ...(user.trim() ? { user: user.trim() } : {}) });
  };

  return (
    <Dialog isOpen={target !== null} close={onCancel} modal>
      <div style={{ padding: "calc(var(--padding) * 2)", display: "flex", flexDirection: "column", gap: 12 }}>
        <h3 style={{ margin: 0 }}>Exec : {target?.containerName}</h3>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {(["sh", "bash", "other"] as const).map((p) => (
            <Button
              key={p}
              light={preset !== p}
              primary={preset === p}
              label={p === "other" ? "Autre" : p}
              onClick={() => setPreset(p)}
            />
          ))}
          {preset === "other" && <Input autoFocus value={custom} onChange={setCustom} placeholder="/bin/ash" />}
        </div>
        <Input value={user} onChange={setUser} placeholder="Utilisateur (optionnel)" />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button light label="Annuler" onClick={onCancel} />
          <Button primary label="Ouvrir" disabled={shell === ""} onClick={submit} />
        </div>
      </div>
    </Dialog>
  );
}

/**
 * One xterm bound to one exec session. Unmounting stops the session and disposes the terminal.
 * A session that ends without error closes the tab; with an error the message stays in the
 * terminal, in red, and the tab stays open.
 */
export function ExecTerminal({
  ipc,
  tab,
  active,
  onExit,
}: {
  ipc: IpcLike;
  tab: ExecTabInfo;
  active: boolean;
  onExit: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "var(--font-monospace), monospace",
      fontSize: 13,
      theme: currentTerminalTheme(),
    });
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    term.open(el);
    try {
      fit.fit();
    } catch {
      // Not laid out yet: the default 80x24 holds until the first resize.
    }

    const opts: ExecOptions = {
      shell: tab.shell,
      cols: term.cols,
      rows: term.rows,
      ...(tab.user ? { user: tab.user } : {}),
    };
    const session = new ExecSession(
      ipc,
      tab.hostId,
      tab.containerId,
      opts,
      (data) => term.write(data),
      (error) => {
        if (error) {
          term.write(`\r\n\x1b[31m${error}\x1b[0m\r\n`);
          Notifications.error(`${tab.containerName}: ${error}`);
        } else {
          onExitRef.current();
        }
      },
    );
    const input = term.onData((d) => session.input(d));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const resize = term.onResize(({ cols, rows }) => {
      clearTimeout(timer);
      timer = setTimeout(() => session.resize(cols, rows), RESIZE_DEBOUNCE_MS);
    });
    const observer = new ResizeObserver(() => {
      // A hidden tab has no size: fitting it would shrink the terminal to nothing.
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fit.fit();
      } catch {
        // The terminal is being disposed.
      }
    });
    observer.observe(el);

    void session.start();
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      input.dispose();
      resize.dispose();
      void session.stop();
      fitRef.current = null;
      term.dispose();
    };
  }, [ipc, tab.key, tab.hostId, tab.containerId, tab.containerName, tab.shell, tab.user]);

  // Coming back to a tab: it was laid out at zero size while hidden.
  useEffect(() => {
    if (active) {
      try {
        fitRef.current?.fit();
      } catch {
        // Not laid out yet.
      }
    }
  }, [active]);

  return <div ref={host} style={{ display: active ? "block" : "none", flex: 1, minHeight: 0, padding: 4 }} />;
}

/**
 * Bottom panel of the page: one tab per exec session, a drag handle on its top edge. Every tab
 * stays mounted, so its session lives until the tab is closed.
 */
export function ExecPanel({
  ipc,
  tabs,
  activeKey,
  onSelect,
  onClose,
}: {
  ipc: IpcLike;
  tabs: ExecTabInfo[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
}) {
  const [height, setHeight] = useState(320);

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
    };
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
            <span>
              {t.containerName} ({t.shell})
            </span>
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
      {tabs.map((t) => (
        <ExecTerminal key={t.key} ipc={ipc} tab={t} active={t.key === activeKey} onExit={() => onClose(t.key)} />
      ))}
    </div>
  );
}
