import { IPC } from "../common/types";
import { errorMessage } from "./format";

import type { VncKind, VncStart } from "../common/types";
import type { IpcLike } from "./store";

/**
 * One console session (node shell or VNC). The listeners are registered before the start call so
 * that no output is missed; they are removed on stop, on the end event and after a failed start.
 * The VNC password is handed to the caller and never kept here.
 */
export class ConsoleSession {
  readonly id = crypto.randomUUID();
  private disposers: (() => void)[] = [];
  private closed = false;

  constructor(
    private readonly ipc: IpcLike,
    private readonly hostId: string,
    private readonly node: string,
    private readonly onData: (data: string) => void,
    private readonly onBinary: (data: Uint8Array) => void,
    private readonly onEnd: (error?: string) => void,
  ) {}

  async startTerm(cols: number, rows: number): Promise<void> {
    if (this.closed) return;
    this.listen();
    try {
      await this.ipc.invoke(IPC.consoleTermStart, this.id, this.hostId, this.node, cols, rows);
    } catch (e) {
      this.fail(e);
    }
  }

  /** Resolves to the RFB password. A failed start reports through onEnd and rejects. */
  async startVnc(kind: VncKind, vmid: number): Promise<string> {
    if (this.closed) throw new Error("session fermée");
    this.listen();
    try {
      const res = (await this.ipc.invoke(IPC.consoleVncStart, this.id, this.hostId, this.node, kind, vmid)) as VncStart;
      return res.password;
    } catch (e) {
      this.fail(e);
      throw e;
    }
  }

  input(data: string): void {
    if (this.closed) return;
    this.ipc.invoke(IPC.consoleInput, this.id, data).catch(() => undefined);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    this.ipc.invoke(IPC.consoleResize, this.id, cols, rows).catch(() => undefined);
  }

  send(data: Uint8Array): void {
    if (this.closed) return;
    this.ipc.invoke(IPC.consoleSend, this.id, data).catch(() => undefined);
  }

  /** Idempotent. Main closes the websocket and releases the session. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.removeListeners();
    try {
      await this.ipc.invoke(IPC.consoleStop, this.id);
    } catch {
      // The session is gone from main already, or main is.
    }
  }

  private listen(): void {
    this.disposers = [
      this.ipc.listen(IPC.evConsoleData, (_e, id: string, data: string) => {
        if (id !== this.id || this.closed) return;
        this.onData(data);
      }),
      this.ipc.listen(IPC.evConsoleBinary, (_e, id: string, data: Uint8Array) => {
        if (id !== this.id || this.closed) return;
        this.onBinary(data);
      }),
      this.ipc.listen(IPC.evConsoleEnd, (_e, id: string, error?: string) => {
        if (id !== this.id || this.closed) return;
        // Main has released the session already: nothing to stop.
        this.closed = true;
        this.removeListeners();
        this.onEnd(error);
      }),
    ];
  }

  private fail(e: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.removeListeners();
    this.onEnd(errorMessage(e));
  }

  private removeListeners(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
  }
}
