import { moRefType } from "../common/inventory";
import { IPC } from "../common/types";
import { isMoRef, isSessionId, MAX_FRAME_BYTES } from "../common/validate";
import { acquireWebmksTicket, openWebmks } from "./vim/webmks";

import type { WebSocket } from "ws";

import type { VimSession } from "./vim/session";
import type { TlsOptions } from "./vim/tls";
import type { WebmksTicket } from "./vim/webmks";

/** What the manager uses of a host's VimSession. */
export type ConsoleSession = Pick<VimSession, "call" | "loginBlocked">;

export interface ConsoleManagerDeps {
  /** The host's session, or undefined for an unknown host. */
  session: (hostId: string) => ConsoleSession | undefined | Promise<ConsoleSession | undefined>;
  /** The host's TLS options (extraCa), or undefined for an unknown host. */
  tls: (hostId: string) => TlsOptions | undefined;
  emit: (channel: string, ...args: unknown[]) => void;
  /** Opens the WebSocket to the ESXi (tests); openWebmks by default. */
  open?: (t: WebmksTicket, tls: TlsOptions) => Promise<WebSocket>;
}

/** Where the frames and the end of one session go; deps.emit (broadcast) by default. */
export type ConsoleSink = (channel: string, ...args: unknown[]) => void;

/** The part of an Electron webContents the manager listens to; anything with on and removeListener fits. */
export interface ConsoleOwner {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

const STOPPED = "session arretee";
const REPLACED = "console ouverte dans un autre onglet";
const DEACTIVATED = "extension desactivee";
const WS_OPEN = 1;

interface Session {
  hostId: string;
  key: string;
  ws: WebSocket;
}

interface Pending {
  hostId: string;
  key: string;
  cancelled: boolean;
  /** Set when main, not the renderer, cancelled the start: the start fails with it. */
  reason?: string;
}

interface OwnerEntry {
  ids: Set<string>;
  listeners: [string, (...args: any[]) => void][];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const vmKey = (hostId: string, vmId: string): string => `${hostId}\n${vmId}`;

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.alloc(0);
}

/**
 * webmks consoles of VMs: main acquires the ticket and owns the WebSocket to the ESXi, the renderer gets only the
 * RFB frames. One console per VM: a new start for the same VM closes the previous one.
 */
export class ConsoleManager {
  private readonly sessions = new Map<string, Session>();
  /** Starts in flight; a stop that arrives meanwhile marks them cancelled. */
  private readonly pending = new Map<string, Pending>();
  /** One set of listeners per webContents, not per session. */
  private readonly owners = new Map<ConsoleOwner, OwnerEntry>();
  private readonly ownerOf = new Map<string, ConsoleOwner>();
  /** Sessions that have their own sink; the others use deps.emit. */
  private readonly sinkOf = new Map<string, ConsoleSink>();

  constructor(private readonly deps: ConsoleManagerDeps) {}

  async start(owner: ConsoleOwner, id: string, hostId: string, vmId: string, sink?: ConsoleSink): Promise<void> {
    if (!isSessionId(id)) throw new Error("identifiant de session invalide");
    if (typeof hostId !== "string" || !this.deps.tls(hostId)) throw new Error("hote inconnu");
    if (!isMoRef(vmId) || moRefType(vmId) !== "VirtualMachine") throw new Error("vm invalide");
    if (this.sessions.has(id) || this.pending.has(id)) throw new Error("identifiant de session deja utilise");
    const key = vmKey(hostId, vmId);
    // Only one start per VM at a time; the console already open stays until the new one is open.
    for (const other of this.pending.values()) if (other.key === key) this.cancel(other, REPLACED);
    const p: Pending = { hostId, key, cancelled: false };
    this.pending.set(id, p);
    this.bind(id, owner);
    if (sink) this.sinkOf.set(id, sink);
    try {
      const session = await this.deps.session(hostId);
      const tls = this.deps.tls(hostId);
      if (!session || !tls) throw new Error("hote inconnu");
      if (p.cancelled) throw this.cancelled(p);
      if (session.loginBlocked) throw new Error("connexion bloquee");
      const ticket = await acquireWebmksTicket(session, vmId);
      if (p.cancelled) throw this.cancelled(p);
      const ws = await (this.deps.open ?? openWebmks)(ticket, tls);
      const s: Session = { hostId, key, ws };
      this.attach(id, s);
      if (p.cancelled) {
        this.finish(s);
        throw this.cancelled(p);
      }
      for (const [other, o] of [...this.sessions]) if (o.key === key) this.end(other, REPLACED);
      this.sessions.set(id, s);
    } catch (e) {
      // Once cancelled, the reason of the cancellation is what the caller is told, not a later network error.
      throw p.cancelled ? this.cancelled(p) : e;
    } finally {
      this.pending.delete(id);
      if (!this.sessions.has(id)) this.unbind(id);
    }
  }

