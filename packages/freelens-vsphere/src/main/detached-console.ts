import { join } from "node:path";
import {
  detachedEventChannel,
  detachedFullScreenChannel,
  detachedInitChannel,
  detachedInvokeChannel,
} from "../common/detached";
import { IPC } from "../common/types";
import { isSessionId } from "../common/validate";

import type { ConsoleVm } from "./console-window";
import type { ConsoleOwner, ConsoleSink } from "./consoles";

type Listener = (...args: any[]) => void;

const REFUSED = "console detachee : cible refusee";
const PARTITION = "persist:freelens-vsphere-console";
const WIDTH = 1100;
const HEIGHT = 760;

/** The part of an Electron webContents of a detached window that main uses. */
export interface DetachedWebContents extends ConsoleOwner {
  readonly id: number;
  send(channel: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
}

/** The part of an Electron BrowserWindow of a detached window that main uses. */
export interface DetachedBrowserWindow {
  readonly webContents: DetachedWebContents;
  on(event: "closed", listener: () => void): unknown;
  once(event: "ready-to-show", listener: () => void): unknown;
  loadFile(path: string): Promise<void>;
  show(): void;
  focus(): void;
  isMinimized(): boolean;
  restore(): void;
  close(): void;
  isDestroyed(): boolean;
  setFullScreen(flag: boolean): void;
}

export interface DetachedWindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  title: string;
  show: false;
  backgroundColor: string;
  webPreferences: {
    preload: string;
    contextIsolation: true;
    sandbox: true;
    nodeIntegration: false;
    spellcheck: false;
    partition: string;
  };
}

/** The part of an Electron session of the detached partition that main uses. */
export interface DetachedSession {
  setPermissionRequestHandler(
    handler: ((wc: any, permission: string, callback: (g: boolean) => void) => void) | null,
  ): void;
  setPermissionCheckHandler(handler: ((wc: any, permission: string) => boolean) | null): void;
  on(event: "will-download", listener: Listener): unknown;
}

export interface DetachedIpcMain {
  handle(channel: string, listener: (event: { sender: { id: number } }, ...args: any[]) => unknown): void;
  removeHandler(channel: string): void;
}

/** The Electron pieces, loaded when the first window opens. */
export interface DetachedElectron {
  BrowserWindow: new (opts: DetachedWindowOptions) => DetachedBrowserWindow;
  ipcMain: DetachedIpcMain;
  fromPartition: (partition: string) => DetachedSession;
}

export interface DetachedConsolesDeps {
  electron: () => Promise<DetachedElectron>;
  consoles: {
    start(owner: ConsoleOwner, id: string, hostId: string, vmId: string, sink?: ConsoleSink): Promise<void>;
    send(id: string, data: Uint8Array, owner?: ConsoleOwner): void;
    stop(id: string, owner?: ConsoleOwner): void;
  };
  /** Directory of dist/main.js, which holds console.html and console-preload.cjs. */
  dir: string;
}

interface Binding {
  hostId: string;
  vmId: string;
  vmName: string;
  win: DetachedBrowserWindow;
  wc: DetachedWebContents;
  sessions: Set<string>;
  closed: boolean;
}

/** Detached console windows: one per (host, VM), each bound to its VM and served by one private IPC channel. */
export class DetachedConsoles {
  private readonly byKey = new Map<string, Binding>();
  private readonly bySender = new Map<number, Binding>();
  private electron?: DetachedElectron;
  private handling = false;
  private configured = false;

  constructor(private readonly deps: DetachedConsolesDeps) {}

