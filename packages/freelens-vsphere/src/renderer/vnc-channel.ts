import { IPC } from "../common/types";
import { MAX_FRAME_BYTES } from "../common/validate";

import type { IpcLike } from "./store";

export type VncReadyState = "connecting" | "open" | "closing" | "closed";

/**
 * Raw channel in the shape noVNC accepts in place of a WebSocket (binaryType, protocol, readyState, send, close,
 * onopen, onmessage, onclose, onerror), carried by main's webmks console. It does not import noVNC. Main owns the
 * ticket and the WebSocket to the ESXi; this side only sees RFB frames. The listeners are registered before the start
 * call so that no frame is missed, and removed once the session ends either way.
 */
export class VncChannel {
  binaryType = "arraybuffer";
  protocol = "binary";
  readyState: VncReadyState = "connecting";
  onopen: ((e?: unknown) => void) | null = null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;

  /** Session id given to main; frames and end events of other sessions are ignored. */
  readonly id = crypto.randomUUID();
  private handler: ((e: { data: ArrayBuffer }) => void) | null = null;
  /** Frames that arrived before the channel was open or before a consumer was attached, in order. */
  private queue: ArrayBuffer[] = [];
  private disposers: (() => void)[] = [];
  /** No more stop to send: main released the session, or it was stopped already. */
  private released = false;

  get onmessage(): ((e: { data: ArrayBuffer }) => void) | null {
    return this.handler;
  }

  /** noVNC attaches after start resolved, so the queue is flushed once its constructor has returned. */
  set onmessage(fn: ((e: { data: ArrayBuffer }) => void) | null) {
    this.handler = fn;
    if (fn && this.queue.length > 0) queueMicrotask(() => this.flush());
  }

  /** onEnd gets main's reason (null for a plain close) when main ends the session, never after a local close. */
  constructor(
    private readonly ipc: IpcLike,
    private readonly hostId: string,
    private readonly vmId: string,
    private readonly onEnd?: (reason: string | null) => void,
  ) {}

  /** Starts the session and opens the channel; rejects with main's error after onerror and onclose. */
  async start(): Promise<void> {
    if (this.released) return;
    this.listen();
    try {
      await this.ipc.invoke(IPC.consoleStart, this.id, this.hostId, this.vmId);
    } catch (e) {
      if (!this.released) {
        this.release();
        this.onerror?.(e);
        this.finish(1011, e instanceof Error ? e.message : String(e), false);
      }
      throw e;
    }
    if (this.readyState === "connecting") {
      this.readyState = "open";
      this.onopen?.();
      this.flush();
    }
  }

  send(data: ArrayBuffer | Uint8Array): void {
    if (this.readyState !== "open") return;
    const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
    // Main refuses it anyway; noVNC never sends one this large.
    if (frame.byteLength > MAX_FRAME_BYTES) return;
    this.ipc.invoke(IPC.consoleSend, this.id, frame).catch(() => undefined);
  }

  close(): void {
    if (this.readyState === "closed" || this.readyState === "closing") return;
    this.readyState = "closing";
    if (!this.released) {
      this.release();
      this.ipc.invoke(IPC.consoleStop, this.id).catch(() => undefined);
    }
    this.finish(1000, "", true);
  }

  private listen(): void {
    this.disposers = [
      this.ipc.listen(IPC.evConsoleBinary, (_e, id: string, data: Uint8Array) => {
        if (id !== this.id || this.released) return;
        if (this.readyState === "closed" || this.readyState === "closing") return;
        // Copy into a plain ArrayBuffer: the view may sit on a larger or shared buffer.
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        this.queue.push(copy.buffer);
        this.flush();
      }),
      this.ipc.listen(IPC.evConsoleEnd, (_e, id: string, reason: string | null) => {
        if (id !== this.id || this.released) return;
        // Main has released the session already: nothing to stop.
        this.release();
        // Deliver main's reason first: noVNC dispatches disconnect synchronously from onclose, and the view keeps the
        // first reason it sees.
        this.onEnd?.(reason ?? null);
        if (this.readyState !== "closed") {
          if (reason) this.onerror?.(reason);
          this.finish(reason ? 1011 : 1000, reason ?? "", !reason);
        }
      }),
    ];
  }

  private release(): void {
    this.released = true;
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
  }

  /** Delivers queued frames in order, only while open and with a consumer attached. */
  private flush(): void {
    while (this.readyState === "open" && this.handler && this.queue.length > 0) {
      this.handler({ data: this.queue.shift()! });
    }
  }

  private finish(code: number, reason: string, wasClean: boolean): void {
    this.readyState = "closed";
    this.queue = [];
    this.onclose?.({ code, reason, wasClean });
  }
}
