import { IPC } from "../common/types";
import { isMoRef } from "../common/validate";
import { xmlEscape } from "../common/xml";
import { fetchSnapshots, snapshotIds } from "./vim/snapshots";

import type { SnapshotInfo } from "../common/types";
import type { XmlNode } from "../common/xml";
import type { VimCaller } from "./vim/inventory";

export interface SnapshotDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
  /** Wakes the watcher after a mutation. */
  refresh: () => void;
  taskRefOf: (resp: XmlNode) => string;
}

const MAX_SNAPSHOT_NAME = 80;
const MAX_SNAPSHOT_DESCRIPTION = 512;
const NAME_REJECT = /[\u0000-\u001f\u007f-\u009f]/;
const DESCRIPTION_REJECT = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const vmRef = (id: unknown): string => {
  if (!isMoRef(id) || !id.startsWith("vm-")) throw new Error("identifiant de VM invalide");
  return id;
};
const nameOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length < 1 || v.length > MAX_SNAPSHOT_NAME || NAME_REJECT.test(v)) {
    throw new Error("nom de snapshot invalide");
  }
  return v;
};
const descriptionOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length > MAX_SNAPSHOT_DESCRIPTION || DESCRIPTION_REJECT.test(v)) {
    throw new Error("description de snapshot invalide");
  }
  return v;
};
const boolOf = (v: unknown): boolean => {
  if (typeof v !== "boolean") throw new Error("booleen invalide");
  return v;
};

const vmThis = (vmId: string): string => `<_this type="VirtualMachine">${xmlEscape(vmId)}</_this>`;
const snapThis = (id: string): string => `<_this type="VirtualMachineSnapshot">${xmlEscape(id)}</_this>`;

export function registerSnapshotHandlers(deps: SnapshotDeps): void {
  const { on, knownHost, sessions, refresh, taskRefOf } = deps;

  /** The snapshot must belong to the tree of this VM, read again just before the action. */
  const checkedSnapshot = async (s: VimCaller, vmId: string, snapId: unknown): Promise<string> => {
    if (!isMoRef(snapId) || !snapId.startsWith("snapshot-")) throw new Error("identifiant de snapshot invalide");
    const info = await fetchSnapshots(s, vmId);
    if (!snapshotIds(info.roots).has(snapId)) throw new Error("snapshot introuvable sur cette VM");
    return snapId;
  };

  on(IPC.snapshotList, async (hostId: string, vmId: string): Promise<SnapshotInfo> => {
    knownHost(hostId);
    vmRef(vmId);
    return fetchSnapshots(await sessions.get(hostId), vmId);
  });

  on(
    IPC.snapshotCreate,
    async (
      hostId: string,
      vmId: string,
      name: string,
      description: string,
      memory: boolean,
      quiesce: boolean,
    ): Promise<string> => {
      knownHost(hostId);
      vmRef(vmId);
      const n = nameOf(name);
      const d = descriptionOf(description);
      const m = boolOf(memory);
      const q = boolOf(quiesce);
      if (m && q) throw new Error("memoire et repos du systeme de fichiers incompatibles");
      const s = await sessions.get(hostId);
      const resp = await s.call(
        `<CreateSnapshot_Task>${vmThis(vmId)}<name>${xmlEscape(n)}</name><description>${xmlEscape(d)}</description>` +
          `<memory>${m}</memory><quiesce>${q}</quiesce></CreateSnapshot_Task>`,
      );
      refresh();
      return taskRefOf(resp);
    },
  );

  on(IPC.snapshotRevert, async (hostId: string, vmId: string, snapId: string): Promise<string> => {
    knownHost(hostId);
    vmRef(vmId);
    const s = await sessions.get(hostId);
    const id = await checkedSnapshot(s, vmId, snapId);
    const resp = await s.call(
      `<RevertToSnapshot_Task>${snapThis(id)}<suppressPowerOn>false</suppressPowerOn></RevertToSnapshot_Task>`,
    );
    refresh();
    return taskRefOf(resp);
  });

  on(
    IPC.snapshotRename,
    async (hostId: string, vmId: string, snapId: string, name: string, description: string): Promise<void> => {
      knownHost(hostId);
      vmRef(vmId);
      const n = nameOf(name);
      const d = descriptionOf(description);
      const s = await sessions.get(hostId);
      const id = await checkedSnapshot(s, vmId, snapId);
      await s.call(
        `<RenameSnapshot>${snapThis(id)}<name>${xmlEscape(n)}</name><description>${xmlEscape(d)}</description></RenameSnapshot>`,
      );
      refresh();
    },
  );

  on(
    IPC.snapshotRemove,
    async (hostId: string, vmId: string, snapId: string, removeChildren: boolean): Promise<string> => {
      knownHost(hostId);
      vmRef(vmId);
      const rc = boolOf(removeChildren);
      const s = await sessions.get(hostId);
      const id = await checkedSnapshot(s, vmId, snapId);
      const resp = await s.call(
        `<RemoveSnapshot_Task>${snapThis(id)}<removeChildren>${rc}</removeChildren><consolidate>true</consolidate></RemoveSnapshot_Task>`,
      );
      refresh();
      return taskRefOf(resp);
    },
  );

  on(IPC.snapshotRemoveAll, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRef(vmId);
    const s = await sessions.get(hostId);
    const resp = await s.call(
      `<RemoveAllSnapshots_Task>${vmThis(vmId)}<consolidate>true</consolidate></RemoveAllSnapshots_Task>`,
    );
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.snapshotConsolidate, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRef(vmId);
    const s = await sessions.get(hostId);
    const resp = await s.call(`<ConsolidateVMDisks_Task>${vmThis(vmId)}</ConsolidateVMDisks_Task>`);
    refresh();
    return taskRefOf(resp);
  });
}
