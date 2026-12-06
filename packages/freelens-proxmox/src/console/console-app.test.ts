// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

const { rfbs, FakeRfb } = vi.hoisted(() => {
  const rfbs: any[] = [];
  class FakeRfb {
    scaleViewport = false;
    resizeSession = true;
    disconnected = false;
    focused = 0;
    ctrlAltDel = 0;
    listeners = new Map<string, ((e: any) => void)[]>();
    constructor(
      readonly target: HTMLElement,
      readonly channel: unknown,
      readonly options?: unknown,
    ) {
      rfbs.push(this);
    }
    addEventListener(type: string, fn: (e: any) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    emit(type: string, detail?: unknown) {
      for (const l of this.listeners.get(type) ?? []) l({ detail });
    }
    focus() {
      this.focused++;
    }
    sendCtrlAltDel() {
      this.ctrlAltDel++;
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  return { rfbs, FakeRfb };
});

vi.mock("@novnc/novnc", () => ({ default: FakeRfb }));

import { IPC } from "../common/types";
import { keyboardModeKey } from "../renderer/keyboard-mode";
import { mountConsole } from "./console-app";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeBridge {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  fullScreen: boolean[] = [];
  start: () => Promise<unknown> = async () => ({ password: "pw" });
  async init() {
    return { hostId: "a", node: "pve1", kind: "qemu", vmid: 101, name: "web" };
  }
  async invoke(channel: string, ...args: any[]): Promise<any> {
    this.invokes.push([channel, ...args]);
    if (channel === IPC.consoleVncStart) return this.start();
    return undefined;
  }
  listen(channel: string, l: Listener) {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(l);
    this.listeners.set(channel, set);
    return () => set.delete(l);
  }
  setFullScreen(on: boolean) {
    this.fullScreen.push(on);
  }
  emit(channel: string, ...args: any[]) {
    for (const l of this.listeners.get(channel) ?? []) l(undefined, ...args);
  }
  calls(channel: string) {
    return this.invokes.filter((i) => i[0] === channel);
  }
}

const r_set = (r: any, v: boolean) => {
  r._qemuExtKeyEventSupported = v;
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const find = (app: HTMLElement, label: string) =>
  [...app.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;

async function setup() {
  const bridge = new FakeBridge();
  const app = document.createElement("div");
  document.body.append(app);
  await mountConsole(app, bridge as never);
  await flush();
  return { bridge, app };
}

afterEach(() => {
  document.body.textContent = "";
  rfbs.length = 0;
  localStorage.clear();
});

describe("detached console page", () => {
  it("starts a session for the bound guest, hands noVNC the password and scales the screen", async () => {
    const { bridge, app } = await setup();
    expect(bridge.calls(IPC.consoleVncStart)[0]?.slice(2)).toEqual(["a", "pve1", "qemu", 101]);
    expect(rfbs).toHaveLength(1);
    expect(rfbs[0].options).toEqual({ credentials: { password: "pw" } });
    expect(rfbs[0].scaleViewport).toBe(true);
    expect(rfbs[0].resizeSession).toBe(false);
    expect(find(app, "Clavier : position physique")).toBeTruthy();
    expect(find(app, "Reconnecter")?.hidden).toBe(true);
  });

  it("toggles the keyboard mode and stores it under the tab key", async () => {
    const { app } = await setup();
    find(app, "Clavier : position physique")?.click();
    expect(localStorage.getItem(keyboardModeKey("a", "pve1", "qemu", 101))).toBe("keysym");
    expect(find(app, "Clavier : caractères")).toBeTruthy();
  });

  it("sends Ctrl+Alt+Del and toggles full screen through the bridge", async () => {
    const { bridge, app } = await setup();
    find(app, "Ctrl+Alt+Suppr")?.click();
    expect(rfbs[0].ctrlAltDel).toBe(1);
    find(app, "Plein écran")?.click();
    find(app, "Plein écran")?.click();
    expect(bridge.fullScreen).toEqual([true, false]);
  });

  it("shows main's reason at the end and reconnects with a fresh channel", async () => {
    const { bridge, app } = await setup();
    const id = bridge.calls(IPC.consoleVncStart)[0]?.[1];
    bridge.emit(IPC.evConsoleEnd, id, "hôte supprimé ou modifié");
    expect(app.textContent).toContain("hôte supprimé ou modifié");
    const reconnect = find(app, "Reconnecter");
    expect(reconnect?.hidden).toBe(false);
    reconnect?.click();
    await flush();
    expect(rfbs).toHaveLength(2);
    expect(rfbs[0].disconnected).toBe(true);
    const ids = bridge.calls(IPC.consoleVncStart).map((c) => c[1]);
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
    expect(find(app, "Reconnecter")?.hidden).toBe(true);
  });

  it("gives the keyboard back to the VM after the toolbar buttons", async () => {
    const { bridge, app } = await setup();
    const before = rfbs[0].focused;
    find(app, "Ctrl+Alt+Suppr")?.click();
    expect(rfbs[0].focused).toBe(before + 1);
    find(app, "Plein écran")?.click();
    expect(rfbs[0].focused).toBe(before + 2);
    bridge.emit(IPC.evConsoleEnd, bridge.calls(IPC.consoleVncStart)[0]?.[1], null);
    find(app, "Reconnecter")?.click();
    await flush();
    expect(rfbs[1].focused).toBeGreaterThan(0);
  });

  it("applies the keyboard mode to each new RFB", async () => {
    const { bridge, app } = await setup();
    const masks = (r: any) => Object.getOwnPropertyDescriptor(r, "_qemuExtKeyEventSupported");
    r_set(rfbs[0], true);
    expect(rfbs[0]._qemuExtKeyEventSupported).toBe(true);
    find(app, "Clavier : position physique")?.click();
    expect(rfbs[0]._qemuExtKeyEventSupported).toBe(false);
    bridge.emit(IPC.evConsoleEnd, bridge.calls(IPC.consoleVncStart)[0]?.[1], null);
    find(app, "Reconnecter")?.click();
    await flush();
    expect(masks(rfbs[1])).toBeTruthy();
    r_set(rfbs[1], true);
    expect(rfbs[1]._qemuExtKeyEventSupported).toBe(false);
  });

  it("pagehide stops the session", async () => {
    const { bridge } = await setup();
    const id = bridge.calls(IPC.consoleVncStart)[0]?.[1];
    window.dispatchEvent(new Event("pagehide"));
    expect(rfbs[0].disconnected).toBe(true);
    expect(bridge.calls(IPC.consoleStop)).toEqual([[IPC.consoleStop, id]]);
  });

  it("offers Reconnecter when the start fails", async () => {
    const bridge = new FakeBridge();
    bridge.start = async () => {
      throw new Error("Proxmox injoignable");
    };
    const app = document.createElement("div");
    document.body.append(app);
    await mountConsole(app, bridge as never);
    await flush();
    expect(rfbs).toHaveLength(0);
    expect(find(app, "Reconnecter")?.hidden).toBe(false);
  });

  it("keeps the authentication failure message and never shows the password", async () => {
    const { app } = await setup();
    rfbs[0].emit("securityfailure", { reason: "refus" });
    rfbs[0].emit("disconnect", { clean: false });
    expect(app.textContent).toContain("Échec d’authentification : refus");
    expect(app.textContent).not.toContain("pw");
    expect(find(app, "Reconnecter")?.hidden).toBe(false);
  });

  it("reports an unclean disconnect as a lost connection", async () => {
    const { app } = await setup();
    rfbs[0].emit("disconnect", { clean: false });
    expect(app.textContent).toContain("Connexion perdue");
  });
});
