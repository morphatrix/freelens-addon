import { Renderer } from "@freelensapp/extensions";
import { actionLabel } from "../format";

import type { HostAction, VmAction, VsObject } from "../../common/types";

/** The question asked before an action of CONFIRM_ACTIONS, naming the object. */
export function confirmMessage(o: VsObject, act: VmAction | HostAction): string {
  switch (act) {
    case "enterMaintenance":
      return `Mettre l’hôte « ${o.name} » en maintenance ?`;
    case "exitMaintenance":
      return `Sortir l’hôte « ${o.name} » de maintenance ?`;
    case "shutdownGuest":
    case "rebootGuest":
      return `${actionLabel(act)} de la VM « ${o.name} » ?`;
    default:
      return `${actionLabel(act)} la VM « ${o.name} » ?`;
  }
}

/**
 * Without DRS nothing moves the VMs away: EnterMaintenanceMode waits until they are stopped or moved by hand.
 * Undefined when there is nothing to warn about.
 */
export function maintenanceWarning(poweredOnVms: number, inCluster: boolean): string | undefined {
  if (inCluster || poweredOnVms === 0) return undefined;
  const vms =
    poweredOnVms === 1
      ? "sa VM allumée soit arrêtée ou déplacée"
      : `ses ${poweredOnVms} VM allumées soient arrêtées ou déplacées`;
  return `Cet hôte n’est pas dans un cluster DRS : la tâche attendra que ${vms}.`;
}

export function confirmAction(
  o: VsObject,
  act: VmAction | HostAction,
  warning: string | undefined,
  run: () => void | Promise<void>,
): void {
  Renderer.Component.ConfirmDialog.open({
    message: (
      <div style={{ maxWidth: 480 }}>
        <div>{confirmMessage(o, act)}</div>
        {warning !== undefined && <div style={{ color: "var(--colorWarning)", marginTop: 8 }}>{warning}</div>}
      </div>
    ),
    labelOk: actionLabel(act),
    labelCancel: "Annuler",
    // No cancel callback: whether the dialog calls it on Escape or a click outside is not documented.
    ok: run,
  });
}

/** A confirmation with its own question and button label, for what is not a VmAction or HostAction. */
export function confirmText(message: string, labelOk: string, run: () => void | Promise<void>): void {
  Renderer.Component.ConfirmDialog.open({
    message: <div style={{ maxWidth: 480 }}>{message}</div>,
    labelOk,
    labelCancel: "Annuler",
    ok: run,
  });
}
