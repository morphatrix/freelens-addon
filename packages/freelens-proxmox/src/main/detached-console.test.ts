import { describe, expect, it, vi } from "vitest";
import {
  detachedEventChannel,
  detachedFullScreenChannel,
  detachedInitChannel,
  detachedInvokeChannel,
} from "../common/detached";
import { IPC } from "../common/types";
import { DetachedConsoles } from "./detached-console";

import type { DetachedElectron, DetachedWindowOptions } from "./detached-console";

type Listener = (...a: any[]) => void;

const HOST = "11111111-1111-4111-8111-111111111111";
const HOST2 = "22222222-2222-4222-8222-222222222222";
const SID = "0f0e0d0c-0b0a-4909-8807-060504030201";

function setup() {
  const state = { failLoad: false };
  const windows: FakeWindow[] = [];
  let nextId = 1;
  class FakeWebContents {
    id = nextId++;
    destroyed = false;
    listeners = new Map<string, Listener[]>();
    send = vi.fn();
    setWindowOpenHandler = vi.fn();
    on(ev: string, fn: Listener) {
      this.listeners.set(ev, [...(this.listeners.get(ev) ?? []), fn]);
      return this;
    }
    removeListener() {
      return this;
    }
    isDestroyed() {
      return this.destroyed;
    }
  }
  class FakeWindow {
    webContents = new FakeWebContents();
    handlers = new Map<string, Listener>();
    destroyed = false;
    minimized = false;
    constructor(public opts: DetachedWindowOptions) {
      windows.push(this);
    }
    on(ev: string, fn: Listener) {
      this.handlers.set(ev, fn);
    }
    once(ev: string, fn: Listener) {
      this.handlers.set(ev, fn);
    }
    loadFile = vi.fn(async () => {
      if (state.failLoad) throw new Error("boom");
    });
    show = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    isMinimized() {
      return this.minimized;
    }
    isDestroyed() {
      return this.destroyed;
    }
    setFullScreen = vi.fn();
    close = vi.fn(() => {
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.handlers.get("closed")?.();
    });
  }
  let handler: ((e: { sender: { id: number } }, ...a: any[]) => unknown) | undefined;
  const ipcMain = {
    handle: vi.fn((_c: string, fn: any) => {
      handler = fn;
    }),
    removeHandler: vi.fn(),
  };
  const session = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
  };
  const electron: DetachedElectron = {
    BrowserWindow: FakeWindow as never,
    ipcMain,
    fromPartition: vi.fn(() => session),
  };
  const consoles = {
    startVnc: vi.fn(async (..._a: any[]) => ({ password: "pw" })),
    send: vi.fn(),
    stop: vi.fn(),
  };
  const emit = vi.fn();
  const d = new DetachedConsoles({ electron: async () => electron, consoles, dir: "/dist" });
  const call = (win: FakeWindow | number, ...args: unknown[]) =>
    handler!({ sender: { id: typeof win === "number" ? win : win.webContents.id } }, ...args);
  return { state, d, windows, ipcMain, session, consoles, emit, call, electron };
}

const vm = { node: "pve1", kind: "qemu" as const, vmid: 101, name: "web" };

