/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Entry of the detached console page. A plain sandboxed window, not Freelens:
// no host modules, no Node, only `window.consoleBridge`.

import RFB from "@novnc/novnc";
import { errorMessage } from "../renderer/format";
import { applyKeyboardMode, keyboardModeKey, loadKeyboardMode, saveKeyboardMode } from "../renderer/keyboard-mode";
import { VncChannel } from "../renderer/vnc-channel";

const MODE_TITLE =
  "Position physique : la disposition du clavier invité décide (recommandé si l’invité est configuré comme le Mac). " +
  "Caractères : les caractères tapés sur le Mac sont envoyés (invité en clavier US, accents possiblement perdus).";

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.style.cssText =
    "background:#3a3d41;color:inherit;border:1px solid #555;border-radius:3px;padding:3px 10px;cursor:pointer";
  b.addEventListener("click", onClick);
  return b;
}

/**
 * Builds the page in `app` and connects. Every session (the first one and each « Reconnecter ») gets a fresh channel
 * and a fresh RFB; the previous ones are disconnected first. The RFB password stays in the closure of one connect.
 */
export async function mountConsole(app: HTMLElement, bridge: ConsoleBridge): Promise<void> {
  app.textContent = "Connexion…";
  let info: Awaited<ReturnType<ConsoleBridge["init"]>>;
  try {
    info = await bridge.init();
  } catch (e) {
    app.textContent = errorMessage(e);
    return;
  }
  const { hostId, node, kind, vmid } = info;
  const storage = safeStorage();
  const modeKey = keyboardModeKey(hostId, node, kind, vmid);
  let mode = loadKeyboardMode(storage, modeKey);

  app.textContent = "";
  app.style.cssText = "display:flex;flex-direction:column";
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;align-items:center;gap:8px;flex-shrink:0;padding:4px 10px;background:#252526";
  const status = document.createElement("span");
  status.style.cssText = "font-size:12px;color:#9d9d9d";
  const screen = document.createElement("div");
  screen.style.cssText = "flex:1;min-height:0;position:relative;overflow:hidden";
  const view = document.createElement("div");
  view.style.cssText = "position:absolute;inset:0";
  screen.append(view);

  let rfb: RFB | null = null;
  let channel: VncChannel | null = null;
  let fullScreen = false;

  const modeLabel = () => (mode === "scancode" ? "Clavier : position physique" : "Clavier : caractères");
  const modeButton = button(modeLabel(), () => {
    mode = mode === "scancode" ? "keysym" : "scancode";
    saveKeyboardMode(storage, modeKey, mode);
    if (rfb) applyKeyboardMode(rfb, mode);
    modeButton.textContent = modeLabel();
    rfb?.focus();
  });
  modeButton.title = MODE_TITLE;
  const cad = button("Ctrl+Alt+Suppr", () => {
    rfb?.sendCtrlAltDel();
    rfb?.focus();
  });
  const fs = button("Plein écran", () => {
    fullScreen = !fullScreen;
    bridge.setFullScreen(fullScreen);
    rfb?.focus();
  });
  const reconnect = button("Reconnecter", () => connect());
  reconnect.hidden = true;
  bar.append(modeButton, cad, fs, status, reconnect);
  app.append(bar, screen);
  // Keys go to the VM once the screen is clicked.
  view.addEventListener("click", () => rfb?.focus());

  const teardown = () => {
    const r = rfb;
    const c = channel;
    rfb = null;
    channel = null;
    try {
      r?.disconnect();
    } catch {
      // Already disconnected.
    }
    c?.close();
  };

  const connect = () => {
    teardown();
    view.textContent = "";
    reconnect.hidden = true;
    status.textContent = "Connexion…";
    let ended = false;
    let authFailed = false;
    const end = (text: string) => {
      if (ended) return;
      ended = true;
      status.textContent = text;
      reconnect.hidden = false;
    };
    const ch: VncChannel = new VncChannel(bridge, hostId, node, (reason) => {
      if (channel === ch) end(reason ? errorMessage(reason) : "Déconnecté");
    });
    channel = ch;
    ch.start(kind, vmid).then(
      (password) => {
        if (channel !== ch || ch.readyState !== "open") return;
        const r = new RFB(view, ch, { credentials: { password } });
        rfb = r;
        applyKeyboardMode(r, mode);
        r.scaleViewport = true;
        r.resizeSession = false;
        r.focus();
        r.addEventListener("connect", () => {
          status.textContent = "Connecté";
          r.focus();
        });
        r.addEventListener("disconnect", (e) => {
          if (rfb !== r || ended) return;
          end(authFailed ? (status.textContent ?? "") : e.detail.clean ? "Déconnecté" : "Connexion perdue");
        });
        r.addEventListener("securityfailure", (e) => {
          authFailed = true;
          status.textContent = `Échec d’authentification${e.detail.reason ? ` : ${e.detail.reason}` : ""}`;
        });
      },
      (e: unknown) => {
        if (channel === ch) end(errorMessage(e));
      },
    );
  };

  window.addEventListener("pagehide", teardown, { once: true });
  connect();
}

const app = document.getElementById("app");
if (app) void mountConsole(app, window.consoleBridge);
