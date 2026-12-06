import { join } from "node:path";
import {
  detachedEventChannel,
  detachedFullScreenChannel,
  detachedInitChannel,
  detachedInvokeChannel,
} from "../common/detached";
import { IPC } from "../common/types";
import { isNodeName, isVmid } from "../common/validate";
import { SESSION_ID_RE } from "./consoles";

import type { DetachedBinding } from "../common/detached";
import type { VncKind, VncStart } from "../common/types";
import type { ConsoleOwner, ConsoleSink } from "./consoles";

type Listener = (...args: any[]) => void;

const isSessionId = (v: unknown): v is string => typeof v === "string" && SESSION_ID_RE.test(v);

const REFUSED = "console detachee : cible refusee";
const PARTITION = "persist:freelens-proxmox-console";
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
    startVnc(
      id: string,
      hostId: string,
      node: string,
      kind: VncKind,
      vmid: number,
      owner?: ConsoleOwner,
      sink?: ConsoleSink,
    ): Promise<VncStart>;
    send(id: string, data: Uint8Array, owner?: ConsoleOwner): void;
    stop(id: string, owner?: ConsoleOwner): void;
  };
  /** Directory of dist/main.js, which holds console.html and console-preload.cjs. */
  dir: string;
}

interface Binding extends DetachedBinding {
  win: DetachedBrowserWindow;
  wc: DetachedWebContents;
  sessions: Set<string>;
  closed: boolean;
}

/** Detached VNC console windows: one per (host, node, kind, vmid), each bound to its guest and served by one private IPC channel. */
export class DetachedConsoles {
  private readonly byKey = new Map<string, Binding>();
  private readonly bySender = new Map<number, Binding>();
  private electron?: DetachedElectron;
  private handling = false;
  private configured = false;

  constructor(private readonly deps: DetachedConsolesDeps) {}

  async open(host: { id: string }, guest: { node: string; kind: VncKind; vmid: number; name: string }): Promise<void> {
    const key = `${host.id}\n${guest.node}\n${guest.kind}\n${guest.vmid}`;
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
      title: `Console : ${guest.name}`,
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
      node: guest.node,
      kind: guest.kind,
      vmid: guest.vmid,
      name: guest.name,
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
        return { hostId: b.hostId, node: b.node, kind: b.kind, vmid: b.vmid, name: b.name } satisfies DetachedBinding;
      case detachedFullScreenChannel:
        if (!b.win.isDestroyed()) b.win.setFullScreen(args[0] === true);
        return undefined;
      case IPC.consoleVncStart: {
        const [id, hostId, node, kind, vmid] = args;
        if (
          !isSessionId(id) ||
          hostId !== b.hostId ||
          node !== b.node ||
          kind !== b.kind ||
          vmid !== b.vmid ||
          !isNodeName(node) ||
          !isVmid(vmid)
        ) {
          throw new Error(REFUSED);
        }
        const sink: ConsoleSink = (ch, ...rest) => {
          if (!b.wc.isDestroyed()) b.wc.send(detachedEventChannel, ch, ...rest);
        };
        b.sessions.add(id);
        let started: VncStart;
        try {
          started = await this.deps.consoles.startVnc(id, b.hostId, b.node, b.kind, b.vmid, b.wc, sink);
        } catch (e) {
          b.sessions.delete(id);
          throw e;
        }
        // The window closed while the start was in flight: nobody is left to show the console.
        if (b.closed || b.wc.isDestroyed()) {
          b.sessions.delete(id);
          this.deps.consoles.stop(id, b.wc);
          throw new Error(REFUSED);
        }
        return started;
      }
      case IPC.consoleSend: {
        const [id, data] = args;
        if (!isSessionId(id) || !b.sessions.has(id)) throw new Error(REFUSED);
        if (!(data instanceof Uint8Array)) throw new Error(REFUSED);
        this.deps.consoles.send(id, data, b.wc);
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
