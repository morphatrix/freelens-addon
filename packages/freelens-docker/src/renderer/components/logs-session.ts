import { IPC } from "../../common/types";
import { errorMessage } from "../format";

import type { IpcLike } from "../store";
import type { LogsBuffer } from "./logs-buffer";

export interface LogsOptions {
  tail: number;
  timestamps: boolean;
}

/**
 * One log stream. The listeners are registered before logsStart so that no chunk is missed, and
 * stop() removes them whatever happens: a session never outlives the view that owns it.
 */
export class LogsSession {
  readonly id = crypto.randomUUID();
  private disposers: (() => void)[] = [];
  private stopped = false;

  constructor(
    private readonly ipc: IpcLike,
    private readonly hostId: string,
    private readonly containerId: string,
    private readonly opts: LogsOptions,
    private readonly buffer: LogsBuffer,
    private readonly onData: () => void,
    private readonly onEnd: (error?: string) => void,
  ) {}

  async start(): Promise<void> {
    this.disposers = [
      this.ipc.listen(IPC.evSessionData, (_e, id: string, data: string) => {
        if (id !== this.id || this.stopped) return;
        this.buffer.append(data);
        this.onData();
      }),
      this.ipc.listen(IPC.evSessionEnd, (_e, id: string, error?: string) => {
        if (id !== this.id || this.stopped) return;
        this.onEnd(error);
      }),
    ];
    try {
      await this.ipc.invoke(IPC.logsStart, this.id, this.hostId, this.containerId, this.opts);
    } catch (e) {
      if (this.stopped) return;
      this.removeListeners();
      this.onEnd(errorMessage(e));
    }
  }

  /** Idempotent. Main ends the stream and releases its SSH channel. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.removeListeners();
    try {
      await this.ipc.invoke(IPC.logsStop, this.id);
    } catch {
      // The session is gone from main already, or main is.
    }
  }

  private removeListeners(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
  }
}
