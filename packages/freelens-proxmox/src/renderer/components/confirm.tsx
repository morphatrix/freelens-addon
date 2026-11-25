import { Renderer } from "@freelensapp/extensions";
import { actionLabel } from "../format";

import type { GuestAction, PveResource } from "../../common/types";

/** The question asked before a destructive action. */
export function confirmMessage(r: PveResource, act: GuestAction): string {
  return `${actionLabel(act)} ${r.type} ${r.vmid} (${r.name}) ?`;
}

export function confirmAction(
  r: PveResource,
  act: GuestAction,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: confirmMessage(r, act),
    labelOk: actionLabel(act),
    ok: run,
    cancel: onDismiss,
  });
}

export type SnapshotOp = "rollback" | "delete";

const guestLabel = (r: PveResource) => `${r.type} ${r.vmid} (${r.name})`;

/** The question asked before a rollback or the deletion of a snapshot. */
export function snapshotConfirmMessage(r: PveResource, op: SnapshotOp, snapshot: string): string {
  return op === "rollback"
    ? `Revenir au snapshot ${snapshot} de ${guestLabel(r)} ? L'état actuel sera perdu.`
    : `Supprimer le snapshot ${snapshot} de ${guestLabel(r)} ?`;
}

export function confirmSnapshot(
  r: PveResource,
  op: SnapshotOp,
  snapshot: string,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: snapshotConfirmMessage(r, op, snapshot),
    labelOk: op === "rollback" ? "Revenir" : "Supprimer",
    ok: run,
    cancel: onDismiss,
  });
}