  /** With owner (IPC), a frame from another webContents than the one that started the session is ignored. */
  send(id: string, data: Uint8Array, owner?: ConsoleOwner): void {
    const s = this.sessions.get(id);
    if (!s || !this.ownedBy(id, owner)) return;
    if (!(data instanceof Uint8Array)) throw new Error("trame invalide");
    if (data.byteLength > MAX_FRAME_BYTES) throw new Error("trame trop grande");
    if (s.ws.readyState === WS_OPEN) s.ws.send(data);
  }

  /**
   * Local stop: the view that asked for it is gone, nothing is emitted. With owner (IPC), a stop from another
   * webContents than the one that started the session does nothing.
   */
  stop(id: string, owner?: ConsoleOwner): void {
    if (!this.ownedBy(id, owner)) return;
    const p = this.pending.get(id);
    if (p) p.cancelled = true;
    const s = this.sessions.get(id);
    if (!s) return;
    this.forget(id);
    this.finish(s);
  }

  /** The host was deleted, edited or blocked: its views are still open, so each one is told why it ended. */
  stopHost(hostId: string, reason: string): void {
    for (const p of this.pending.values()) if (p.hostId === hostId) this.cancel(p, reason);
    for (const [id, s] of [...this.sessions]) if (s.hostId === hostId) this.end(id, reason);
  }

  stopAll(reason: string = DEACTIVATED): void {
    for (const p of this.pending.values()) this.cancel(p, reason);
    for (const id of [...this.sessions.keys()]) this.end(id, reason);
  }

  /** The renderer behind these sessions is gone or reloaded: nobody is left to tell. */
  private stopOwner(owner: ConsoleOwner): void {
    const entry = this.owners.get(owner);
    if (!entry) return;
    for (const id of [...entry.ids]) this.stop(id);
  }

  private ownedBy(id: string, owner: ConsoleOwner | undefined): boolean {
    return owner === undefined || this.ownerOf.get(id) === owner;
  }

  private cancel(p: Pending, reason: string): void {
    if (p.cancelled) return;
    p.cancelled = true;
    p.reason = reason;
  }

  private cancelled(p: Pending): Error {
    return new Error(p.reason ?? STOPPED);
  }

  private bind(id: string, owner: ConsoleOwner): void {
    let entry = this.owners.get(owner);
    if (!entry) {
      const stopAll = () => this.stopOwner(owner);
      // A main-frame navigation (reload included) drops the page and its React cleanups without running them.
      const onNavigate = (...args: any[]) => {
        const first = args[0];
        const details = typeof first === "object" && first !== null && "isMainFrame" in first ? first : undefined;
        const isMainFrame = details ? details.isMainFrame : args[3];
        const sameDocument = details ? details.isSameDocument : args[2];
        if (isMainFrame !== false && !sameDocument) stopAll();
      };
      entry = {
        ids: new Set(),
        listeners: [
          ["destroyed", stopAll],
          ["render-process-gone", stopAll],
          ["did-start-navigation", onNavigate],
        ],
      };
      for (const [ev, fn] of entry.listeners) owner.on(ev, fn);
      this.owners.set(owner, entry);
    }
    entry.ids.add(id);
    this.ownerOf.set(id, owner);
  }

  /** The id left the manager: its webContents loses its listeners once no session of it remains. */
  private unbind(id: string): void {
    const owner = this.ownerOf.get(id);
    if (!owner) return;
    this.ownerOf.delete(id);
    this.sinkOf.delete(id);
    const entry = this.owners.get(owner);
    if (!entry) return;
    entry.ids.delete(id);
    if (entry.ids.size > 0) return;
    this.owners.delete(owner);
    for (const [ev, fn] of entry.listeners) owner.removeListener(ev, fn);
  }

  /** Handlers go on right after open; they act only while the session is the current one. */
  private attach(id: string, s: Session): void {
    const current = () => this.sessions.get(id) === s;
    s.ws.on("message", (data: unknown) => {
      if (!current()) return;
      const buf = toBuffer(data);
      if (buf.length) this.emitTo(id, IPC.evConsoleBinary, id, new Uint8Array(buf));
    });
    s.ws.on("error", (e: Error) => {
      if (current()) this.end(id, messageOf(e));
    });
    s.ws.on("close", () => {
      if (current()) this.end(id, null);
    });
  }

  private finish(s: Session): void {
    try {
      s.ws.close();
    } catch {
      // Already closing.
    }
  }

  private forget(id: string): void {
    this.sessions.delete(id);
    this.unbind(id);
  }

  private end(id: string, reason: string | null): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const sink = this.sinkOf.get(id);
    this.forget(id);
    this.finish(s);
    (sink ?? this.deps.emit)(IPC.evConsoleEnd, id, reason);
  }

  private emitTo(id: string, channel: string, ...args: unknown[]): void {
    (this.sinkOf.get(id) ?? this.deps.emit)(channel, ...args);
  }
}
