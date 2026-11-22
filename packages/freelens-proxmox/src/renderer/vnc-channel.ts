import { ConsoleSession } from "./console-session";

import type { VncKind } from "../common/types";
import type { IpcLike } from "./store";

export type VncReadyState = "connecting" | "open" | "closing" | "closed";

/**
 * Raw channel in the shape noVNC accepts in place of a WebSocket (binaryType, protocol, readyState,
 * send, close, onopen, onmessage, onclose, onerror), carried by a ConsoleSession. It does not import
 * noVNC. The RFB password is returned by start and never stored here.
 */
export class VncChannel {
  binaryType = "arraybuffer";
  protocol = "binary";
  readyState: VncReadyState = "connecting";
  onopen: ((e?: unknown) => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;

  private readonly session: ConsoleSession;

  constructor(ipc: IpcLike, hostId: string, node: string) {
    this.session = new ConsoleSession(
      ipc,
      hostId,
      node,
      () => undefined,
      (data) => {
        if (this.readyState !== "open") return;
        // Copy into a plain ArrayBuffer: the view may sit on a larger or shared buffer.
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        this.onmessage?.({ data: copy.buffer });
      },
      (error) => {
        if (this.readyState === "closed") return;
        if (error) this.onerror?.(error);
        this.finish(error ? 1011 : 1000, error ?? "", !error);
      },
    );
  }

  /** Starts the session. Resolves to the RFB password and opens the channel; rejects on failure. */
  async start(kind: VncKind, vmid: number): Promise<string> {
    const password = await this.session.startVnc(kind, vmid);
    if (this.readyState === "connecting") {
      this.readyState = "open";
      this.onopen?.();
    }
    return password;
  }

  send(data: ArrayBuffer | Uint8Array): void {
    if (this.readyState !== "open") return;
    this.session.send(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  close(): void {
    if (this.readyState === "closed" || this.readyState === "closing") return;
    this.readyState = "closing";
    void this.session.stop();
    this.finish(1000, "", true);
  }

  private finish(code: number, reason: string, wasClean: boolean): void {
    this.readyState = "closed";
    this.onclose?.({ code, reason, wasClean });
  }
}
