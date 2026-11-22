import { Renderer } from "@freelensapp/extensions";
import RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../format";
import { VncChannel } from "../vnc-channel";

import type { IpcLike } from "../store";
import type { ConsoleTab } from "./console-panel";

const { Button } = Renderer.Component;

type VncTab = ConsoleTab & { kind: "vnc" };

/**
 * One noVNC screen bound to one VM or CT. The session and the RFB object are created in the effect
 * and both disposed in its cleanup. The RFB password stays in the effect closure.
 */
export function VncView({ ipc, tab, active }: { ipc: IpcLike; tab: VncTab; active: boolean }) {
  const wrapper = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const [status, setStatus] = useState("Connexion…");

  const { key, hostId, node, vmKind, vmid } = tab;

  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    let cancelled = false;
    let rfb: RFB | null = null;
    const channel = new VncChannel(ipc, hostId, node);
    setStatus("Connexion…");

    channel
      .start(vmKind, vmid)
      .then((password) => {
        if (cancelled) return;
        rfb = new RFB(el, channel, { credentials: { password } });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.addEventListener("connect", () => setStatus("Connecté"));
        rfb.addEventListener("disconnect", (e) => setStatus(e.detail.clean ? "Déconnecté" : "Connexion perdue"));
        rfb.addEventListener("securityfailure", (e) =>
          setStatus(`Échec d authentification${e.detail.reason ? ` : ${e.detail.reason}` : ""}`),
        );
        rfbRef.current = rfb;
      })
      .catch((e: unknown) => {
        if (!cancelled) setStatus(errorMessage(e));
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
        <Button label="Ctrl+Alt+Suppr" onClick={() => rfbRef.current?.sendCtrlAltDel()} />
        <Button label="Plein écran" onClick={() => void wrapper.current?.requestFullscreen().catch(() => undefined)} />
        <span style={{ fontSize: 12, color: "var(--textColorTertiary)" }}>{status}</span>
      </div>
      <div ref={screen} style={{ flex: 1, minHeight: 0, overflow: "hidden" }} />
    </div>
  );
}
