import { IPC } from "../../common/types";
import { errorMessage } from "../format";

import type { ExecOptions } from "../../common/types";
import type { IpcLike } from "../store";

/**
 * One interactive exec. The listeners are registered before execStart so that no output is
 * missed; they are removed on stop, on the end event and after a failed start, so a session never
 * outlives the tab that owns it.
 */
export class ExecSession {
  readonly id = crypto.randomUUID();
  private disposers: (() => void)[] = [];
  private closed = false;

  constructor(
    private readonly ipc: IpcLike,
    private readonly hostId: string,
    private readonly containerId: string,
    private readonly opts: ExecOptions,
    private readonly onData: (data: string) => void,
    private readonly onEnd: (error?: string) => void,
  ) {}

  async start(): Promise<void> {
    this.disposers = [
      this.ipc.listen(IPC.evSessionData, (_e, id: string, data: string) => {
        if (id !== this.id || this.closed) return;
        this.onData(data);
      }),
      this.ipc.listen(IPC.evSessionEnd, (_e, id: string, error?: string) => {
        if (id !== this.id || this.closed) return;
        // Main has released the session already: nothing to stop.
        this.closed = true;
        this.removeListeners();
        this.onEnd(error);
      }),
    ];
    try {
      await this.ipc.invoke(IPC.execStart, this.id, this.hostId, this.containerId, this.opts);
    } catch (e) {
      if (this.closed) return;
      this.closed = true;
      this.removeListeners();
      this.onEnd(errorMessage(e));
    }
  }

  input(data: string): void {
    if (this.closed) return;
    this.ipc.invoke(IPC.execInput, this.id, data).catch(() => undefined);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    this.ipc.invoke(IPC.execResize, this.id, cols, rows).catch(() => undefined);
  }

  /** Idempotent. Main ends the exec and releases its SSH channel. */
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.removeListeners();
    try {
      await this.ipc.invoke(IPC.execStop, this.id);
    } catch {
      // The session is gone from main already, or main is.
    }
  }

  private removeListeners(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
  }
}
