import { Renderer } from "@freelensapp/extensions";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import { MAX_INPUT_BYTES } from "../../common/validate";
import { ConsoleSession } from "../console-session";
import { splitUtf8 } from "../format";
import { currentTerminalTheme } from "./terminal-theme";
import "@xterm/xterm/css/xterm.css";

import type { IpcLike } from "../store";

const { Notifications } = Renderer.Component;

const RESIZE_DEBOUNCE_MS = 100;

export interface NodeTerminalProps {
  ipc: IpcLike;
  hostId: string;
  node: string;
  tabKey: string;
  active: boolean;
  /** Called when the session ended on its own (remote close, error, host removed), not on unmount. */
  onEnd?: (tabKey: string) => void;
}

/**
 * One xterm bound to one node shell. Unmounting stops the session and disposes the terminal.
 * An end without error leaves a message in the terminal; an error is written in red and
 * notified. Either way the tab stays open until the user closes it.
 */
export function NodeTerminal({ ipc, hostId, node, tabKey, active, onEnd }: NodeTerminalProps) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const endRef = useRef(onEnd);
  endRef.current = onEnd;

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

    const session = new ConsoleSession(
      ipc,
      hostId,
      node,
      (data) => term.write(data),
      () => undefined,
      (error) => {
        if (error) {
          term.write(`\r\n\x1b[31m${error}\x1b[0m\r\n`);
          Notifications.error(`${node} : ${error}`);
        } else {
          term.write("\r\n[session terminée]\r\n");
        }
        endRef.current?.(tabKey);
      },
    );
    // A paste can exceed what main accepts in one call: send it in order, in pieces that fit.
    const input = term.onData((d) => {
      for (const chunk of splitUtf8(d, MAX_INPUT_BYTES)) session.input(chunk);
    });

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

    void session.startTerm(term.cols, term.rows);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      input.dispose();
      resize.dispose();
      void session.stop();
      fitRef.current = null;
      term.dispose();
    };
  }, [ipc, tabKey, hostId, node]);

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

  return (
    <div style={{ display: active ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column" }}>
      <div ref={host} style={{ flex: 1, minHeight: 0, padding: 4 }} />
      <div style={{ flexShrink: 0, padding: "2px 10px", fontSize: 12, color: "var(--textColorTertiary)" }}>
        Au prompt login:, tapez root puis son mot de passe.
      </div>
    </div>
  );
}
