import { action, observable } from "mobx";
import { IPC } from "../common/types";

import type { TransferEvent } from "../common/types";
import type { Disposer, IpcLike } from "./store";

const MAX_LISTED = 20;

/** Uploads and downloads reported by main, kept for the life of the extension: views come and go, the list stays. */
const list = observable.box<TransferEvent[]>([], { deep: false });
const doneListeners = new Set<(ev: TransferEvent) => void>();

export const transfersList = (): TransferEvent[] => list.get();

export const findTransfer = (id: string): TransferEvent | undefined => list.get().find((t) => t.id === id);

const apply = action((ev: TransferEvent) => {
  const cur = list.get();
  const i = cur.findIndex((t) => t.id === ev.id);
  if (i < 0) {
    list.set([ev, ...cur].slice(0, MAX_LISTED));
    return;
  }
  const next = cur.slice();
  next[i] = ev;
  list.set(next);
});

export const clearFinishedTransfers = action(() => list.set(list.get().filter((t) => t.state === "running")));

export const resetTransfers = action(() => list.set([]));

/** Called when a transfer ends successfully; the callback comes back as its remover. */
export function onTransferDone(cb: (ev: TransferEvent) => void): Disposer {
  doneListeners.add(cb);
  return () => {
    doneListeners.delete(cb);
  };
}

/** The one listener of evTransfer; registered by the extension on activation, removed on deactivation. */
export function startTransferListener(ipc: IpcLike): Disposer {
  return ipc.listen(IPC.evTransfer, (_e, ev: TransferEvent) => {
    if (typeof ev !== "object" || ev === null || typeof ev.id !== "string") return;
    apply(ev);
    if (ev.state === "done") for (const cb of [...doneListeners]) cb(ev);
  });
}
