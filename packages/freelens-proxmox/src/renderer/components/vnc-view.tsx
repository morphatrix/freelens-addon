import { Renderer } from "@freelensapp/extensions";
import RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "react";
import { CONSOLE_DETACHED, IPC } from "../../common/types";
import { errorMessage } from "../format";
import { applyKeyboardMode, keyboardModeKey, loadKeyboardMode, saveKeyboardMode } from "../keyboard-mode";
import { VncChannel } from "../vnc-channel";

import type { IpcLike } from "../store";
import type { ConsoleTab } from "./console-panel";

const { Button } = Renderer.Component;

type VncTab = ConsoleTab & { kind: "vnc" };

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const MODE_TITLE =
  "Position physique : la disposition du clavier invité décide (recommandé si l’invité est configuré comme le Mac). " +
  "Caractères : les caractères tapés sur le Mac sont envoyés (invité en clavier US, accents possiblement perdus).";

/**
 * One noVNC screen bound to one VM or CT. The session and the RFB object are created in the effect
 * and both disposed in its cleanup. The RFB password stays in the effect closure.
 */
export function VncView({
  ipc,
  tab,
  active,
  onEnd: onEndProp,
  onDetached,
}: {
  ipc: IpcLike;
  tab: VncTab;
  active: boolean;
  onEnd?: (key: string) => void;
  /** The console now lives in its own window: close this tab. */
  onDetached?: (key: string) => void;
}) {
  const wrapper = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const [status, setStatus] = useState("Connexion…");
  const [detaching, setDetaching] = useState(false);
  const [detachError, setDetachError] = useState<string | null>(null);

  const { key, hostId, node, vmKind, vmid, title } = tab;
  const modeKey = keyboardModeKey(hostId, node, vmKind, vmid);
  const [mode, setMode] = useState(() => loadKeyboardMode(safeStorage(), modeKey));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const endRef = useRef(onEndProp);
  endRef.current = onEndProp;
  const detachedRef = useRef(onDetached);
  detachedRef.current = onDetached;

  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    let cancelled = false;
    let rfb: RFB | null = null;
    // noVNC fires securityfailure and then a clean=false disconnect: the first message is the useful one.
    let authFailed = false;
    // Main detached this guest into a window: the tab has nothing left to show.
    const channel = new VncChannel(ipc, hostId, node, (error) => {
      if (!cancelled && error === CONSOLE_DETACHED) detachedRef.current?.(key);
    });
    setStatus("Connexion…");
    const onEnd = () => endRef.current?.(key);

    channel
      .start(vmKind, vmid)
      .then((password) => {
        if (cancelled) return;
        rfb = new RFB(el, channel, { credentials: { password } });
        applyKeyboardMode(rfb, modeRef.current);
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.addEventListener("connect", () => setStatus("Connecté"));
        rfb.addEventListener("disconnect", (e) => {
          if (cancelled) return;
          if (!authFailed) setStatus(e.detail.clean ? "Déconnecté" : "Connexion perdue");
          onEnd();
        });
        rfb.addEventListener("securityfailure", (e) => {
          authFailed = true;
          setStatus(`Échec d’authentification${e.detail.reason ? ` : ${e.detail.reason}` : ""}`);
        });
        rfbRef.current = rfb;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (errorMessage(e) === CONSOLE_DETACHED) {
          detachedRef.current?.(key);
          return;
        }
        setStatus(errorMessage(e));
        onEnd();
      });

    return () => {
      cancelled = true;
      rfbRef.current = null;
      try {
        rfb?.disconnect();
      } catch {
        // Already disconnected.
      }
      channel.close();
    };
  }, [ipc, key, hostId, node, vmKind, vmid]);

  const toggleMode = () => {
    const next = mode === "scancode" ? "keysym" : "scancode";
    setMode(next);
    modeRef.current = next;
    saveKeyboardMode(safeStorage(), modeKey, next);
    if (rfbRef.current) applyKeyboardMode(rfbRef.current, next);
    rfbRef.current?.focus();
  };

  const detach = () => {
    if (detaching) return;
    setDetachError(null);
    setDetaching(true);
    ipc.invoke(IPC.consoleDetach, hostId, node, vmKind, vmid, title).then(
      () => onDetached?.(key),
      (e: unknown) => {
        setDetaching(false);
        setDetachError(errorMessage(e));
      },
    );
  };

  // A tab created or resized while hidden has a zero-size screen: rescale on return and take focus.
  useEffect(() => {
    const rfb = rfbRef.current;
    if (!active || !rfb) return;
    rfb.scaleViewport = true;
    rfb.focus();
  }, [active]);

  return (
    <div
      ref={wrapper}
      style={{
        display: active ? "flex" : "none",
        flex: 1,
        minHeight: 0,
        flexDirection: "column",
        background: "var(--mainBackground)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, padding: "2px 10px" }}>
        <Button outlined label="Ctrl+Alt+Suppr" onClick={() => rfbRef.current?.sendCtrlAltDel()} />
        <Button accent label="Détacher" disabled={detaching} onClick={detach} />
        <Button
          outlined
          label="Plein écran"
          onClick={() => void wrapper.current?.requestFullscreen().catch(() => undefined)}
        />
        <span title={MODE_TITLE}>
          <Button
            outlined
            label={mode === "scancode" ? "Clavier : position physique" : "Clavier : caractères"}
            onClick={toggleMode}
          />
        </span>
        <span style={{ fontSize: 12, color: "var(--textColorTertiary)" }}>{status}</span>
        {detachError !== null && <span style={{ fontSize: 12, color: "var(--colorError)" }}>{detachError}</span>}
      </div>
      <div style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}>
        <div ref={screen} style={{ position: "absolute", inset: 0 }} />
      </div>
    </div>
  );
}