describe("DetachedConsoles", () => {
  it("opens one bound window with the guarded webPreferences", async () => {
    const { d, windows, ipcMain, session } = setup();
    await d.open({ id: HOST }, vm);
    expect(windows).toHaveLength(1);
    const w = windows[0]!;
    expect(w.opts).toMatchObject({
      width: 1100,
      height: 760,
      minWidth: 480,
      minHeight: 360,
      title: "Console : web",
      show: false,
      backgroundColor: "#1e1e1e",
      webPreferences: {
        preload: "/dist/console-preload.cjs",
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        partition: "persist:freelens-proxmox-console",
      },
    });
    expect(w.loadFile).toHaveBeenCalledWith("/dist/console.html");
    expect(ipcMain.handle).toHaveBeenCalledWith(detachedInvokeChannel, expect.any(Function));
    expect(session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(session.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    const cb = vi.fn();
    session.setPermissionRequestHandler.mock.calls[0]![0](null, "media", cb);
    expect(cb).toHaveBeenCalledWith(false);
    expect(session.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
    const prevent = vi.fn();
    session.on.mock.calls[0]![1]({ preventDefault: prevent });
    expect(prevent).toHaveBeenCalled();
    expect(w.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: "deny" });
    for (const ev of ["will-navigate", "will-redirect"]) {
      const p = vi.fn();
      w.webContents.listeners.get(ev)![0]!({ preventDefault: p });
      expect(p).toHaveBeenCalled();
    }
    w.handlers.get("ready-to-show")!();
    expect(w.show).toHaveBeenCalled();
  });

  it("focuses the existing window for the same VM, opens another for another host", async () => {
    const { d, windows, ipcMain } = setup();
    await d.open({ id: HOST }, vm);
    windows[0]!.minimized = true;
    await d.open({ id: HOST }, vm);
    expect(windows).toHaveLength(1);
    expect(windows[0]!.restore).toHaveBeenCalled();
    expect(windows[0]!.focus).toHaveBeenCalled();
    await d.open({ id: HOST2 }, vm);
    await d.open({ id: HOST }, { ...vm, vmid: 102 });
    await d.open({ id: HOST }, { ...vm, kind: "lxc" });
    expect(windows).toHaveLength(4);
    expect(ipcMain.handle).toHaveBeenCalledTimes(1);
  });

  it("opens a single window for two simultaneous opens", async () => {
    const { d, windows } = setup();
    await Promise.all([d.open({ id: HOST }, vm), d.open({ id: HOST }, vm)]);
    expect(windows).toHaveLength(1);
  });

  it("serves init with the binding and refuses unknown senders", async () => {
    const { d, windows, call } = setup();
    await d.open({ id: HOST }, vm);
    expect(await call(windows[0]!, detachedInitChannel)).toEqual({
      hostId: HOST,
      node: "pve1",
      kind: "qemu",
      vmid: 101,
      name: "web",
    });
    await expect(call(999, detachedInitChannel)).rejects.toThrow("console detachee : cible refusee");
    await expect(call(windows[0]!, "other")).rejects.toThrow("console detachee : cible refusee");
  });

  it("starts only the bound guest, returns the password, with a sink to the window and never the broadcast", async () => {
    const { d, windows, call, consoles, emit } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    const bad = [
      [SID, HOST, "pve2", "qemu", 101],
      [SID, HOST, "pve1", "lxc", 101],
      [SID, HOST, "pve1", "qemu", 102],
      [SID, HOST2, "pve1", "qemu", 101],
      ["nope", HOST, "pve1", "qemu", 101],
      [SID, HOST, "pve1", "qemu", "101"],
    ];
    for (const args of bad) {
      await expect(call(w, IPC.consoleVncStart, ...args)).rejects.toThrow("console detachee : cible refusee");
    }
    await expect(call(w, IPC.consoleTermStart, SID, HOST, "pve1", 80, 24)).rejects.toThrow("cible refusee");
    expect(consoles.startVnc).not.toHaveBeenCalled();
    expect(await call(w, IPC.consoleVncStart, SID, HOST, "pve1", "qemu", 101)).toEqual({ password: "pw" });
    const [id, hostId, node, kind, vmid, owner, sink] = consoles.startVnc.mock.calls[0]!;
    expect(owner).toBe(w.webContents);
    expect([id, hostId, node, kind, vmid]).toEqual([SID, HOST, "pve1", "qemu", 101]);
    sink(IPC.evConsoleBinary, SID, new Uint8Array([1]));
    expect(w.webContents.send).toHaveBeenCalledWith(
      detachedEventChannel,
      IPC.evConsoleBinary,
      SID,
      new Uint8Array([1]),
    );
    w.webContents.destroyed = true;
    sink(IPC.evConsoleEnd, SID);
    expect(w.webContents.send).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });

  it("does not keep the session when the start fails", async () => {
    const { d, windows, call, consoles } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    consoles.startVnc.mockRejectedValueOnce(new Error("hote inconnu"));
    await expect(call(w, IPC.consoleVncStart, SID, HOST, "pve1", "qemu", 101)).rejects.toThrow("hote inconnu");
    await expect(call(w, IPC.consoleSend, SID, new Uint8Array([1]))).rejects.toThrow("refusee");
  });

  it("routes send and stop with the window as owner, for its own sessions only", async () => {
    const { d, windows, call, consoles } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    await call(w, IPC.consoleVncStart, SID, HOST, "pve1", "qemu", 101);
    const data = new Uint8Array([1, 2]);
    await expect(call(w, IPC.consoleSend, SID, "text")).rejects.toThrow("refusee");
    await call(w, IPC.consoleSend, SID, data);
    expect(consoles.send).toHaveBeenCalledWith(SID, data, w.webContents);
    await expect(call(w, IPC.consoleSend, "0f0e0d0c-0b0a-4909-8807-060504030209", data)).rejects.toThrow("refusee");
    await call(w, IPC.consoleStop, SID);
    expect(consoles.stop).toHaveBeenCalledWith(SID, w.webContents);
  });

  it("serves fullscreen", async () => {
    const { d, windows, call } = setup();
    await d.open({ id: HOST }, vm);
    await call(windows[0]!, detachedFullScreenChannel, true);
    expect(windows[0]!.setFullScreen).toHaveBeenCalledWith(true);
    await call(windows[0]!, detachedFullScreenChannel, "x");
    expect(windows[0]!.setFullScreen).toHaveBeenLastCalledWith(false);
  });

  it("stops the session when the window closes", async () => {
    const { d, windows, call, consoles } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    await call(w, IPC.consoleVncStart, SID, HOST, "pve1", "qemu", 101);
    w.handlers.get("closed")!();
    expect(consoles.stop).toHaveBeenCalledWith(SID, w.webContents);
    await expect(call(w, detachedInitChannel)).rejects.toThrow("refusee");
  });

  it("does not read webContents.id when the window closes", async () => {
    const { d, windows } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    Object.defineProperty(w.webContents, "id", {
      get() {
        throw new Error("Object has been destroyed");
      },
    });
    expect(() => w.handlers.get("closed")!()).not.toThrow();
  });

  it("stops a session whose window closed during the start", async () => {
    const { d, windows, call, consoles } = setup();
    await d.open({ id: HOST }, vm);
    const w = windows[0]!;
    consoles.startVnc.mockImplementationOnce(async () => {
      w.handlers.get("closed")!();
      return { password: "pw" };
    });
    await expect(call(w, IPC.consoleVncStart, SID, HOST, "pve1", "qemu", 101)).rejects.toThrow("refusee");
    expect(consoles.stop).toHaveBeenCalledWith(SID, w.webContents);
  });

  it("close(hostId) closes that host only, close() closes all and removes the handler", async () => {
    const { d, windows, ipcMain } = setup();
    await d.open({ id: HOST }, vm);
    await d.open({ id: HOST2 }, vm);
    d.close(HOST);
    expect(windows[0]!.close).toHaveBeenCalled();
    expect(windows[1]!.close).not.toHaveBeenCalled();
    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(1);
    d.close();
    expect(windows[1]!.close).toHaveBeenCalled();
    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(2);
    await d.open({ id: HOST }, vm);
    expect(ipcMain.handle).toHaveBeenCalledTimes(2);
  });

  it("closes the window and rethrows when the page fails to load", async () => {
    const { d, windows, state } = setup();
    state.failLoad = true;
    await expect(d.open({ id: HOST }, vm)).rejects.toThrow("boom");
    expect(windows[0]!.close).toHaveBeenCalled();
    state.failLoad = false;
    await d.open({ id: HOST }, vm);
    expect(windows).toHaveLength(2);
  });
});
