import type { PveTask } from "../common/types";

export const SNAPSHOT_TASK_TYPES = [
  "qmsnapshot",
  "qmrollback",
  "qmdelsnapshot",
  "vzsnapshot",
  "vzrollback",
  "vzdelsnapshot",
  // A restore with force replaces the configuration and drops the snapshots of the guest.
  "qmrestore",
  "vzrestore",
] as const;

export const BACKUP_TASK_TYPES = ["vzdump", "qmrestore", "vzrestore", "imgdel"] as const;

/**
 * Sorted UPIDs of the finished tasks of the given types for a guest (every guest when vmid is
 * undefined). A component refetches its data when the key changes.
 */
export function relatedTaskKey(tasks: PveTask[], vmid: number | undefined, types: readonly string[]): string {
  return tasks
    .filter((t) => t.endtime !== undefined && types.includes(t.type) && (vmid === undefined || t.id === String(vmid)))
    .map((t) => t.upid)
    .sort()
    .join(",");
}

/** Tasks that change the configuration of a guest or apply its pending changes. */
export const CONFIG_TASK_TYPES = [
  "qmconfig",
  "resize",
  "qmstart",
  "qmstop",
  "qmshutdown",
  "qmreboot",
  "qmreset",
  "qmsuspend",
  "qmresume",
  "vzstart",
  "vzstop",
  "vzshutdown",
  "vzreboot",
  "qmmove",
  "qmclone",
  "qmtemplate",
  "vztemplate",
  "qmrollback",
  "vzrollback",
  "qmrestore",
  "vzrestore",
] as const;