  async open(host: { id: string }, vm: ConsoleVm): Promise<void> {
    const key = `${host.id}\n${vm.id}`;
    const existing = this.byKey.get(key);
    if (existing) return this.focus(existing);
    const electron = (this.electron ??= await this.deps.electron());
    // Another open may have created the window while Electron loaded.
    const raced = this.byKey.get(key);
    if (raced) return this.focus(raced);
    this.ensureHandler(electron);
    this.configure(electron);
    const win = new electron.BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      minWidth: 480,
      minHeight: 360,
      title: `Console : ${vm.name}`,
      show: false,
      backgroundColor: "#1e1e1e",
      webPreferences: {
        preload: join(this.deps.dir, "console-preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        partition: PARTITION,
      },
    });
    const wc = win.webContents;
    const wcId = wc.id;
    const binding: Binding = {
      hostId: host.id,
      vmId: vm.id,
      vmName: vm.name,
      win,
      wc,
      sessions: new Set(),
      closed: false,
    };
    this.byKey.set(key, binding);
    this.bySender.set(wcId, binding);
    win.on("closed", () => {
      binding.closed = true;
      if (this.byKey.get(key) === binding) this.byKey.delete(key);
      if (this.bySender.get(wcId) === binding) this.bySender.delete(wcId);
      this.stopSessions(binding);
    });
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event: { preventDefault(): void }) => event.preventDefault());
    wc.on("will-redirect", (event: { preventDefault(): void }) => event.preventDefault());
    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) win.show();
    });
    try {
      await win.loadFile(join(this.deps.dir, "console.html"));
    } catch (e) {
      try {
        win.close();
      } catch {
        // Already destroyed.
      }
      throw e;
    }
  }

  /** Closes the windows of the host, or all of them, and with all of them the IPC handler, without hostId. */
  close(hostId?: string): void {
    for (const b of [...this.byKey.values()]) {
      if (hostId !== undefined && b.hostId !== hostId) continue;
      this.stopSessions(b);
      try {
        b.win.close();
      } catch {
        // Already destroyed.
      }
    }
    if (hostId === undefined && this.handling) {
      this.electron?.ipcMain.removeHandler(detachedInvokeChannel);
      this.handling = false;
    }
  }

  private focus(b: Binding): void {
    if (b.win.isDestroyed()) return;
    if (b.win.isMinimized()) b.win.restore();
    b.win.focus();
  }

  private stopSessions(b: Binding): void {
    for (const id of [...b.sessions]) this.deps.consoles.stop(id, b.wc);
    b.sessions.clear();
  }

  private configure(electron: DetachedElectron): void {
    if (this.configured) return;
    this.configured = true;
    const ses = electron.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on("will-download", (event: { preventDefault(): void }) => event.preventDefault());
  }

  private ensureHandler(electron: DetachedElectron): void {
    if (this.handling) return;
    electron.ipcMain.removeHandler(detachedInvokeChannel);
    electron.ipcMain.handle(detachedInvokeChannel, (event, channel: unknown, ...args: unknown[]) =>
      this.dispatch(event.sender.id, channel, args),
    );
    this.handling = true;
  }

  private async dispatch(senderId: number, channel: unknown, args: unknown[]): Promise<unknown> {
    const b = this.bySender.get(senderId);
    if (!b || b.closed) throw new Error(REFUSED);
    switch (channel) {
      case detachedInitChannel:
        return { hostId: b.hostId, vmId: b.vmId, vmName: b.vmName };
      case detachedFullScreenChannel:
        if (!b.win.isDestroyed()) b.win.setFullScreen(args[0] === true);
        return undefined;
      case IPC.consoleStart: {
        const [id, hostId, vmId] = args;
        if (!isSessionId(id) || hostId !== b.hostId || vmId !== b.vmId) throw new Error(REFUSED);
        const sink: ConsoleSink = (ch, ...rest) => {
          if (!b.wc.isDestroyed()) b.wc.send(detachedEventChannel, ch, ...rest);
        };
        b.sessions.add(id);
        try {
          await this.deps.consoles.start(b.wc, id, b.hostId, b.vmId, sink);
        } catch (e) {
          b.sessions.delete(id);
          throw e;
        }
        // The window closed while the start was in flight: nobody is left to show the console.
        if (b.closed || b.wc.isDestroyed()) {
          b.sessions.delete(id);
          this.deps.consoles.stop(id, b.wc);
        }
        return undefined;
      }
      case IPC.consoleSend: {
        const [id, data] = args;
        if (!isSessionId(id) || !b.sessions.has(id)) throw new Error(REFUSED);
        this.deps.consoles.send(id, data as Uint8Array, b.wc);
        return undefined;
      }
      case IPC.consoleStop: {
        const [id] = args;
        if (!isSessionId(id) || !b.sessions.has(id)) throw new Error(REFUSED);
        b.sessions.delete(id);
        this.deps.consoles.stop(id, b.wc);
        return undefined;
      }
      default:
        throw new Error(REFUSED);
    }
  }
}
