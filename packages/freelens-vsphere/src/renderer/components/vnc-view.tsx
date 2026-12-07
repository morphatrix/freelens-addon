import { Renderer } from "@freelensapp/extensions";
import RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "react";
import { CONSOLE_REFUSED_PREFIX, IPC } from "../../common/types";
import { errorMessage, uiError } from "../format";
import { applyKeyboardMode, keyboardModeKey, loadKeyboardMode, saveKeyboardMode } from "../keyboard-mode";
import { VncChannel } from "../vnc-channel";

import type { ConsoleTab, IpcLike } from "../store";

const { Button } = Renderer.Component;

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const MODE_TITLE =
  "Position physique : la disposition de l’invité s’applique (invité en AZERTY : choisir ce mode). " +
  "Caractères : les caractères tapés sur le Mac sont envoyés (invité en clavier US, accents possiblement perdus).";

/** Errors for which the ESXi cannot be used from here, while the vCenter's own console may still work. */
const FALLBACK_ERRORS = ["ESXi injoignable", "ESXi muet", "certificat ESXi non reconnu", CONSOLE_REFUSED_PREFIX];

/**
 * One noVNC screen bound to one VM. The session and the RFB object are created in the effect and both disposed in its
 * cleanup. noVNC connects with no credentials: main authenticated with the webmks ticket, which never comes here.
 */
export function VncView({
  ipc,
  tab,
  active,
  onEnd: onEndProp,
  onDetached,
}: {
  ipc: IpcLike;
  tab: ConsoleTab;
  active: boolean;
  /** The session ended, with main's reason (null for a plain close). */
  onEnd?: (key: string, reason: string | null) => void;
  /** The console now lives in its own window: close this tab. */
  onDetached?: (key: string) => void;
}) {
  const wrapper = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const [status, setStatus] = useState("Connexion…");
  const [fallback, setFallback] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);

  const { key, hostId, vmId, vmName } = tab;
  const modeKey = keyboardModeKey(hostId, vmId);
  const [mode, setMode] = useState(() => loadKeyboardMode(safeStorage(), modeKey));
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const endRef = useRef(onEndProp);
  endRef.current = onEndProp;

  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    let cancelled = false;
    let ended = false;
    let rfb: RFB | null = null;
    // noVNC fires securityfailure and then a clean=false disconnect: the first message is the useful one.
    let authFailed = false;
    const end = (reason: string | null) => {
      if (ended || cancelled) return;
      ended = true;
      endRef.current?.(key, reason);
    };
    const channel = new VncChannel(ipc, hostId, vmId, (reason) => {
      if (cancelled) return;
      setStatus(reason ? uiError(reason) : "Déconnecté");
      end(reason);
    });
    setStatus("Connexion…");
    setFallback(false);
    setWindowError(null);

    channel
      .start()
      .then(() => {
        if (cancelled || channel.readyState !== "open") return;
        rfb = new RFB(el, channel);
        applyKeyboardMode(rfb, modeRef.current);
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.addEventListener("connect", () => setStatus("Connecté"));
        rfb.addEventListener("disconnect", (e) => {
          if (cancelled || ended) return;
          if (!authFailed) setStatus(e.detail.clean ? "Déconnecté" : "Connexion perdue");
          end(null);
        });
        rfb.addEventListener("securityfailure", (e) => {
          authFailed = true;
          setStatus(`Échec d’authentification${e.detail.reason ? ` : ${e.detail.reason}` : ""}`);
        });
        rfbRef.current = rfb;
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const message = errorMessage(e);
        setStatus(uiError(e));
        setFallback(FALLBACK_ERRORS.some((p) => message.startsWith(p)));
        end(message);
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
  }, [ipc, key, hostId, vmId]);

  const toggleMode = () => {
    const next = mode === "scancode" ? "keysym" : "scancode";
    setMode(next);
    modeRef.current = next;
    saveKeyboardMode(safeStorage(), modeKey, next);
    if (rfbRef.current) applyKeyboardMode(rfbRef.current, next);
    rfbRef.current?.focus();
  };

  const openVcenterConsole = () => {
    setWindowError(null);
    ipc.invoke(IPC.consoleWindow, hostId, vmId, vmName).catch((e: unknown) => setWindowError(uiError(e)));
  };

  const detach = () => {
    if (detaching) return;
    setWindowError(null);
    setDetaching(true);
    ipc.invoke(IPC.consoleDetach, hostId, vmId, vmName).then(
      () => onDetached?.(key),
      (e: unknown) => {
        setDetaching(false);
        setWindowError(uiError(e));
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
        <Button outlined label="Détacher" disabled={detaching} onClick={detach} />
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
        {fallback && <Button primary label="Ouvrir la console vCenter" onClick={openVcenterConsole} />}
        {windowError !== null && <span style={{ fontSize: 12, color: "var(--colorError)" }}>{windowError}</span>}
      </div>
      <div style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}>
        <div ref={screen} style={{ position: "absolute", inset: 0 }} />
      </div>
    </div>
  );
}
