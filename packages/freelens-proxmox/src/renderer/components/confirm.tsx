import { Renderer } from "@freelensapp/extensions";
import { actionLabel } from "../format";

import type { GuestAction, PveResource } from "../../common/types";
import type { NetRisk } from "../storage-view";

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
    labelCancel: "Annuler",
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
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before deleting a backup archive. */
export function backupDeleteMessage(volid: string): string {
  return `Supprimer la sauvegarde ${volid} ? Cette opération est irréversible.`;
}

export function confirmBackupDelete(volid: string, run: () => void | Promise<void>, onDismiss?: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message: backupDeleteMessage(volid),
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

export interface RestoreSummary {
  volid: string;
  kind: "qemu" | "lxc";
  vmid: number;
  /** The guest that the restore replaces, when the target exists. */
  replaces?: { type: string; name: string } | undefined;
  force: boolean;
}

/** The summary shown before a restore: archive, target, and what is replaced. */
export function restoreConfirmMessage(s: RestoreSummary): string {
  const head = `Restaurer ${s.volid} vers ${s.kind} ${s.vmid} ?`;
  return s.force
    ? `${head} Le contenu de ${s.replaces?.type ?? s.kind} ${s.vmid} (${s.replaces?.name ?? "?"}) sera remplacé.`
    : head;
}

export function confirmRestore(s: RestoreSummary, run: () => void | Promise<void>, onDismiss?: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message: restoreConfirmMessage(s),
    labelOk: "Restaurer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before deleting a scheduled backup job. */
export function jobDeleteMessage(id: string, schedule: string): string {
  return `Supprimer le job de sauvegarde ${id} (${schedule}) ?`;
}

export function confirmJobDelete(
  id: string,
  schedule: string,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: jobDeleteMessage(id, schedule),
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before detaching a disk: the volume stays, as an unused disk. */
export function detachMessage(r: PveResource, key: string): string {
  return `Détacher ${key} de ${guestLabel(r)} ? Le volume reste conservé comme disque non utilisé.`;
}

export function confirmDetach(
  r: PveResource,
  key: string,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: detachMessage(r, key),
    labelOk: "Détacher",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before deleting an unused disk: the volume is destroyed. */
export function deleteUnusedMessage(r: PveResource, key: string, volume: string): string {
  return `Supprimer ${key} (${volume}) de ${guestLabel(r)} ? Volume détruit : cette opération est irréversible.`;
}

export function confirmDeleteUnused(
  r: PveResource,
  key: string,
  volume: string,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: deleteUnusedMessage(r, key, volume),
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before converting a guest to a template. */
export function templateMessage(r: PveResource): string {
  return `Convertir ${guestLabel(r)} en modèle ? Cette opération est irréversible.`;
}

export function confirmTemplate(r: PveResource, run: () => void | Promise<void>, onDismiss?: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message: templateMessage(r),
    labelOk: "Convertir",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before migrating a guest to another node. */
export function migrateMessage(r: PveResource, target: string, online: boolean): string {
  const how = online ? (r.type === "lxc" ? " avec redémarrage" : " à chaud") : "";
  return `Migrer ${guestLabel(r)} de ${r.node} vers ${target}${how} ?`;
}

export function confirmMigrate(
  r: PveResource,
  target: string,
  online: boolean,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: migrateMessage(r, target, online),
    labelOk: "Migrer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** True once the typed text is the vmid of the guest to destroy, spaces ignored. */
export const destroyTyped = (vmid: number | undefined, typed: string): boolean =>
  vmid !== undefined && typed.trim() === String(vmid);

/** The question asked before deleting a volume of a storage. */
export function volumeDeleteMessage(volid: string): string {
  return `Supprimer le volume ${volid} ? Cette opération est irréversible.`;
}

export function confirmVolumeDelete(volid: string, run: () => void | Promise<void>, onDismiss?: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message: volumeDeleteMessage(volid),
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** Warning shown when a network change may cut the connection to the host. */
export const hostWarning = (risk: NetRisk): string =>
  `Attention : la connexion à l’hôte peut être perdue (${risk.reason}).`;

/** The question asked before deleting a network interface; the change waits for « Appliquer ». */
export function netDeleteMessage(iface: string, risk: NetRisk): string {
  const head = `Supprimer l’interface ${iface} ? La suppression reste en attente jusqu’à « Appliquer ».`;
  return risk.warn ? `${head} ${hostWarning(risk)}` : head;
}

export function confirmNetDelete(
  iface: string,
  risk: NetRisk,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: netDeleteMessage(iface, risk),
    labelOk: "Supprimer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before applying the pending network configuration: the diff, and the host warning. */
export function confirmNetApply(
  node: string,
  changes: string,
  risk: NetRisk,
  run: () => void | Promise<void>,
  onDismiss?: () => void,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: (
      <div style={{ maxWidth: 560 }}>
        <div>Appliquer la configuration réseau de {node} ?</div>
        <pre style={{ maxHeight: 240, overflow: "auto", margin: "8px 0" }}>{changes}</pre>
        {risk.warn && <div style={{ color: "var(--colorError)" }}>{hostWarning(risk)}</div>}
      </div>
    ),
    labelOk: "Appliquer",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}

/** The question asked before discarding the pending network configuration. */
export function netRevertMessage(node: string): string {
  return `Annuler les changements réseau en attente sur ${node} ? Ils seront perdus.`;
}

export function confirmNetRevert(node: string, run: () => void | Promise<void>, onDismiss?: () => void): void {
  Renderer.Component.ConfirmDialog.open({
    message: netRevertMessage(node),
    labelOk: "Annuler les changements",
    labelCancel: "Annuler",
    ok: run,
    cancel: onDismiss,
  });
}
